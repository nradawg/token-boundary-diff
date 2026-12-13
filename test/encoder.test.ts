import { describe, expect, it } from 'vitest';
import {
  TokenBoundaryError,
  diffPromptVersions,
  sketchBpeTokenizer,
  tokenizeChecked,
  tokenizerFromCodec,
  type IdCodec,
} from '../src/index.js';

/** One id per UTF-8 byte: the worst case for decoding ids one at a time. */
const byteCodec = (asBytes: boolean): IdCodec => ({
  encode: (text) => new TextEncoder().encode(text),
  decode: (ids) => (asBytes ? Uint8Array.from(ids) : new TextDecoder().decode(Uint8Array.from(ids))),
});

/** An id-only view of the sketch tokenizer, the shape a real library exposes. */
const vocab = new Map<number, string>();
const sketchCodec: IdCodec = {
  encode: (text) =>
    sketchBpeTokenizer(text).map((token) => {
      vocab.set(token.id, token.text);
      return token.id;
    }),
  decode: (ids) => ids.map((id) => vocab.get(id) ?? '').join(''),
};

describe('tokenizerFromCodec', () => {
  it('reproduces the pieces of a tokenizer that only exposes ids', () => {
    const text = 'rate the  noted answer\nagain';
    expect(tokenizerFromCodec(sketchCodec)(text)).toEqual(sketchBpeTokenizer(text));
  });

  it('gives the same diff as the tokenizer it wraps', () => {
    const a = 'You are a careful grader.  Rate the note';
    const b = 'You are a careful grader. Rate the noted';
    const wrapped = diffPromptVersions(a, b, { tokenize: tokenizerFromCodec(sketchCodec), blockSize: 4 });
    expect(wrapped).toEqual(diffPromptVersions(a, b, { tokenize: sketchBpeTokenizer, blockSize: 4 }));
  });

  for (const asBytes of [true, false]) {
    describe(asBytes ? 'decode returning bytes' : 'decode returning strings', () => {
      const tokenize = tokenizerFromCodec(byteCodec(asBytes));

      it('shows that decoding one id at a time would not reassemble', () => {
        const ids = Array.from(new TextEncoder().encode('é'));
        const naive = ids.map((id) => new TextDecoder().decode(Uint8Array.from([id]))).join('');
        expect(naive).not.toBe('é');
      });

      it('keeps a character split across tokens whole, on the last token of the run', () => {
        const tokens = tokenize('aé€😀z');
        expect(tokens.map((token) => token.text)).toEqual(
          ['a', '', 'é', '', '', '€', '', '', '', '😀', 'z'],
        );
        expect(tokens.map((token) => token.id)).toEqual(Array.from(new TextEncoder().encode('aé€😀z')));
      });

      it('passes the library contract check', () => {
        const checked = tokenizeChecked('naïve — 日本語 😀', tokenize);
        expect(checked.tokens.map((token) => token.text).join('')).toBe('naïve — 日本語 😀');
        expect(checked.starts[checked.tokens.length]).toBe('naïve — 日本語 😀'.length);
      });

      it('ends reuse before a character whose later bytes changed', () => {
        // é is C3 A9 and è is C3 A8: the first byte is shared, the character is not.
        const diff = diffPromptVersions('abcé tail', 'abcè tail', { tokenize });
        expect(diff.sharedPrefixTokens).toBe(4);
        expect(diff.boundary.reuseEndsAt).toBe(3);
        expect(diff.boundary.editAt).toBe(3);
      });

      it('does not throw when two characters end in the same byte', () => {
        // é is C3 A9 and © is C2 A9: same last id, different text.
        expect(() => diffPromptVersions('xé', 'x©', { tokenize })).not.toThrow();
        expect(diffPromptVersions('xé', 'x©', { tokenize }).sharedPrefixTokens).toBe(1);
      });
    });
  }

  it('handles the empty string', () => {
    expect(tokenizerFromCodec(byteCodec(true))('')).toEqual([]);
  });

  it('keeps a token that covers no characters', () => {
    const bos: IdCodec = {
      encode: (text) => [0, ...Array.from(text, (ch) => ch.charCodeAt(0))],
      decode: (ids) => ids.filter((id) => id !== 0).map((id) => String.fromCharCode(id)).join(''),
    };
    expect(tokenizerFromCodec(bos)('hi')).toEqual([
      { id: 0, text: '' },
      { id: 104, text: 'h' },
      { id: 105, text: 'i' },
    ]);
  });

  it('refuses a codec that normalizes the text', () => {
    const lossy: IdCodec = {
      encode: (text) => Array.from(text.toLowerCase(), (ch) => ch.charCodeAt(0)),
      decode: (ids) => String.fromCharCode(...ids),
    };
    try {
      tokenizerFromCodec(lossy)('ab Cd');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenBoundaryError);
      expect((error as TokenBoundaryError).code).toBe('badTokenizer');
      expect((error as TokenBoundaryError).message).toMatch(/character 3/);
    }
  });

  it('refuses a codec that stops short of the end', () => {
    const short: IdCodec = {
      encode: (text) => Array.from(text.slice(0, 2), (ch) => ch.charCodeAt(0)),
      decode: (ids) => String.fromCharCode(...ids),
    };
    expect(() => tokenizerFromCodec(short)('abcd')).toThrow(/do not decode back/);
  });

  it('refuses something that is not a codec', () => {
    expect(() => tokenizerFromCodec({ encode: () => [] } as unknown as IdCodec)).toThrow(
      /encode\(text\) and decode\(ids\)/,
    );
    expect(() => tokenizerFromCodec(null as unknown as IdCodec)).toThrow(TokenBoundaryError);
  });

  it('refuses a decode that returns neither text nor bytes', () => {
    const odd = { encode: () => [1], decode: () => 42 } as unknown as IdCodec;
    expect(() => tokenizerFromCodec(odd)('a')).toThrow(/string or a Uint8Array/);
  });
});
