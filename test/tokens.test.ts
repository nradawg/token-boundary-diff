import { describe, expect, it } from 'vitest';
import {
  TokenBoundaryError,
  charOffsetOf,
  sketchBpeTokenizer,
  tokenizeChecked,
  type Token,
  type Tokenizer,
} from '../src/index.js';

const texts = (text: string): string[] => sketchBpeTokenizer(text).map((token) => token.text);

describe('the tokenizer contract', () => {
  it('refuses a tokenizer that is not a function', () => {
    expect(() => tokenizeChecked('hello', undefined as unknown as Tokenizer)).toThrow(
      /A tokenizer is required/,
    );
  });

  it('names the reason a tokenizer cannot be defaulted', () => {
    try {
      tokenizeChecked('hello', null as unknown as Tokenizer);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenBoundaryError);
      expect((error as TokenBoundaryError).code).toBe('badArgs');
      expect((error as TokenBoundaryError).message).toMatch(/no default/);
    }
  });

  it('refuses a version that is not a string', () => {
    expect(() => tokenizeChecked(42 as unknown as string, sketchBpeTokenizer)).toThrow(
      /Render the prompt to its final text first/,
    );
  });

  it('refuses a tokenizer that returns a non-array', () => {
    const broken = (() => 'tokens') as unknown as Tokenizer;
    expect(() => tokenizeChecked('hello', broken)).toThrow(/has to return an array/);
  });

  it('refuses a null token', () => {
    const broken = (() => [null]) as unknown as Tokenizer;
    expect(() => tokenizeChecked('hi', broken)).toThrow(/returned null at index 0/);
  });

  it('refuses a NaN id, and says why NaN is worse than a wrong id', () => {
    const broken: Tokenizer = (text) => [{ id: Number.NaN, text }];
    try {
      tokenizeChecked('hi', broken);
      expect.unreachable();
    } catch (error) {
      expect((error as TokenBoundaryError).code).toBe('badTokenizer');
      expect((error as TokenBoundaryError).message).toMatch(/compares unequal to itself/);
    }
  });

  it('refuses a negative id', () => {
    const broken: Tokenizer = (text) => [{ id: -1, text }];
    expect(() => tokenizeChecked('hi', broken)).toThrow(/non-negative safe integer/);
  });

  it('refuses a fractional id', () => {
    const broken: Tokenizer = (text) => [{ id: 1.5, text }];
    expect(() => tokenizeChecked('hi', broken)).toThrow(/non-negative safe integer/);
  });

  it('refuses an id past the safe integer range', () => {
    const broken: Tokenizer = (text) => [{ id: Number.MAX_SAFE_INTEGER + 2, text }];
    expect(() => tokenizeChecked('hi', broken)).toThrow(/non-negative safe integer/);
  });

  it('refuses a token whose text is missing', () => {
    const broken = (() => [{ id: 1 }]) as unknown as Tokenizer;
    expect(() => tokenizeChecked('hi', broken)).toThrow(/has to carry the characters it covers/);
  });

  it('refuses pieces that do not reassemble, and reports the first bad offset', () => {
    // Drops the space, which is the classic lossy tokenizer. Every offset
    // after it would be one too small.
    const lossy: Tokenizer = (text) =>
      text
        .split(' ')
        .filter((word) => word.length > 0)
        .map((word) => ({ id: word.length, text: word }));
    try {
      tokenizeChecked('one two', lossy);
      expect.unreachable();
    } catch (error) {
      expect((error as TokenBoundaryError).message).toMatch(/do not reassemble/);
      expect((error as TokenBoundaryError).message).toMatch(/at character 3/);
    }
  });

  it('refuses a tokenization that stops short of the end', () => {
    const truncating: Tokenizer = (text) => [{ id: 1, text: text.slice(0, 2) }];
    expect(() => tokenizeChecked('abcdef', truncating)).toThrow(/covered 2 of 6 characters/);
  });

  it('accepts a zero-width token, since start markers are real', () => {
    const withMarker: Tokenizer = (text) => [{ id: 0, text: '' }, ...sketchBpeTokenizer(text)];
    const result = tokenizeChecked('hi', withMarker);
    expect(result.tokens[0]).toEqual({ id: 0, text: '' });
    expect(result.starts[0]).toBe(0);
    expect(result.starts[1]).toBe(0);
  });

  it('accepts an empty version', () => {
    const result = tokenizeChecked('', sketchBpeTokenizer);
    expect(result.tokens).toHaveLength(0);
    expect(result.starts).toEqual([0]);
  });

  it('records a start for every token plus the end of the text', () => {
    const result = tokenizeChecked('hello world', sketchBpeTokenizer);
    expect(result.starts).toHaveLength(result.tokens.length + 1);
    expect(result.starts[result.tokens.length]).toBe('hello world'.length);
  });

  it('copies the tokenizer output, so a reused scratch buffer cannot alias', () => {
    const scratch: Token[] = [];
    const aliasing: Tokenizer = (text) => {
      scratch.length = 0;
      for (const token of sketchBpeTokenizer(text)) scratch.push(token);
      return scratch;
    };
    const first = tokenizeChecked('alpha', aliasing);
    tokenizeChecked('completely different text', aliasing);
    expect(first.tokens.map((token) => token.text).join('')).toBe('alpha');
  });

  it('refuses an out of range token index rather than reporting offset zero', () => {
    const result = tokenizeChecked('hello', sketchBpeTokenizer);
    expect(() => charOffsetOf(result, result.tokens.length + 1)).toThrow(/which does not exist/);
    expect(charOffsetOf(result, result.tokens.length)).toBe(5);
  });
});

describe('the sketch tokenizer reproduces the failures that matter', () => {
  it('reassembles its input exactly', () => {
    const text = 'Answer the question, then stop.  Twice.\n\tIndented 2026.';
    expect(texts(text).join('')).toBe(text);
  });

  it('is deterministic', () => {
    expect(texts('the rate of change')).toEqual(texts('the rate of change'));
  });

  it('gives the same piece the same id everywhere it appears', () => {
    const tokens = sketchBpeTokenizer('or or');
    const ors = tokens.filter((token) => token.text === 'or');
    expect(ors).toHaveLength(1);
    expect(sketchBpeTokenizer('or')[0]?.id).toBe(ors[0]?.id);
  });

  it('splits te and ted differently, because ed merges first', () => {
    expect(texts('te')).toEqual(['te']);
    expect(texts('ted')).toEqual(['t', 'ed']);
  });

  it('makes 20 and 2026 different tokens rather than an extension', () => {
    expect(texts('20')).toEqual(['20']);
    expect(texts('2026')).toEqual(['2026']);
  });

  it('attaches a leading space to the word that follows it', () => {
    expect(texts('hello world')).toContain(' w');
  });

  it('turns a collapsed double space into a different token sequence', () => {
    expect(texts('hello  world')).not.toEqual(texts('hello world'));
    expect(texts('hello  world')).toHaveLength(texts('hello world').length + 1);
  });

  it('never crosses a pre-token boundary when merging', () => {
    // `ed` is the first merge in the table, and a space between the two
    // characters keeps it from firing.
    expect(texts('e d')).toEqual(['e', ' ', 'd']);
    expect(texts('ed')).toEqual(['ed']);
  });

  it('handles an empty string', () => {
    expect(sketchBpeTokenizer('')).toEqual([]);
  });

  it('keeps a surrogate pair inside one token', () => {
    const tokens = texts('a smile: \u{1F600}');
    expect(tokens.join('')).toBe('a smile: \u{1F600}');
    expect(tokens).toContain('\u{1F600}');
  });
});
