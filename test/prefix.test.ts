import { describe, expect, it } from 'vitest';
import {
  TokenBoundaryError,
  charsCovered,
  commonCharPrefix,
  naivePrefixTokens,
  sharedTokenPrefix,
  sharedTokenSuffix,
  sketchBpeTokenizer,
  tokenAt,
  tokenizeChecked,
  type Tokenizer,
} from '../src/index.js';

function idOf(piece: string): number {
  let hash = 7;
  for (let index = 0; index < piece.length; index++) {
    hash = (hash * 131 + piece.charCodeAt(index)) % 1000003;
  }
  return hash;
}

/** A tokenizer with a hand-written answer for each input, for exact cases. */
function tableTokenizer(table: Record<string, string[]>): Tokenizer {
  return (text) => {
    const pieces = table[text];
    if (pieces === undefined) throw new Error('no table entry for ' + JSON.stringify(text));
    return pieces.map((piece) => ({ id: idOf(piece), text: piece }));
  };
}

/**
 * The naive implementation, written out in full so the tests can watch it
 * be wrong. Longest common character prefix, tokenized, counted.
 */
function naiveSharedPrefix(a: string, b: string, tokenize: Tokenizer): number {
  let at = 0;
  while (at < Math.min(a.length, b.length) && a.charAt(at) === b.charAt(at)) at++;
  return tokenize(a.slice(0, at)).length;
}

const tokens = (text: string) => tokenizeChecked(text, sketchBpeTokenizer);

describe('commonCharPrefix', () => {
  it('is the whole string for identical inputs', () => {
    expect(commonCharPrefix('same', 'same')).toBe(4);
  });

  it('is zero when the first character differs', () => {
    expect(commonCharPrefix('abc', 'xbc')).toBe(0);
  });

  it('is the shorter length when one is a prefix of the other', () => {
    expect(commonCharPrefix('abc', 'abcdef')).toBe(3);
  });

  it('handles empty inputs', () => {
    expect(commonCharPrefix('', '')).toBe(0);
    expect(commonCharPrefix('', 'abc')).toBe(0);
  });

  it('never stops inside a surrogate pair', () => {
    const a = 'ok \u{1F600}';
    const b = 'ok \u{1F601}';
    // The raw code unit scan would stop at 4, splitting the pair and
    // leaving a lone high surrogate at the end of the slice.
    expect(commonCharPrefix(a, b)).toBe(3);
    expect(a.slice(0, commonCharPrefix(a, b))).toBe('ok ');
  });

  it('keeps a matching surrogate pair whole', () => {
    const a = 'ok \u{1F600}!';
    const b = 'ok \u{1F600}?';
    expect(commonCharPrefix(a, b)).toBe(5);
  });
});

describe('sharedTokenPrefix', () => {
  it('is the full length for identical versions', () => {
    const a = tokens('the same prompt');
    expect(sharedTokenPrefix(a, tokens('the same prompt'))).toBe(a.tokens.length);
  });

  it('is zero when the first token differs', () => {
    expect(sharedTokenPrefix(tokens('alpha'), tokens('beta'))).toBe(0);
  });

  it('stops at the shorter version when one is a token prefix of the other', () => {
    const a = tokens('report');
    const b = tokens('report on');
    expect(sharedTokenPrefix(a, b)).toBe(a.tokens.length);
  });

  it('stops before a token that the following bytes re-merged', () => {
    const a = tokens('rate the note');
    const b = tokens('rate the noted');
    // `note` ends in the token `te`; `noted` ends in `t` and `ed`.
    expect(a.tokens[a.tokens.length - 1]?.text).toBe('te');
    expect(sharedTokenPrefix(a, b)).toBe(a.tokens.length - 1);
  });

  it('refuses two different strings sharing one id', () => {
    const conflicting: Tokenizer = (text) =>
      Array.from(text).map((character) => ({ id: 1, text: character }));
    const a = tokenizeChecked('ax', conflicting);
    const b = tokenizeChecked('ay', conflicting);
    try {
      sharedTokenPrefix(a, b);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenBoundaryError);
      expect((error as TokenBoundaryError).code).toBe('inconsistentIds');
      expect((error as TokenBoundaryError).message).toMatch(/token index 1/);
    }
  });

  it('handles two empty versions', () => {
    expect(sharedTokenPrefix(tokens(''), tokens(''))).toBe(0);
  });
});

