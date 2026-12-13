# token-boundary-diff

Diff two prompt versions in token space and find out how much of the old one a runtime will actually reuse.

```ts
import { diffPromptVersions, formatDiff } from 'token-boundary-diff';

const diff = diffPromptVersions(previous, current, {
  tokenize,          // required: the tokenizer the target model uses
  blockSize: 128,    // optional: the provider's cache block size
});

diff.sharedPrefixTokens;   // 21, what the runtime reuses
diff.naivePrefixTokens;    // 22, what a character diff promises
diff.strandedChars;        // 1 identical character, recomputed anyway
diff.whitespaceOnly;       // true: the edit was a double space collapsed to one
```

`formatDiff(diff)` renders the same thing for a log or a CI job:

```
A: 3980 chars, 2773 tokens
B: 3979 chars, 2772 tokens
first differing character: 29
shared token prefix: 21 tokens, ending at character 28
a character diff would report: 22 tokens
overstated by: 1 token, 1 identical character recomputed
this edit is whitespace only
cache blocks of 128: 0 reusable (0 tokens), 21 shared tokens forfeited, 0 blocks overstated
```

Two of those 2773 tokens moved. The other 2751 are byte for byte identical and every one of them is recomputed, because a prefix cache matches by position.

## The obvious implementation over-reports

Take the longest common character prefix of the two versions, tokenize that substring, count the tokens. One line, and it is wrong:

```ts
const shared = tokenize(a.slice(0, commonCharacterPrefix(a, b))).length;  // too high
```

Tokenizing a prefix is not the same as taking a prefix of a tokenization. Byte-pair merges are chosen by looking at neighbours, so the merge that consumes the last characters of the common region is decided by the bytes that follow it. Those bytes are exactly the ones the edit changed.

Concretely, with a tokenizer whose merge table ranks `ed` above `te`, which is the kind of ordering a real vocabulary has:

```
version A: ... "rate the note"    tokens: ... "n" "o" "te"
version B: ... "rate the noted"   tokens: ... "n" "o" "t"  "ed"
```

The two versions agree on every character of A. A character diff hands you all 13 characters of `"rate the note"`, you tokenize that string, and it comes back with the same tokens A has, so the count looks right. It is not. In B the `t` and the `e` were pulled apart by a character that arrived after them, so the position holding `te` in A holds `t` in B. The shared prefix is one token shorter than the substring says, and the two characters it covered get recomputed.

Scale that up and the numbers stop being cute. An edit at character 4000 moves the boundary at character 3990. The tool reports 900 tokens reused and the runtime reuses 870. Nothing errors. The only symptom is a cache hit rate that sags a few percent, which reads as noise.

Whitespace is the worst case, because a whitespace edit is the one a text diff labels cosmetic. Pre-tokenizers attach a leading space to the word that follows, so `" the"` is a single token and a run of two spaces is a whitespace token plus that word token. Collapse the double space to a single space and the space you deleted is not the one that disappears: the surviving space is absorbed into the next word, one token vanishes from that position, and every token after it shifts. That is the run above. A one character edit at offset 28 of a 3980 character prompt costs 2752 of 2773 tokens.

## What this does instead

**Both versions are tokenized whole, and only whole.** The shared prefix is the number of leading positions where the two token sequences agree, comparing id and text. That is the definition of what a prefix cache can reuse, and it is the only measurement that does not depend on where you happened to cut the string. Nothing in the library tokenizes a slice and treats the answer as authoritative.

**The naive count is computed anyway, and reported beside the real one.** `naivePrefixTokens` is exported under a name that says what it is. It exists because "your tool said 900 and the runtime reused 870" is only diagnosable when both numbers appear in the same report, and because the difference between them is the actual output: `overstatedTokens` is the promise that will not be kept.

The gap is reported signed rather than clamped at zero. It is positive in every case worth worrying about, but a tokenizer whose merges bridge the cut can make a truncated prefix tokenize into fewer tokens than the versions genuinely share, and rounding that away would hide a real disagreement.

**Two offsets, not one.** `boundary.editAt` is where the first character differs. `boundary.reuseEndsAt` is where reuse actually stops. `strandedChars` is the distance between them: characters that are identical in both versions and outside the reusable prefix anyway, because the token covering them was re-merged. That number is what tells you whether the edit is worth moving.

**The tokenizer has to report the characters each token covers.** A tokenizer that only returns ids can say position 870 changed. It cannot say reuse stops at character 3990, and the character offset is the half a caller can act on. So `{ id, text }` is the contract, the pieces have to reassemble into the input exactly, and `tokenizeChecked` refuses anything that does not: a NaN id (which compares unequal to itself and collapses the prefix to zero), an id that is not a non-negative safe integer, a token whose text is missing, pieces that drop a newline, a tokenization that stops short of the end. Each of those produces a wrong number rather than an error if it is allowed through.

