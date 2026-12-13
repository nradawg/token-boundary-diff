/**
 * token-boundary-diff: how much of the old prompt the runtime will really
 * reuse.
 *
 * The obvious implementation takes the longest common character prefix of
 * two prompt versions, tokenizes that substring, and reports its length as
 * the shared token prefix. It is one line and it over-reports.
 *
 * Tokenizing a prefix is not the same as taking a prefix of a
 * tokenization. Byte-pair merges are chosen by looking at neighbours, so
 * the merge that consumes the last characters of the common region is
 * decided by the bytes that follow it. Change a word at character 4000 and
 * the boundary at character 3990 moves with it: the real shared prefix
 * ends earlier than the character diff says, and the tokens in between
 * cover text both versions contain but neither version tokenizes the same
 * way.
 *
 * The failure mode is quiet. Nothing throws. The tool reports 900 tokens
 * reused, the runtime reuses 870, and the only visible symptom is a cache
 * hit rate that sags a little. Whitespace makes it worse: a pre-tokenizer
 * attaches a leading space to the word that follows, so collapsing a
 * double space to a single one, which every text diff calls cosmetic,
 * hands that space to the next word and re-tokenizes the rest of the
 * paragraph.
 *
 * So both versions are tokenized whole, and the shared prefix is the
 * number of leading positions where the two token sequences agree. The
 * naive count is computed as well and reported beside it, because "your
 * tool said 900 and the runtime reused 870" is only diagnosable when both
 * numbers appear in the same report:
 *
 *     const diff = diffPromptVersions(v1, v2, { tokenize, blockSize: 128 });
 *     diff.sharedPrefixTokens;   // 870, what the runtime reuses
 *     diff.naivePrefixTokens;    // 900, what a character diff promises
 *     diff.strandedChars;        // 41 identical characters, recomputed
 *
 * The tokenizer is injected and there is no default, since every number
 * here is a count of one specific vocabulary's tokens. It has to report
 * the characters each token covers: a tokenizer that only returns ids can
 * say that position 870 changed but not that reuse stops at character
 * 3990, and the character offset is the part a caller can act on.
 */

export * from './tokens.js';
export * from './prefix.js';
export * from './diff.js';
export * from './encoder.js';