describe('sharedTokenSuffix', () => {
  it('counts trailing tokens that match', () => {
    const a = tokens('alpha tail');
    const b = tokens('gamma tail');
    expect(sharedTokenSuffix(a, b, 0)).toBeGreaterThanOrEqual(4);
  });

  it('will not reach back across tokens the prefix already claimed', () => {
    const a = tokens('aaa');
    const b = tokens('aaaa');
    const prefix = sharedTokenPrefix(a, b);
    expect(prefix + sharedTokenSuffix(a, b, prefix)).toBeLessThanOrEqual(a.tokens.length);
  });

  it('is zero when the versions end differently', () => {
    expect(sharedTokenSuffix(tokens('one x'), tokens('one y'), 0)).toBe(0);
  });
});

describe('the naive count, kept so it can be compared against', () => {
  it('over-reports when the edit re-merges the token before it', () => {
    const a = 'rate the note';
    const b = 'rate the noted';
    const truth = sharedTokenPrefix(tokens(a), tokens(b));
    expect(naivePrefixTokens(a, b, sketchBpeTokenizer)).toBe(truth + 1);
  });

  it('over-reports on a whitespace edit a text diff calls cosmetic', () => {
    const a = 'hello world';
    const b = 'hello  world';
    expect(sharedTokenPrefix(tokens(a), tokens(b))).toBe(5);
    expect(naivePrefixTokens(a, b, sketchBpeTokenizer)).toBe(6);
  });

  it('agrees with the truth when the edit lands on a boundary', () => {
    const a = 'alpha beta';
    const b = 'alpha beta gamma';
    expect(naivePrefixTokens(a, b, sketchBpeTokenizer)).toBe(
      sharedTokenPrefix(tokens(a), tokens(b)),
    );
  });

  it('can also under-report, which is why the gap is reported signed', () => {
    // A tokenizer whose merges bridge the cut: the truncated prefix
    // tokenizes into fewer tokens than the two versions share.
    const tokenize = tableTokenizer({ XYa: ['X', 'Y', 'a'], XYb: ['X', 'Y', 'b'], XY: ['XY'] });
    expect(sharedTokenPrefix(tokenizeChecked('XYa', tokenize), tokenizeChecked('XYb', tokenize)))
      .toBe(2);
    expect(naivePrefixTokens('XYa', 'XYb', tokenize)).toBe(1);
  });

  it('matches the naive implementation written out by hand', () => {
    const a = 'rate the note';
    const b = 'rate the noted';
    expect(naivePrefixTokens(a, b, sketchBpeTokenizer)).toBe(
      naiveSharedPrefix(a, b, sketchBpeTokenizer),
    );
  });

  it('is the number a naive tool would print, and it is too high', () => {
    const a = 'Knowledge current as of 20';
    const b = 'Knowledge current as of 2026';
    const printed = naiveSharedPrefix(a, b, sketchBpeTokenizer);
    const reused = sharedTokenPrefix(tokens(a), tokens(b));
    expect(printed).toBeGreaterThan(reused);
  });
});

describe('offsets', () => {
  it('reports how many characters a token count covers', () => {
    const a = tokens('hello world');
    expect(charsCovered(a, 0)).toBe(0);
    expect(charsCovered(a, a.tokens.length)).toBe('hello world'.length);
  });

  it('returns null for a token past the end of a version', () => {
    const a = tokens('short');
    expect(tokenAt(a, a.tokens.length)).toBeNull();
    expect(tokenAt(a, 0)?.text).toBe('s');
  });
});
