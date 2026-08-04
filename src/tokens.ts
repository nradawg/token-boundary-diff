/**
 * The tokenizer contract, and why the answer has to come from tokenizing
 * whole versions rather than the piece they share.
 *
 * A prompt cache matches on tokens, at token positions. The question
 * "how much of version B can the runtime reuse from version A" is
 * therefore a question about two token sequences, and there is exactly one
 * way to get those sequences right: tokenize each complete version. A
 * tokenizer is not a function you can distribute over substrings. Merges
 * are chosen by looking at neighbours, so the last merge inside any region
 * depends on the bytes that come after it, and the tokens of a slice are
 * not the tokens the model sees at those positions.
 *
 * That is the whole reason this module refuses to accept a tokenizer that
 * only reports ids. Ids alone can say that position 870 changed. They
 * cannot say that the change starts at character 3990 while the first
 * differing character is at 4000, which is the number a caller acts on: it
 * is the ten identical characters that get recomputed anyway. So a token
 * here carries the characters it covers, the pieces have to reassemble
 * into the input exactly, and a tokenizer that cannot meet that contract
 * is rejected instead of approximated.
 */

import { createHash } from 'node:crypto';

export type TokenBoundaryErrorCode =
  | 'badArgs'
  | 'badTokenizer'
  | 'inconsistentIds'
  | 'reuseTooLow';

export class TokenBoundaryError extends Error {
  constructor(
    message: string,
    readonly code: TokenBoundaryErrorCode,
  ) {
    super(message);
    this.name = 'TokenBoundaryError';
  }
}

export interface Token {
  /** Two tokens are the same token when their ids are equal. */
  id: number;
  /**
   * The exact characters this token covers. Concatenated in order, the
   * texts of a tokenization reproduce its input. A token covering no
   * characters, such as a start-of-sequence marker, is allowed.
   */
  text: string;
}

/** Turns one complete version of a prompt into the tokens the model sees. */
export type Tokenizer = (text: string) => readonly Token[];

/** A version, its tokens, and where each token starts in it. */
export interface Tokenization {
  readonly text: string;
  readonly tokens: readonly Token[];
  /**
   * `starts[i]` is the character offset where token `i` begins.
   * `starts[tokens.length]` is `text.length`, so every token has an end.
   */
  readonly starts: readonly number[];
}

/**
 * Tokenize one version and check the result hard enough to trust it.
 *
 * Each check here corresponds to a way this library would produce a wrong
 * number rather than an error. A NaN id makes every comparison false, so
 * the shared prefix collapses to zero and the caller rewrites a prompt
 * that was fine. Pieces that do not reassemble into the input mean the
 * character offsets are fiction, and the offsets are the entire output:
 * a tokenizer that quietly drops a newline would have this library report
 * a reusable prefix that ends at the wrong place, confidently.
 */
