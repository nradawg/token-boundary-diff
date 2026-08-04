/**
 * The report, and the two numbers that disagree inside it.
 *
 * `sharedPrefixTokens` is what a runtime can reuse. `naivePrefixTokens` is
 * what a character diff promises. They are both computed here, on purpose,
 * because the gap between them is the thing nobody can see in production:
 * a cache hit rate that sags by three percent looks like noise, and no
 * error is ever raised.
 */

import {
  charsCovered,
  commonCharPrefix,
  naivePrefixTokens,
  sharedTokenPrefix,
  sharedTokenSuffix,
  tokenAt,
} from './prefix.js';
import {
  TokenBoundaryError,
  tokenizeChecked,
  type Token,
  type Tokenizer,
} from './tokens.js';

export interface DiffOptions {
  /**
   * REQUIRED. The tokenizer the target model uses.
   *
   * There is deliberately no default. Every number in the report is a
   * count of that tokenizer's tokens, and a shared prefix measured with a
   * different vocabulary describes a cache nobody is filling.
   */
  tokenize: Tokenizer;
  /**
   * Tokens per cache block, when the provider caches in blocks rather than
   * at every position. Omit it and the block section of the report is
   * null rather than guessed at.
   */
  blockSize?: number;
}

/** Where the two versions stop being the same token sequence. */
export interface BoundaryShift {
  /** Character offset of the first differing character. */
  editAt: number;
  /**
   * Character offset where the shared token prefix ends. Never greater
   * than `editAt`, and smaller whenever the edit moved a boundary that
   * sits before it.
   */
  reuseEndsAt: number;
  /** Index of the first token the two versions do not share. */
  tokenIndex: number;
  /** That token in each version, or null when the version ends there. */
  a: Token | null;
  b: Token | null;
}

/** Reuse after the provider's block quantization is applied. */
export interface CacheBlocks {
  blockSize: number;
  /** Whole blocks of shared prefix, which is what actually gets reused. */
  blocks: number;
  /** Tokens those blocks cover. */
  tokens: number;
  /** Shared tokens in the incomplete trailing block, recomputed anyway. */
  forfeitedTokens: number;
  /** Blocks the naive count claims. */
  naiveBlocks: number;
  /**
   * Blocks promised that will not be reused. Zero most of the time and
   * then suddenly one, because a naive overcount only costs a block when
   * it happens to straddle a block boundary. That is why the symptom is
   * intermittent.
   */
  overstatedBlocks: number;
}

export interface PromptDiff {
  identical: boolean;
  a: { chars: number; tokens: number };
  b: { chars: number; tokens: number };
  /** Leading tokens both versions share. The reusable prefix. */
  sharedPrefixTokens: number;
  /** Characters those tokens cover. */
  sharedPrefixChars: number;
  /** Longest common character prefix, clamped to a code point boundary. */
  commonPrefixChars: number;
  /** Tokens in a tokenization of that common character prefix. */
  naivePrefixTokens: number;
  /**
   * `naivePrefixTokens - sharedPrefixTokens`: tokens a character diff
   * promises that the runtime will not reuse.
   *
   * Signed. It is positive in every case worth worrying about, but a
   * tokenizer whose merges bridge the cut can make a truncated prefix
   * tokenize into fewer tokens than the versions share, and rounding that
   * to zero would hide it.
   */
  overstatedTokens: number;
  /**
   * `commonPrefixChars - sharedPrefixChars`: characters identical in both
   * versions that still land outside the reusable prefix, because the
   * token covering them was re-merged by the edit that follows.
   */
  strandedChars: number;
  boundary: BoundaryShift | null;
  /** Trailing tokens both versions share, not overlapping the prefix. */
  sharedSuffixTokens: number;
  /** Tokens between the shared prefix and the shared suffix. */
  changedTokens: { a: number; b: number };
  /**
   * True when removing every whitespace character makes the two versions
   * identical. The edit a text diff calls cosmetic, and the one most
   * likely to move a boundary anyway, since pre-tokenizers attach a
   * leading space to the word that follows it.
   */
  whitespaceOnly: boolean;
  cache: CacheBlocks | null;
}

/**
 * Diff two rendered prompt versions in token space.
 *
 * Both versions are tokenized whole. Nothing here tokenizes a slice and
 * treats the result as authoritative, except `naivePrefixTokens`, which
 * exists to be reported as wrong.
 */
