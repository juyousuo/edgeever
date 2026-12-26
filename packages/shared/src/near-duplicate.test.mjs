import { describe, expect, test } from "bun:test";
import {
  createSimilarityScorer,
  NEAR_DUPLICATE_MAX_DISTANCE,
  NEAR_DUPLICATE_MAX_TOKENS,
  NEAR_DUPLICATE_MIN_SIMILARITY,
  NEAR_DUPLICATE_MIN_TOKENS,
  nearDuplicateDistance,
  nearDuplicateFingerprint,
  nearDuplicateLengthRange,
  nearDuplicateTokens,
} from "./near-duplicate";
import { createRandom, editWords, reformatNote, renderNote, syntheticWords } from "../../../tests/fixtures/synthetic-notes.mjs";

const compare = (left, right) => {
  const [a, b] = [nearDuplicateTokens(left), nearDuplicateTokens(right)];
  const [first, second] = [nearDuplicateFingerprint(a), nearDuplicateFingerprint(b)];
  const range = nearDuplicateLengthRange(first.pairs, NEAR_DUPLICATE_MIN_SIMILARITY);
  const distance = nearDuplicateDistance(first, second);
  const similarity = createSimilarityScorer(a)(b);
  return {
    distance,
    similarity,
    hit: second.pairs >= range.min && second.pairs <= range.max
      && distance <= NEAR_DUPLICATE_MAX_DISTANCE && similarity >= NEAR_DUPLICATE_MIN_SIMILARITY,
  };
};

describe("near-duplicate text", () => {
  test("ignores line breaks, Markdown markup, punctuation, case and character width", () => {
    const random = createRandom(11);
    for (let sample = 0; sample < 50; sample++) {
      const note = renderNote(syntheticWords(120, random), random);
      expect(compare(note, reformatNote(note))).toEqual({ distance: 0, similarity: 1, hit: true });
    }
    expect([...nearDuplicateTokens("**Weekly** Review：ＡＢＣ １２")]).toEqual([...nearDuplicateTokens("weekly\nreview: abc 12")]);
    expect([...nearDuplicateTokens("café")]).toEqual([...nearDuplicateTokens("cafe\u0301")]);
    expect([...nearDuplicateTokens("花園<!-- hidden note -->澆水")]).toEqual([...nearDuplicateTokens("花園澆水")]);
  });

  test("finds every copy with up to 5% of its words replaced, removed or added", () => {
    const random = createRandom(5);
    const missed = [];
    let withinThreeBits = 0;
    let samples = 0;
    for (const length of [40, 100, 400, 1500]) {
      for (let sample = 0; sample < 100; sample++) {
        const words = syntheticWords(length, random);
        for (const mode of ["replace", "remove", "insert"]) {
          const result = compare(renderNote(words, random), renderNote(editWords(words, 0.05, random, mode), random));
          samples++;
          if (result.distance <= 3) withinThreeBits++;
          if (!result.hit) missed.push({ length, mode, ...result });
        }
      }
    }
    expect(missed).toEqual([]);
    // Why the distance limit is not 3: at that limit most of these copies are lost.
    expect(withinThreeBits / samples).toBeLessThan(0.6);
  });

  test("does not call different notes on the same topic duplicates", () => {
    const random = createRandom(23);
    const notes = Array.from({ length: 150 }, () => renderNote(syntheticWords(300, random), random));
    const hits = notes.flatMap((note, index) => notes.slice(index + 1).filter((other) => compare(note, other).hit));
    expect(hits).toEqual([]);
  });

  test("skips only lengths that cannot reach the similarity limit", () => {
    for (const pairs of [11, 50, 333, 4_000]) {
      const { min, max } = nearDuplicateLengthRange(pairs, 0.8);
      const best = (other) => (2 * Math.min(pairs, other)) / (pairs + other);
      expect(best(min)).toBeGreaterThanOrEqual(0.8);
      expect(best(max)).toBeGreaterThanOrEqual(0.8);
      expect(best(min - 1)).toBeLessThan(0.8);
      expect(best(max + 1)).toBeLessThan(0.8);
    }
  });

  test("leaves very short text alone and bounds very long text", () => {
    expect(nearDuplicateFingerprint(nearDuplicateTokens("好，收到"))).toBeNull();
    expect(nearDuplicateFingerprint(nearDuplicateTokens("字".repeat(NEAR_DUPLICATE_MIN_TOKENS)))).not.toBeNull();
    expect(nearDuplicateTokens("字".repeat(NEAR_DUPLICATE_MAX_TOKENS + 10))).toHaveLength(NEAR_DUPLICATE_MAX_TOKENS);
    expect(createSimilarityScorer(nearDuplicateTokens(""))(nearDuplicateTokens("花園澆水"))).toBe(0);
  });
});