export function tokenizeChecked(text: string, tokenize: Tokenizer): Tokenization {
  if (typeof tokenize !== 'function') {
    throw new TokenBoundaryError(
      'A tokenizer is required: pass the same tokenizer the target model uses, as a function ' +
        'from a string to an array of {id, text}. There is no default, because a shared prefix ' +
        'measured with the wrong tokenizer is a number about a model nobody is calling.',
      'badArgs',
    );
  }
  if (typeof text !== 'string') {
    throw new TokenBoundaryError(
      `Expected a prompt version as a string and received ${describe(text)}. Render the prompt ` +
        'to its final text first: token boundaries depend on the exact bytes sent, so a ' +
        'template or a message array cannot be diffed in token space.',
      'badArgs',
    );
  }

  const returned: unknown = tokenize(text);
  if (!Array.isArray(returned)) {
    throw new TokenBoundaryError(
      `The tokenizer returned ${describe(returned)} for a ${text.length}-character version; it ` +
        'has to return an array of {id, text} tokens.',
      'badTokenizer',
    );
  }

  const raw: readonly unknown[] = returned;
  // The copy is not politeness. A tokenizer that hands back a reused
  // scratch buffer would have the second version's tokens overwrite the
  // first version's while the two are being compared, which reads as a
  // perfectly shared prefix of whatever length the shorter version has.
  const tokens: Token[] = [];
  const starts: number[] = [];
  let at = 0;

  for (let index = 0; index < raw.length; index++) {
    const token = raw[index];
    if (typeof token !== 'object' || token === null) {
      throw new TokenBoundaryError(
        `The tokenizer returned ${describe(token)} at index ${index}; every token has to be an ` +
          'object carrying a numeric id and the text it covers.',
        'badTokenizer',
      );
    }
    const { id, text: piece } = token as { id?: unknown; text?: unknown };
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
      throw new TokenBoundaryError(
        `The tokenizer returned id ${String(id)} at index ${index}; a token id has to be a ` +
          'non-negative safe integer. NaN compares unequal to itself, so a single NaN id ends ' +
          'the shared prefix at that position and the report understates reuse to zero.',
        'badTokenizer',
      );
    }
    if (typeof piece !== 'string') {
      throw new TokenBoundaryError(
        `The tokenizer returned ${describe(piece)} as the text of token ${index}; a token has ` +
          'to carry the characters it covers, because a shared prefix in tokens is only ' +
          'actionable once it can be stated in characters.',
        'badTokenizer',
      );
    }
    // Checked as we go rather than by joining at the end: the offset of
    // the FIRST divergence is the useful half of the message. "Your
    // tokenizer drops the newline at character 118" can be fixed, and
    // "the pieces do not add up" cannot.
    if (!text.startsWith(piece, at)) {
      throw new TokenBoundaryError(
        `The tokenizer's pieces do not reassemble into its input: token ${index} claims ` +
          `${JSON.stringify(clip(piece))} at character ${at}, where the version has ` +
          `${JSON.stringify(clip(text.slice(at, at + Math.max(piece.length, 8))))}. Character ` +
          'offsets are how a moved token boundary is reported, so a lossy tokenizer would put ' +
          'the end of the reusable prefix in the wrong place.',
        'badTokenizer',
      );
    }
    starts.push(at);
    at += piece.length;
    tokens.push({ id, text: piece });
  }

  if (at !== text.length) {
    throw new TokenBoundaryError(
      `The tokenizer covered ${at} of ${text.length} characters; the tail ` +
        `${JSON.stringify(clip(text.slice(at)))} belongs to no token, so a shared prefix ` +
        'measured against this tokenization would be short by the length of that tail.',
      'badTokenizer',
    );
  }
  starts.push(at);

  return { text, tokens, starts };
}

/**
 * The character offset where token `index` begins, or the end of the text
 * when `index` is the token count.
 *
 * Exists because `starts[i]` is `number | undefined` under
 * noUncheckedIndexedAccess, and silently coercing that to 0 would turn an
 * out-of-range index into "the reusable prefix is empty" instead of a
 * crash. An offset is the output of this library; it does not get to be
 * approximate.
 */
export function charOffsetOf(tokenization: Tokenization, index: number): number {
  const start = tokenization.starts[index];
  if (start === undefined) {
    throw new TokenBoundaryError(
      `Asked for the start of token ${index} in a tokenization of ` +
        `${tokenization.tokens.length} tokens, which does not exist.`,
      'badArgs',
    );
  }
  return start;
}

/**
 * A small byte-pair tokenizer, for tests and for demonstrating the seam.
 *
 * It is a sketch, not a model's vocabulary, but it fails in exactly the
 * shape real BPE fails, which is what the tests need:
 *
 *   PRE-TOKENIZATION ATTACHES A LEADING SPACE TO THE FOLLOWING WORD, the
 *   way GPT-style tokenizers do. So collapsing a double space to a single
 *   space is not a local edit. It moves the space out of a whitespace run
 *   and into the next word, and every token after it shifts by one
 *   position while a text diff calls the change cosmetic.
 *
 *   MERGES ARE RANKED, NOT GREEDY LEFT TO RIGHT. `ed` merges before `te`,
 *   so `te` is one token and `ted` is two, `t` and `ed`. Appending a
 *   single character rewrites the token that came before it. This is the
 *   property that makes tokenizing a common prefix the wrong measurement.
 */
export function sketchBpeTokenizer(text: string): Token[] {
  const tokens: Token[] = [];
  for (const piece of preTokenize(text)) {
    for (const part of applyMerges(piece)) {
      tokens.push({ id: pieceId(part), text: part });
    }
  }
  return tokens;
}