export function diffPromptVersions(a: string, b: string, options: DiffOptions): PromptDiff {
  if (typeof options !== 'object' || options === null) {
    throw new TokenBoundaryError(
      'diffPromptVersions needs an options object with a tokenize function. Pass the tokenizer ' +
        'the target model uses; there is no default, because a token count from the wrong ' +
        'vocabulary is not an approximation of the right one.',
      'badArgs',
    );
  }
  const blockSize = checkBlockSize(options.blockSize);

  const ta = tokenizeChecked(a, options.tokenize);
  const tb = tokenizeChecked(b, options.tokenize);

  const identical = a === b;
  const sharedPrefixTokens = sharedTokenPrefix(ta, tb);
  const sharedPrefixChars = charsCovered(ta, sharedPrefixTokens);
  const commonPrefixChars = commonCharPrefix(a, b);

  // Identical versions need no third tokenization: the common character
  // prefix is the whole version, so tokenizing it would reproduce `ta`
  // exactly. Skipping it also keeps the common case, a diff of a prompt
  // against itself, at two tokenizer calls instead of three.
  const naive = identical
    ? ta.tokens.length
    : naivePrefixTokens(a, b, options.tokenize);

  const sharedSuffixTokens = sharedTokenSuffix(ta, tb, sharedPrefixTokens);

  return {
    identical,
    a: { chars: a.length, tokens: ta.tokens.length },
    b: { chars: b.length, tokens: tb.tokens.length },
    sharedPrefixTokens,
    sharedPrefixChars,
    commonPrefixChars,
    naivePrefixTokens: naive,
    overstatedTokens: naive - sharedPrefixTokens,
    strandedChars: commonPrefixChars - sharedPrefixChars,
    boundary: identical
      ? null
      : {
          editAt: commonPrefixChars,
          reuseEndsAt: sharedPrefixChars,
          tokenIndex: sharedPrefixTokens,
          a: tokenAt(ta, sharedPrefixTokens),
          b: tokenAt(tb, sharedPrefixTokens),
        },
    sharedSuffixTokens,
    changedTokens: {
      a: ta.tokens.length - sharedPrefixTokens - sharedSuffixTokens,
      b: tb.tokens.length - sharedPrefixTokens - sharedSuffixTokens,
    },
    whitespaceOnly: !identical && stripWhitespace(a) === stripWhitespace(b),
    cache: blockSize === null ? null : quantize(sharedPrefixTokens, naive, blockSize),
  };
}

/**
 * A build gate: fail when the reusable prefix drops below what the caller
 * budgeted for.
 *
 * Exactly one of `atLeastTokens` and `atLeastRatio` is required. Accepting
 * neither would make the call a no-op that reads like a check, and
 * accepting both would leave the caller guessing which one fired.
 */
export interface ReuseExpectation extends DiffOptions {
  /** Minimum shared prefix, in tokens. */
  atLeastTokens?: number;
  /** Minimum shared prefix as a fraction of version A's tokens, 0 to 1. */
  atLeastRatio?: number;
}

export function assertPrefixReuse(a: string, b: string, options: ReuseExpectation): PromptDiff {
  const hasTokens = options.atLeastTokens !== undefined;
  const hasRatio = options.atLeastRatio !== undefined;
  if (hasTokens === hasRatio) {
    throw new TokenBoundaryError(
      hasTokens
        ? 'assertPrefixReuse was given both atLeastTokens and atLeastRatio. Pass exactly one, ' +
            'so that a failure names the threshold that was actually crossed.'
        : 'assertPrefixReuse was given no threshold. Pass atLeastTokens for an absolute floor ' +
            'or atLeastRatio for a fraction of version A, otherwise this call reads like a ' +
            'check and enforces nothing.',
      'badArgs',
    );
  }

  const diff = diffPromptVersions(a, b, options);

  if (hasTokens) {
    const floor = options.atLeastTokens;
    if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0) {
      throw new TokenBoundaryError(
        'atLeastTokens was ' + String(floor) + '; it has to be a finite, non-negative number of ' +
          'tokens.',
        'badArgs',
      );
    }
    if (diff.sharedPrefixTokens < floor) {
      throw new TokenBoundaryError(shortfallMessage(diff, floor), 'reuseTooLow');
    }
    return diff;
  }

  const ratio = options.atLeastRatio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new TokenBoundaryError(
      'atLeastRatio was ' + String(ratio) + '; it has to be a fraction between 0 and 1 of ' +
        "version A's tokens.",
      'badArgs',
    );
  }
  if (diff.a.tokens === 0) {
    throw new TokenBoundaryError(
      'atLeastRatio is a fraction of version A, and version A tokenized to nothing, so the ' +
        'fraction has no value. Use atLeastTokens if an empty baseline is expected here.',
      'badArgs',
    );
  }
  const floor = Math.ceil(ratio * diff.a.tokens);
  if (diff.sharedPrefixTokens < floor) {
    throw new TokenBoundaryError(shortfallMessage(diff, floor), 'reuseTooLow');
  }
  return diff;
}