There is no default tokenizer, deliberately. Every count in the report is a count of one specific vocabulary's tokens, and a shared prefix measured against a different vocabulary describes a cache nobody is filling.

**Block quantization rounds down.** Providers that cache in blocks do not partially reuse a partial block. `cache.blocks` is `floor(sharedPrefixTokens / blockSize)` and `cache.forfeitedTokens` is the remainder, which is shared and recomputed anyway. `cache.overstatedBlocks` is where the naive count actually costs something: usually zero, and then suddenly one, because a small overcount only loses a block when it happens to straddle a boundary. That is why the symptom is intermittent.

**`assertPrefixReuse` is a build gate.** It takes exactly one threshold, `atLeastTokens` or `atLeastRatio`. Neither would make the call a no-op that reads like a check; both would leave a failure ambiguous about which one fired. A failure names the shared prefix, the two offsets, the stranded characters, and whether the edit that caused it was whitespace only.

```
The two versions share a prefix of 21 tokens, below the 2000 required. Reuse ends at
character 28, while the first differing character is at 29. The 1 character between
those two offsets is identical in both versions and is recomputed anyway, because the
edit re-merged the token covering it. The only difference between these versions is
whitespace, which is exactly the edit a text diff reports as cosmetic. Move the edit
later in the prompt, or lower the threshold to match what the tokenizer actually allows.
```

**`tokenizerFromCodec` adapts a real tokenizer.** Tokenizer libraries expose `encode(text)` returning ids and `decode(ids)` returning a string or UTF-8 bytes, not `{ id, text }` pairs. Pass that pair in and get a `Tokenizer` back:

```ts
import { diffPromptVersions, tokenizerFromCodec } from 'token-boundary-diff';

const tokenize = tokenizerFromCodec({
  encode: (text) => enc.encode(text),   // number[] or a typed array
  decode: (ids) => enc.decode(ids),     // string or Uint8Array
});
diffPromptVersions(previous, current, { tokenize });
```

Ids are decoded in the smallest runs that reproduce the input, so a character whose bytes are split across tokens stays whole: the tokens before the last one in the run cover no characters and the last one carries the character. Decoding ids one at a time turns each half into U+FFFD. A codec that adds special tokens with visible text, normalizes, or truncates is refused with `badTokenizer`. Decode is called at least once per token, so this costs more than the tokenizer alone.

`sketchBpeTokenizer` ships with the library for tests and demonstrations. It is a real byte-pair implementation over a small merge table, with the two properties that matter reproduced faithfully: merges are ranked rather than greedy left to right, and pre-tokenization attaches a leading space to the following word. It is not any model's vocabulary. Use the tokenizer of the model you are actually calling.

## Known limitations

**A shared token prefix is necessary for a cache hit, not sufficient.** Providers key their caches on more than the token sequence: model id, tool schemas, system block structure, sampling settings on some backends. This library answers the token question only.

**Non-determinism in the tokenizer is undetectable here.** Every number assumes `tokenize` is a pure function of its input. A tokenizer that returns different tokens for the same string on two calls produces a report that is internally consistent and meaningless, and catching it would mean tokenizing everything twice on every diff.

**`blockSize` is your assumption, not a discovered fact.** Some providers cache at explicit breakpoints, some at fixed block boundaries, some at every position. Leave it out and the block section is null rather than guessed at.

**The common character prefix is clamped to a code point boundary, not a grapheme cluster.** Splitting a surrogate pair would produce a string no tokenizer handles the same way, so that never happens. A combining mark or a joined emoji sequence can still fall across the boundary, which is correct in token space and looks odd if you print the sliced text.

**`sharedSuffixTokens` is a diagnostic, not a reuse figure.** It says the two versions end with the same tokens. A prefix cache cannot use them, because they are at different positions. It is there to show you that a cosmetic edit shifted an entire prompt rather than rewriting it.

**A diff costs three tokenizations**, two versions plus the substring for the naive comparison, so roughly three times the cost of tokenizing one version. If you only want the honest number, call `tokenizeChecked` twice and `sharedTokenPrefix` on the results.

**The middle is not aligned.** The report gives the shared prefix, the shared suffix, and the size of the changed region between them. It does not produce an edit script for what changed inside.

## Test

```bash
npm install
npm test   # 119 tests: boundary shifts, whitespace edits, block quantization, tokenizer contract, codec adapter
```

The naive implementation is written out in the tests, in full, and asserted to disagree with the honest one.

## License

MIT