/**
 * Split into pre-tokens the way GPT-style tokenizers do: a run of letters
 * or digits absorbs one leading space, and a whitespace run gives up its
 * last space to the word that follows. Merges never cross these
 * boundaries, which is what makes whitespace edits reshape a paragraph.
 */
function preTokenize(text: string): string[] {
  return text.match(/ ?[A-Za-z]+| ?[0-9]+| ?[^\sA-Za-z0-9]+|\s+(?!\S)|\s+/g) ?? [];
}

/**
 * Merges within one pre-token, lowest rank first, exactly as BPE does.
 *
 * Repeatedly picking the best-ranked adjacent pair is what makes the
 * result depend on the whole pre-token rather than on a left-to-right
 * scan. A greedy longest-match would be prefix-stable except at the final
 * token and would understate how badly a slice can differ.
 */
function applyMerges(piece: string): string[] {
  const parts: string[] = Array.from(piece);
  for (;;) {
    let bestRank = Infinity;
    let bestAt = -1;
    for (let i = 0; i + 1 < parts.length; i++) {
      const left = parts[i];
      const right = parts[i + 1];
      if (left === undefined || right === undefined) continue;
      const rank = MERGE_RANK.get(mergeKey(left, right));
      if (rank !== undefined && rank < bestRank) {
        bestRank = rank;
        bestAt = i;
      }
    }
    if (bestAt < 0) return parts;
    const left = parts[bestAt];
    const right = parts[bestAt + 1];
    if (left === undefined || right === undefined) return parts;
    parts.splice(bestAt, 2, left + right);
  }
}

/**
 * Ordered merges: index is rank, and lower ranks win. `['e', 'd']` first
 * is deliberate, since it is what makes `ted` split as `t` + `ed` while
 * `te` stays whole.
 */
const MERGES: readonly (readonly [string, string])[] = [
  ['e', 'd'],
  ['i', 'n'],
  ['t', 'h'],
  ['e', 'r'],
  ['a', 'n'],
  ['o', 'n'],
  ['r', 'e'],
  ['a', 't'],
  ['e', 'n'],
  ['e', 's'],
  ['o', 'r'],
  ['s', 't'],
  ['l', 'e'],
  ['a', 'r'],
  ['t', 'e'],
  ['th', 'e'],
  ['in', 'g'],
  ['at', 'i'],
  ['ati', 'on'],
  ['m', 'en'],
  ['men', 't'],
  ['c', 'on'],
  ['p', 'r'],
  ['pr', 'o'],
  ['s', 'e'],
  ['u', 'r'],
  ['v', 'e'],
  ['l', 'y'],
  [' ', 'the'],
  [' ', 'an'],
  [' ', 'a'],
  [' ', 'to'],
  [' ', 'in'],
  [' ', 'or'],
  [' ', 'on'],
  [' ', 'st'],
  [' ', 'con'],
  [' ', 'pro'],
  [' ', 'se'],
  [' ', 'w'],
  ['t', 'o'],
  // Digit merges, so that a year behaves the way it does in a real
  // vocabulary: `20` is one token and `2026` is a different one, and
  // appending `26` to a prompt that ended in `20` rewrites the token the
  // model already had rather than adding one after it.
  ['2', '0'],
  ['2', '6'],
  ['20', '26'],
  ['0', '0'],
  ['1', '0'],
];

const MERGE_RANK: ReadonlyMap<string, number> = new Map(
  MERGES.map(([left, right], rank) => [mergeKey(left, right), rank]),
);

/**
 * A pair key that cannot collide. A merged piece can contain a space, so
 * joining a pair on one would give ("a", "b c") and ("a b", "c") the same
 * key, and one of them would silently take the other's rank.
 */
function mergeKey(left: string, right: string): string {
  return left + '\u0000' + right;
}

/**
 * A token's id as a pure function of its text.
 *
 * The obvious alternative, a table filled in order of first appearance,
 * gives the same piece different ids in different versions, which is
 * indistinguishable from a real divergence. Six bytes stays inside the
 * safe-integer range.
 */
function pieceId(piece: string): number {
  return createHash('sha256').update(piece, 'utf8').digest().readUIntBE(0, 6);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return JSON.stringify(clip(value));
  return String(value);
}

export function clip(text: string, limit = 40): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}
