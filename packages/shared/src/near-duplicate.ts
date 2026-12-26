/**
 * Near-duplicate detection for note and table text.
 *
 * Runs in two steps, both local and dependency-free:
 *
 * 1. A 64-bit SimHash is compared by Hamming distance. It is cheap to store and
 *    scan, so it narrows a whole workspace down to a few candidates.
 * 2. The candidates' text is compared exactly (Dice coefficient over adjacent
 *    token pairs). This step decides, so an unrelated note that happens to have
 *    a close SimHash is never reported.
 *
 * SimHash distance alone cannot decide: changing 5% of the words of an ordinary
 * note moves its SimHash by about 6 bits and by up to 17, while a limit wide
 * enough for that also lets unrelated notes through.
 */

/** Bump when tokenization, hashing or weighting changes, so stored fingerprints are rebuilt. */
export const NEAR_DUPLICATE_VERSION = 1;

/** SimHash distance that keeps a note as a candidate for the exact comparison. */
export const NEAR_DUPLICATE_MAX_DISTANCE = 18;

/**
 * Lowest similarity reported as a near duplicate. Replacing, removing or adding
 * up to 5% of the tokens changes at most 10% of the pairs, so it stays above
 * this limit whatever the text is.
 */
export const NEAR_DUPLICATE_MIN_SIMILARITY = 0.8;

/** Shorter text ("OK", a single link) is too small to call a duplicate of anything. */
export const NEAR_DUPLICATE_MIN_TOKENS = 12;

/** Longer text is compared by its first part only, which bounds CPU time and memory. */
export const NEAR_DUPLICATE_MAX_TOKENS = 50_000;

export type NearDuplicateFingerprint = {
  /** Upper and lower half of the SimHash as signed 32-bit integers. */
  high: number;
  low: number;
  /** Number of compared token pairs, also used to skip texts of a very different length. */
  pairs: number;
};

export type NearDuplicateLimits = {
  maxDistance: number;
  minSimilarity: number;
};

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Marks belong to the letter before them.
const WORD_RE = /[\p{L}\p{N}\p{M}]/u;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HASH_SEED = 0x811c9dc5;
const LOW_SEED = 0x2545f491;
const HIGH_SEED = 0x6c62272e;

const mix = (value: number) => {
  let hash = value;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return hash ^ (hash >>> 16);
};

const addToHash = (hash: number, code: number) => Math.imul(hash ^ code, 0x01000193);

const pairHash = (first: number, second: number, seed: number) =>
  mix(Math.imul(first ^ seed, 0x9e3779b1) + Math.imul(second, 0x85ebca77));

/**
 * Turns text into hashed tokens: one per CJK character, one per run of other
 * letters and digits. Case, full-width forms, whitespace, line breaks,
 * punctuation and Markdown markup are dropped, so reflowing or reformatting a
 * note does not change its tokens.
 */
export const nearDuplicateTokens = (text: string): Int32Array => {
  const normalized = text.normalize("NFKC").toLowerCase().replace(HTML_COMMENT_RE, " ");
  const tokens = new Int32Array(Math.min(normalized.length, NEAR_DUPLICATE_MAX_TOKENS));
  let count = 0;
  let word = HASH_SEED;
  let inWord = false;
  for (let index = 0; index < normalized.length && count < tokens.length; index++) {
    const code = normalized.charCodeAt(index);
    // Common Han characters and ASCII are decided by range; the rest by Unicode class.
    let cjk = code >= 0x4e00 && code <= 0x9fff;
    let letter = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
    let point = code;
    if (!cjk && !letter && code >= 0x80) {
      point = normalized.codePointAt(index)!;
      if (point > 0xffff) index++;
      const character = String.fromCodePoint(point);
      cjk = CJK_RE.test(character);
      letter = !cjk && WORD_RE.test(character);
    }
    if (letter) {
      word = addToHash(word, point);
      inWord = true;
      continue;
    }
    if (inWord) {
      tokens[count++] = mix(word);
      word = HASH_SEED;
      inWord = false;
    }
    if (cjk && count < tokens.length) tokens[count++] = mix(addToHash(HASH_SEED, point));
  }
  if (inWord && count < tokens.length) tokens[count++] = mix(word);
  return tokens.slice(0, count);
};

/** Returns null when the text is too short to be compared. */
export const nearDuplicateFingerprint = (tokens: Int32Array): NearDuplicateFingerprint | null => {
  if (tokens.length < NEAR_DUPLICATE_MIN_TOKENS) return null;
  const votes = new Int32Array(64);
  for (let index = 0; index + 1 < tokens.length; index++) {
    const low = pairHash(tokens[index], tokens[index + 1], LOW_SEED);
    const high = pairHash(tokens[index], tokens[index + 1], HIGH_SEED);
    for (let bit = 0; bit < 32; bit++) {
      votes[bit] += ((low >>> bit) & 1) * 2 - 1;
      votes[bit + 32] += ((high >>> bit) & 1) * 2 - 1;
    }
  }
  let low = 0;
  let high = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (votes[bit] > 0) low |= 1 << bit;
    if (votes[bit + 32] > 0) high |= 1 << bit;
  }
  return { high, low, pairs: tokens.length - 1 };
};

const countBits = (value: number) => {
  let bits = value - ((value >>> 1) & 0x55555555);
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
  return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};

/** Number of different SimHash bits, 0 to 64. */
export const nearDuplicateDistance = (
  left: Pick<NearDuplicateFingerprint, "high" | "low">,
  right: Pick<NearDuplicateFingerprint, "high" | "low">,
) => countBits(left.high ^ right.high) + countBits(left.low ^ right.low);

/** Compares one text with several others without counting its own pairs again. */
export const createSimilarityScorer = (tokens: Int32Array) => {
  const total = Math.max(0, tokens.length - 1);
  // Open addressing over typed arrays: the same lookups through a Map take
  // several times longer, and every candidate goes through all of its pairs.
  const mask = 2 ** Math.ceil(Math.log2(total * 2 + 2)) - 1;
  const keys = new Int32Array(mask + 1);
  const counts = new Int32Array(mask + 1);
  const used = new Int32Array(mask + 1);
  const slotOf = (key: number) => {
    let slot = key & mask;
    while (counts[slot] && keys[slot] !== key) slot = (slot + 1) & mask;
    return slot;
  };
  for (let index = 0; index < total; index++) {
    const key = pairHash(tokens[index], tokens[index + 1], LOW_SEED);
    const slot = slotOf(key);
    keys[slot] = key;
    counts[slot]++;
  }
  /** 1 means the same token pairs, 0 means nothing in common. */
  return (other: Int32Array) => {
    const otherTotal = Math.max(0, other.length - 1);
    if (!total || !otherTotal) return 0;
    used.fill(0);
    let shared = 0;
    for (let index = 0; index < otherTotal; index++) {
      const slot = slotOf(pairHash(other[index], other[index + 1], LOW_SEED));
      if (used[slot] < counts[slot]) {
        used[slot]++;
        shared++;
      }
    }
    return (2 * shared) / (total + otherTotal);
  };
};

/**
 * Lengths that can still reach `minSimilarity`. The shared pairs cannot exceed
 * the shorter text, so skipping other lengths never loses a match.
 */
export const nearDuplicateLengthRange = (pairs: number, minSimilarity: number) => {
  const ratio = minSimilarity / (2 - minSimilarity);
  return { min: Math.ceil(pairs * ratio - 1e-9), max: Math.floor(pairs / ratio + 1e-9) };
};
