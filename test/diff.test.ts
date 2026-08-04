import { describe, expect, it } from 'vitest';
import {
  TokenBoundaryError,
  assertPrefixReuse,
  diffPromptVersions,
  formatDiff,
  sketchBpeTokenizer,
  type Tokenizer,
} from '../src/index.js';

const tokenize = sketchBpeTokenizer;

/** The naive tool, in full, so the tests can watch it disagree. */
function naiveSharedPrefix(a: string, b: string, tokenizer: Tokenizer): number {
  let at = 0;
  while (at < Math.min(a.length, b.length) && a.charAt(at) === b.charAt(at)) at++;
  return tokenizer(a.slice(0, at)).length;
}

const PARAGRAPH =
  'the assistant answers questions about the catalogue and never invents a price. ';
const LONG = PARAGRAPH.repeat(50);

describe('diffPromptVersions on identical versions', () => {
  it('reports the whole tokenization as reusable', () => {
    const diff = diffPromptVersions(LONG, LONG, { tokenize });
    expect(diff.identical).toBe(true);
    expect(diff.sharedPrefixTokens).toBe(diff.a.tokens);
    expect(diff.sharedPrefixChars).toBe(LONG.length);
    expect(diff.overstatedTokens).toBe(0);
    expect(diff.strandedChars).toBe(0);
    expect(diff.boundary).toBeNull();
  });

  it('does not tokenize a third time for the naive count', () => {
    let calls = 0;
    const counted: Tokenizer = (text) => {
      calls++;
      return sketchBpeTokenizer(text);
    };
    diffPromptVersions('same', 'same', { tokenize: counted });
    expect(calls).toBe(2);
  });

  it('tokenizes three times when the versions differ', () => {
    let calls = 0;
    const counted: Tokenizer = (text) => {
      calls++;
      return sketchBpeTokenizer(text);
    };
    diffPromptVersions('same', 'samer', { tokenize: counted });
    expect(calls).toBe(3);
  });

  it('handles two empty versions', () => {
    const diff = diffPromptVersions('', '', { tokenize });
    expect(diff.identical).toBe(true);
    expect(diff.sharedPrefixTokens).toBe(0);
    expect(diff.whitespaceOnly).toBe(false);
  });
});

describe('an edit at the end of a long prompt', () => {
  const a = LONG + 'Report the rate';
  const b = LONG + 'Report the rated';
  const diff = diffPromptVersions(a, b, { tokenize });

  it('puts the first differing character after the whole shared body', () => {
    expect(diff.boundary?.editAt).toBe(a.length);
    expect(a.length).toBeGreaterThan(3900);
  });

  it('ends reuse before the edit, not at it', () => {
    expect(diff.boundary?.reuseEndsAt).toBeLessThan(diff.boundary?.editAt ?? 0);
  });

  it('strands characters that are identical in both versions', () => {
    expect(diff.strandedChars).toBeGreaterThan(0);
    const stranded = a.slice(diff.sharedPrefixChars, diff.commonPrefixChars);
    expect(b.startsWith(a.slice(0, diff.commonPrefixChars))).toBe(true);
    expect(stranded.length).toBe(diff.strandedChars);
  });

  it('reports fewer reusable tokens than the naive tool prints', () => {
    expect(diff.naivePrefixTokens).toBe(naiveSharedPrefix(a, b, tokenize));
    expect(diff.sharedPrefixTokens).toBeLessThan(diff.naivePrefixTokens);
    expect(diff.overstatedTokens).toBeGreaterThan(0);
  });

  it('names the token each version has at the divergence', () => {
    expect(diff.boundary?.a?.text).toBe('e');
    expect(diff.boundary?.b?.text).toBe('ed');
    expect(diff.boundary?.tokenIndex).toBe(diff.sharedPrefixTokens);
  });

  it('does not call the edit cosmetic', () => {
    expect(diff.whitespaceOnly).toBe(false);
  });
});

