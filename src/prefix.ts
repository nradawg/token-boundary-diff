/**
 * Shared prefixes and suffixes, measured in tokens over whole versions.
 *
 * The naive measurement is one line long and it is in here too, exported
 * under a name that says what it is, because the useful output of this
 * library is the difference between the two numbers.
 */

import {
  charOffsetOf,
  clip,
  TokenBoundaryError,
  tokenizeChecked,
  type Token,
  type Tokenization,
  type Tokenizer,
} from './tokens.js';

/**
 * How many leading tokens the two versions share.
 *
 * Both tokenizations must come from the COMPLETE versions. That is the
 * whole point: a token is only the token the model sees at that position
 * if it was produced with all of its neighbours present.
 */
export function sharedTokenPrefix(a: Tokenization, b: Tokenization): number {
  const limit = Math.min(a.tokens.length, b.tokens.length);
  let shared = 0;
  while (shared < limit) {
    const left = a.tokens[shared];
    const right = b.tokens[shared];
    // Cannot fire below both lengths. The check is what makes that
    // provable to the compiler under noUncheckedIndexedAccess, and a
    // wrong answer here would be a silently short prefix.
    if (left === undefined || right === undefined) break;
    if (left.id !== right.id) break;
    if (left.text !== right.text) {
      throw new TokenBoundaryError(
        'The tokenizer gave id ' +
          String(left.id) +
          ' to two different strings, ' +
          JSON.stringify(clip(left.text)) +
          ' and ' +
          JSON.stringify(clip(right.text)) +
          ', at token index ' +
          String(shared) +
          '. Ids are the identity of a token, so this would report a shared prefix over text ' +
          'the two versions do not actually share. Fix the tokenizer or supply ids from the ' +
          "model's real vocabulary.",
        'inconsistentIds',
      );
    }
    shared++;
  }
  return shared;
}

/**
 * How many trailing tokens the two versions share, without reaching back
 * across `floor` tokens already claimed by the prefix.
 *
 * The floor is not tidiness. On `"aaa"` against `"aaaa"` the same tokens
 * satisfy both ends, and counting them twice reports more shared tokens
 * than either version has.
 */
export function sharedTokenSuffix(a: Tokenization, b: Tokenization, floor: number): number {
  const room = Math.min(a.tokens.length, b.tokens.length) - floor;
  let shared = 0;
  while (shared < room) {
    const left = a.tokens[a.tokens.length - 1 - shared];
    const right = b.tokens[b.tokens.length - 1 - shared];
    if (left === undefined || right === undefined) break;
    if (left.id !== right.id || left.text !== right.text) break;
    shared++;
  }
  return shared;
}

/**
 * The longest common prefix of two strings, in UTF-16 code units, clamped
 * so it never ends inside a surrogate pair.
 *
 * Without the clamp, two versions that differ only in which emoji they end
 * with produce a common prefix ending on a lone high surrogate. Slicing
 * there yields a string that is not valid UTF-16, every tokenizer handles
 * it differently (replacement character, throw, or silent drop), and the
 * naive count this library reports for comparison would be measured
 * against text nobody would ever send.
 */
export function commonCharPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let at = 0;
  while (at < limit && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  const previous = at > 0 ? a.charCodeAt(at - 1) : 0;
  if (at > 0 && previous >= 0xd800 && previous <= 0xdbff) at--;
  return at;
}

/**
 * The naive answer, kept so the honest answer can be compared against it.
 *
 * Take the longest common character prefix, tokenize that substring, and
 * report its length. This is what a text diff plus a tokenizer call gives
 * you, and it is wrong because tokenizing a prefix is not the same as
 * taking a prefix of a tokenization. The substring ends where the two
 * versions first differ, so the merge that consumes its final characters
 * is chosen without the bytes that actually follow, and the tokens it
 * produces at those positions are not the tokens either version has.
 *
 * Exported because "your tool says 900 and the runtime reused 870" is only
 * diagnosable once both numbers are in the same report. Do not use it to
 * decide anything.
 */
export function naivePrefixTokens(a: string, b: string, tokenize: Tokenizer): number {
  return tokenizeChecked(a.slice(0, commonCharPrefix(a, b)), tokenize).tokens.length;
}

/** The token at `index`, or null when that version has already ended. */
export function tokenAt(tokenization: Tokenization, index: number): Token | null {
  return tokenization.tokens[index] ?? null;
}

/** Characters covered by the first `count` tokens. */
export function charsCovered(tokenization: Tokenization, count: number): number {
  return charOffsetOf(tokenization, count);
}