function shortfallMessage(diff: PromptDiff, floor: number): string {
  const parts = [
    'The two versions share a prefix of ' +
      String(diff.sharedPrefixTokens) +
      ' tokens, below the ' +
      String(floor) +
      ' required.',
  ];
  if (diff.boundary !== null) {
    parts.push(
      'Reuse ends at character ' +
        String(diff.boundary.reuseEndsAt) +
        ', while the first differing character is at ' +
        String(diff.boundary.editAt) +
        '.',
    );
  }
  if (diff.strandedChars > 0) {
    const one = diff.strandedChars === 1;
    parts.push(
      'The ' +
        count(diff.strandedChars, 'character') +
        ' between those two offsets ' +
        (one ? 'is' : 'are') +
        ' identical in both versions and ' +
        (one ? 'is' : 'are') +
        ' recomputed anyway, because the edit re-merged the token covering ' +
        (one ? 'it' : 'them') +
        '.',
    );
  }
  if (diff.whitespaceOnly) {
    parts.push(
      'The only difference between these versions is whitespace, which is exactly the edit a ' +
        'text diff reports as cosmetic.',
    );
  }
  parts.push(
    'Move the edit later in the prompt, or lower the threshold to match what the tokenizer ' +
      'actually allows.',
  );
  return parts.join(' ');
}

/** A plain-text rendering of the report, for logs and CI output. */
export function formatDiff(diff: PromptDiff): string {
  const lines = [
    'A: ' + String(diff.a.chars) + ' chars, ' + String(diff.a.tokens) + ' tokens',
    'B: ' + String(diff.b.chars) + ' chars, ' + String(diff.b.tokens) + ' tokens',
  ];
  if (diff.identical) {
    lines.push('identical: the whole tokenization is reusable');
    return lines.join('\n');
  }
  const boundary = diff.boundary;
  if (boundary !== null) {
    lines.push('first differing character: ' + String(boundary.editAt));
    lines.push(
      'shared token prefix: ' +
        String(diff.sharedPrefixTokens) +
        ' tokens, ending at character ' +
        String(boundary.reuseEndsAt),
    );
  }
  lines.push('a character diff would report: ' + String(diff.naivePrefixTokens) + ' tokens');
  lines.push(
    'overstated by: ' +
      count(diff.overstatedTokens, 'token') +
      ', ' +
      count(diff.strandedChars, 'identical character') +
      ' recomputed',
  );
  if (diff.whitespaceOnly) {
    lines.push('this edit is whitespace only');
  }
  const cache = diff.cache;
  if (cache !== null) {
    lines.push(
      'cache blocks of ' +
        String(cache.blockSize) +
        ': ' +
        String(cache.blocks) +
        ' reusable (' +
        String(cache.tokens) +
        ' tokens), ' +
        String(cache.forfeitedTokens) +
        ' shared tokens forfeited, ' +
        String(cache.overstatedBlocks) +
        ' blocks overstated',
    );
  }
  return lines.join('\n');
}

/**
 * Round the shared prefix down to whole cache blocks.
 *
 * Down, never to nearest. A partial block is not partially reused: the
 * provider recomputes it, and reporting it as reused is the same class of
 * error this library exists to catch, one layer up.
 */
function quantize(shared: number, naive: number, blockSize: number): CacheBlocks {
  const blocks = Math.floor(shared / blockSize);
  const naiveBlocks = Math.floor(naive / blockSize);
  return {
    blockSize,
    blocks,
    tokens: blocks * blockSize,
    forfeitedTokens: shared - blocks * blockSize,
    naiveBlocks,
    overstatedBlocks: naiveBlocks - blocks,
  };
}

function checkBlockSize(blockSize: number | undefined): number | null {
  if (blockSize === undefined) return null;
  if (typeof blockSize !== 'number' || !Number.isInteger(blockSize) || blockSize < 1) {
    throw new TokenBoundaryError(
      'blockSize was ' + String(blockSize) + '; a cache block size has to be a positive whole ' +
        'number of tokens. Leave it out to omit the block section rather than have this ' +
        "library invent a provider's granularity.",
      'badArgs',
    );
  }
  return blockSize;
}

function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * "1 token" rather than "1 tokens". The counts in these messages are read
 * by people deciding whether to move an edit, and a report that cannot
 * conjugate reads like a report nobody checked.
 */
function count(quantity: number, noun: string): string {
  return String(quantity) + ' ' + noun + (quantity === 1 ? '' : 's');
}