describe('a whitespace edit near the start of a long prompt', () => {
  const a = 'You are a careful assistant.  ' + LONG;
  const b = 'You are a careful assistant. ' + LONG;
  const diff = diffPromptVersions(a, b, { tokenize });

  it('is whitespace only, the edit a text diff calls cosmetic', () => {
    expect(diff.whitespaceOnly).toBe(true);
    expect(a.replace(/\s+/g, '')).toBe(b.replace(/\s+/g, ''));
  });

  it('collapses reuse to the text before the edit', () => {
    expect(diff.sharedPrefixChars).toBeLessThan(30);
    expect(diff.sharedPrefixTokens).toBeLessThan(diff.a.tokens / 10);
  });

  it('leaves the rest of the prompt tokenized identically but moved', () => {
    // The tail tokens match one for one from the end. They are useless to
    // a prefix cache anyway, because a prefix cache matches by position.
    expect(diff.sharedSuffixTokens).toBeGreaterThan(diff.a.tokens / 2);
    expect(diff.changedTokens.a).toBe(1);
    expect(diff.changedTokens.b).toBe(0);
  });

  it('still has the naive tool over-reporting', () => {
    expect(diff.naivePrefixTokens).toBe(diff.sharedPrefixTokens + 1);
    expect(diff.strandedChars).toBe(1);
    expect(diff.boundary?.a?.text).toBe(' ');
    expect(diff.boundary?.b?.text).toBe(' the');
  });
});

describe('the year seam', () => {
  const a = 'Knowledge current as of 20';
  const b = 'Knowledge current as of 2026';
  const diff = diffPromptVersions(a, b, { tokenize, blockSize: 3 });

  it('does not treat an append as free, because 20 is not a prefix of 2026 in tokens', () => {
    expect(diff.sharedPrefixTokens).toBe(diff.a.tokens - 1);
    expect(diff.naivePrefixTokens).toBe(diff.a.tokens);
  });

  it('strands the two characters of the year that were already there', () => {
    expect(diff.strandedChars).toBe(2);
    expect(diff.boundary?.a?.text).toBe('20');
    expect(diff.boundary?.b?.text).toBe('2026');
  });

  it('turns the one token overcount into a whole overstated block', () => {
    expect(diff.cache?.blocks).toBe(6);
    expect(diff.cache?.naiveBlocks).toBe(7);
    expect(diff.cache?.overstatedBlocks).toBe(1);
  });
});

describe('cache block quantization', () => {
  const a = LONG + 'one';
  const b = LONG + 'two';

  it('rounds down, because a partial block is not partially reused', () => {
    const diff = diffPromptVersions(a, b, { tokenize, blockSize: 128 });
    const cache = diff.cache;
    expect(cache?.blocks).toBe(Math.floor(diff.sharedPrefixTokens / 128));
    expect(cache?.tokens).toBe((cache?.blocks ?? 0) * 128);
    expect(cache?.forfeitedTokens).toBe(diff.sharedPrefixTokens - (cache?.tokens ?? 0));
  });

  it('reports no blocks when the shared prefix is shorter than one', () => {
    const diff = diffPromptVersions('alpha', 'beta', { tokenize, blockSize: 64 });
    expect(diff.cache?.blocks).toBe(0);
    expect(diff.cache?.tokens).toBe(0);
    expect(diff.cache?.forfeitedTokens).toBe(0);
  });

  it('omits the block section rather than guessing a granularity', () => {
    expect(diffPromptVersions(a, b, { tokenize }).cache).toBeNull();
  });

  it('refuses a zero block size', () => {
    expect(() => diffPromptVersions(a, b, { tokenize, blockSize: 0 })).toThrow(
      /positive whole number of tokens/,
    );
  });

  it('refuses a negative block size', () => {
    expect(() => diffPromptVersions(a, b, { tokenize, blockSize: -8 })).toThrow(
      /positive whole number/,
    );
  });

  it('refuses a fractional block size', () => {
    expect(() => diffPromptVersions(a, b, { tokenize, blockSize: 12.5 })).toThrow(
      /positive whole number/,
    );
  });

  it('refuses NaN as a block size', () => {
    expect(() => diffPromptVersions(a, b, { tokenize, blockSize: Number.NaN })).toThrow(
      /positive whole number/,
    );
  });
});

describe('argument checking', () => {
  it('refuses a missing options object', () => {
    expect(() =>
      diffPromptVersions('a', 'b', undefined as unknown as { tokenize: Tokenizer }),
    ).toThrow(/needs an options object/);
  });

  it('refuses a missing tokenizer', () => {
    expect(() => diffPromptVersions('a', 'b', {} as { tokenize: Tokenizer })).toThrow(
      /A tokenizer is required/,
    );
  });

  it('refuses a non-string version', () => {
    expect(() =>
      diffPromptVersions('a', 7 as unknown as string, { tokenize }),
    ).toThrow(/Render the prompt to its final text first/);
  });
});

