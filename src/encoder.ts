/**
 * An adapter from the shape real tokenizers have to the shape this library
 * needs.
 *
 * Tokenizer libraries expose `encode(text)`, returning ids, and
 * `decode(ids)`, returning text or UTF-8 bytes. None of them return
 * `{ id, text }` pairs, so the contract in tokens.ts could not be met
 * without writing glue by hand, and the obvious glue is wrong: decoding
 * ids one at a time breaks on any character whose bytes are split across
 * tokens, because half a UTF-8 sequence decodes to U+FFFD and the pieces
 * no longer reassemble into the input.
 *
 * So ids are decoded in the smallest runs that reproduce the input. When a
 * character is split across several tokens, the tokens before the last one
 * cover no characters and the last one carries the whole run. That keeps
 * the offsets honest: a prefix that ends inside such a run ends before the
 * character, which is where reuse of whole characters really stops.
 */

import { TokenBoundaryError, clip, type Token, type Tokenizer } from './tokens.js';

/** What a tokenizer library gives you. Typed arrays and plain arrays both work. */
export interface IdCodec {
  encode(text: string): ArrayLike<number>;
  decode(ids: number[]): string | Uint8Array;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeRun(codec: IdCodec, ids: number[]): string | null {
  const out = codec.decode(ids);
  if (typeof out === 'string') return out;
  if (out instanceof Uint8Array) {
    try {
      return utf8.decode(out);
    } catch {
      return null; // an incomplete UTF-8 sequence: the run needs more ids
    }
  }
  throw new TokenBoundaryError(
    'decode has to return a string or a Uint8Array, and it returned ' + typeof out + '.',
    'badTokenizer',
  );
}

/**
 * Build a `Tokenizer` from an encode and decode pair.
 *
 *     const tokenize = tokenizerFromCodec({ encode: enc.encode, decode: enc.decode });
 *     diffPromptVersions(previous, current, { tokenize });
 */
export function tokenizerFromCodec(codec: IdCodec): Tokenizer {
  if (
    codec === null ||
    typeof codec !== 'object' ||
    typeof codec.encode !== 'function' ||
    typeof codec.decode !== 'function'
  ) {
    throw new TokenBoundaryError(
      'tokenizerFromCodec needs an object with encode(text) and decode(ids) functions.',
      'badArgs',
    );
  }
  return (text: string): Token[] => {
    const ids = Array.from(codec.encode(text));
    const tokens: Token[] = [];
    let cursor = 0;
    let run: number[] = [];
    for (const id of ids) {
      run.push(id);
      const piece = decodeRun(codec, run);
      if (piece === null || !text.startsWith(piece, cursor)) continue;
      for (let i = 0; i < run.length - 1; i++) tokens.push({ id: run[i] as number, text: '' });
      tokens.push({ id, text: piece });
      cursor += piece.length;
      run = [];
    }
    if (run.length > 0 || cursor !== text.length) {
      throw new TokenBoundaryError(
        'The ids from encode do not decode back to the input. Decoding stopped matching at ' +
          'character ' +
          String(cursor) +
          ', near ' +
          JSON.stringify(clip(text.slice(cursor))) +
          ', with ' +
          String(run.length) +
          ' ids left over. If encode adds special tokens or normalizes text, turn that off: ' +
          'the offsets this library reports are only true for a lossless tokenizer.',
        'badTokenizer',
      );
    }
    return tokens;
  };
}