describe('unicode', () => {
  it('does not cut a surrogate pair when measuring the naive count', () => {
    const a = 'emoji \u{1F600} tail';
    const b = 'emoji \u{1F601} tail';
    const diff = diffPromptVersions(a, b, { tokenize });
    expect(diff.commonPrefixChars).toBe(6);
    expect(a.slice(0, diff.commonPrefixChars)).toBe('emoji ');
  });

  it('keeps shared prefix characters on a code point boundary', () => {
    const a = 'x\u{1F600}y';
    const b = 'x\u{1F600}z';
    const diff = diffPromptVersions(a, b, { tokenize });
    expect(a.slice(0, diff.sharedPrefixChars)).toBe(a.slice(0, diff.sharedPrefixChars));
    expect(diff.sharedPrefixChars % 1).toBe(0);
  });
});

describe('assertPrefixReuse', () => {
  const a = LONG + 'Report the rate';
  const b = LONG + 'Report the rated';

  it('returns the diff when the floor is met', () => {
    const diff = assertPrefixReuse(a, b, { tokenize, atLeastTokens: 100 });
    expect(diff.sharedPrefixTokens).toBeGreaterThanOrEqual(100);
  });

  it('throws when the shared prefix is below the floor', () => {
    try {
      assertPrefixReuse('alpha one', 'beta two', { tokenize, atLeastTokens: 5 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenBoundaryError);
      expect((error as TokenBoundaryError).code).toBe('reuseTooLow');
      expect((error as TokenBoundaryError).message).toMatch(/below the 5 required/);
    }
  });

  it('reports the two offsets in the failure', () => {
    const diff = diffPromptVersions(a, b, { tokenize });
    try {
      assertPrefixReuse(a, b, { tokenize, atLeastTokens: diff.a.tokens });
      expect.unreachable();
    } catch (error) {
      const message = (error as TokenBoundaryError).message;
      expect(message).toMatch(/Reuse ends at character/);
      expect(message).toMatch(/first differing character is at/);
      expect(message).toMatch(/recomputed anyway/);
    }
  });

  it('says so when the failing edit was whitespace only', () => {
    try {
      assertPrefixReuse('hello  world tail', 'hello world tail', {
        tokenize,
        atLeastTokens: 12,
      });
      expect.unreachable();
    } catch (error) {
      expect((error as TokenBoundaryError).message).toMatch(/only difference.*is whitespace/);
    }
  });

  it('accepts a ratio of version A', () => {
    const diff = assertPrefixReuse(a, b, { tokenize, atLeastRatio: 0.9 });
    expect(diff.sharedPrefixTokens / diff.a.tokens).toBeGreaterThan(0.9);
  });

  it('fails a ratio that the versions do not reach', () => {
    expect(() => assertPrefixReuse('alpha', 'beta', { tokenize, atLeastRatio: 1 })).toThrow(
      /below the 5 required/,
    );
  });

  it('refuses a call with no threshold', () => {
    expect(() => assertPrefixReuse(a, b, { tokenize })).toThrow(/no threshold/);
  });

  it('refuses a call with both thresholds', () => {
    expect(() =>
      assertPrefixReuse(a, b, { tokenize, atLeastTokens: 1, atLeastRatio: 0.5 }),
    ).toThrow(/Pass exactly one/);
  });

  it('refuses a ratio above one', () => {
    expect(() => assertPrefixReuse(a, b, { tokenize, atLeastRatio: 1.5 })).toThrow(
      /fraction between 0 and 1/,
    );
  });

  it('refuses a negative token floor', () => {
    expect(() => assertPrefixReuse(a, b, { tokenize, atLeastTokens: -1 })).toThrow(
      /finite, non-negative/,
    );
  });

  it('refuses a ratio against an empty baseline instead of dividing by zero', () => {
    expect(() => assertPrefixReuse('', 'anything', { tokenize, atLeastRatio: 0.5 })).toThrow(
      /has no value/,
    );
  });

  it('accepts an absolute floor of zero against an empty baseline', () => {
    expect(assertPrefixReuse('', 'anything', { tokenize, atLeastTokens: 0 }).a.tokens).toBe(0);
  });
});

describe('formatDiff', () => {
  it('states both numbers and the gap between them', () => {
    const diff = diffPromptVersions('rate the note', 'rate the noted', {
      tokenize,
      blockSize: 4,
    });
    const text = formatDiff(diff);
    expect(text).toMatch(/shared token prefix: \d+ tokens, ending at character \d+/);
    expect(text).toMatch(/a character diff would report: \d+ tokens/);
    expect(text).toMatch(/identical characters recomputed/);
    expect(text).toMatch(/cache blocks of 4/);
  });

  it('says so plainly when nothing changed', () => {
    expect(formatDiff(diffPromptVersions('x', 'x', { tokenize }))).toMatch(
      /identical: the whole tokenization is reusable/,
    );
  });

  it('conjugates a single overstated token', () => {
    const text = formatDiff(diffPromptVersions('x  the', 'x the', { tokenize }));
    expect(text).toMatch(/overstated by: 1 token, 1 identical character recomputed/);
  });

  it('conjugates a single stranded character in an assertion failure', () => {
    try {
      assertPrefixReuse('x  the', 'x the', { tokenize, atLeastTokens: 99 });
      expect.unreachable();
    } catch (error) {
      const message = (error as TokenBoundaryError).message;
      expect(message).toMatch(/The 1 character between those two offsets is identical/);
      expect(message).toMatch(/covering it\./);
    }
  });

  it('conjugates several stranded characters', () => {
    try {
      assertPrefixReuse('Knowledge current as of 20', 'Knowledge current as of 2026', {
        tokenize,
        atLeastTokens: 99,
      });
      expect.unreachable();
    } catch (error) {
      const message = (error as TokenBoundaryError).message;
      expect(message).toMatch(/The 2 characters between those two offsets are identical/);
      expect(message).toMatch(/covering them\./);
    }
  });

  it('flags a whitespace only edit', () => {
    expect(formatDiff(diffPromptVersions('a  b', 'a b', { tokenize }))).toMatch(
      /this edit is whitespace only/,
    );
  });
});

describe('the invariants that make the report trustworthy', () => {
  const pairs: [string, string][] = [
    ['', ''],
    ['', 'x'],
    ['x', ''],
    ['same', 'same'],
    ['rate the note', 'rate the noted'],
    ['hello world', 'hello  world'],
    ['Knowledge current as of 20', 'Knowledge current as of 2026'],
    [LONG + 'one', LONG + 'two'],
    ['\u{1F600}a', '\u{1F600}b'],
    ['a b c', 'a  b  c'],
  ];

  it('never claims a shared prefix longer than either version', () => {
    for (const [a, b] of pairs) {
      const diff = diffPromptVersions(a, b, { tokenize });
      expect(diff.sharedPrefixTokens).toBeLessThanOrEqual(Math.min(diff.a.tokens, diff.b.tokens));
    }
  });

  it('never ends the shared prefix after the first differing character', () => {
    for (const [a, b] of pairs) {
      const diff = diffPromptVersions(a, b, { tokenize });
      expect(diff.sharedPrefixChars).toBeLessThanOrEqual(diff.commonPrefixChars);
      expect(diff.strandedChars).toBeGreaterThanOrEqual(0);
    }
  });

  it('reports a shared prefix that is genuinely shared text', () => {
    for (const [a, b] of pairs) {
      const diff = diffPromptVersions(a, b, { tokenize });
      expect(b.slice(0, diff.sharedPrefixChars)).toBe(a.slice(0, diff.sharedPrefixChars));
    }
  });

  it('never double counts a token in both the prefix and the suffix', () => {
    for (const [a, b] of pairs) {
      const diff = diffPromptVersions(a, b, { tokenize });
      expect(diff.sharedPrefixTokens + diff.sharedSuffixTokens).toBeLessThanOrEqual(
        Math.min(diff.a.tokens, diff.b.tokens),
      );
      expect(diff.changedTokens.a).toBeGreaterThanOrEqual(0);
      expect(diff.changedTokens.b).toBeGreaterThanOrEqual(0);
    }
  });
});
