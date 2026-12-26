// Measures near-duplicate lookups on invented notes in a local SQLite database.
// Usage: bun scripts/benchmark-near-duplicates.mjs [notes=10000] [lookups=600] [seed=2026]
import { Database } from "bun:sqlite";
import { globSync, readFileSync } from "node:fs";
import { findSimilarMemos, refreshMemoFingerprints } from "../apps/api/src/memo-similarity-service.ts";
import { createSimilarityScorer, nearDuplicateDistance, nearDuplicateFingerprint, nearDuplicateTokens } from "../packages/shared/src/near-duplicate.ts";
import { createRandom, editWords, reformatNote, renderNote, syntheticWords } from "../tests/fixtures/synthetic-notes.mjs";

const noteCount = Number(process.argv[2] ?? 10_000);
const lookups = Number(process.argv[3] ?? 600);
const random = createRandom(Number(process.argv[4] ?? 2026));
const sqlite = new Database(":memory:");
for (const file of globSync("migrations/*.sql").sort()) sqlite.exec(readFileSync(file, "utf8"));
const prepare = (sql, bindings = []) => ({
  bind: (...values) => prepare(sql, values),
  all: async () => ({ results: sqlite.query(sql).all(...bindings), success: true, meta: {} }),
  first: async () => sqlite.query(sql).get(...bindings) ?? null,
  run: async () => { sqlite.query(sql).run(...bindings); return { results: [], success: true, meta: {} }; },
});
const db = { prepare, batch: async (statements) => sqlite.transaction(() => statements.map((statement) => statement.run()))() };

sqlite.exec("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws', 'Benchmark', 1)");
sqlite.exec("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb', 'ws', 'Notes', 0, '', '')");
const insertMemo = sqlite.query("INSERT INTO memos (id, workspace_id, notebook_id, title, excerpt, tags_json, created_at, updated_at) VALUES (?, 'ws', 'nb', 'Note', '', '[]', '', '')");
const insertContent = sqlite.query("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_text, content_hash, revision, created_at, updated_at) VALUES (?, '{}', ?, '', ?, 0, '', '')");
const notes = [];
sqlite.transaction(() => {
  for (let index = 0; index < noteCount; index++) {
    // 40 to about 2,000 words, most of them short, like a real notebook.
    const words = syntheticWords(40 + Math.floor(random() ** 3 * 2_000), random);
    const id = `memo_${index}`;
    insertMemo.run(id);
    insertContent.run(id, renderNote(words, random), id);
    notes.push({ id, words });
  }
})();

const percentile = (values, share) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))];
const summary = (values) => `median ${percentile(values, 0.5).toFixed(2)}, p95 ${percentile(values, 0.95).toFixed(2)}, max ${Math.max(...values).toFixed(2)}`;

let started = performance.now();
while (!(await refreshMemoFingerprints(db, { memoLimit: 100 })).complete);
console.log(`Notes: ${noteCount}; first index build ${((performance.now() - started) / 1000).toFixed(1)} s`);

const timings = [];
let found = 0;
let unrelatedHits = 0;
const distances = [];
for (let lookup = 0; lookup < lookups; lookup++) {
  const note = notes[Math.floor(random() * notes.length)];
  const mode = ["replace", "remove", "insert"][lookup % 3];
  const copy = reformatNote(renderNote(editWords(note.words, 0.05, random, mode), random));
  started = performance.now();
  const { similarMemos } = await findSimilarMemos(db, { workspaceId: "ws", contentMarkdown: copy });
  timings.push(performance.now() - started);
  if (similarMemos.some((memo) => memo.memoId === note.id)) found++;
  unrelatedHits += similarMemos.filter((memo) => memo.memoId !== note.id).length;
  distances.push(nearDuplicateDistance(
    nearDuplicateFingerprint(nearDuplicateTokens(copy)),
    nearDuplicateFingerprint(nearDuplicateTokens(renderNote(note.words, random))),
  ));
}
const newTimings = [];
for (let lookup = 0; lookup < lookups; lookup++) {
  const note = renderNote(syntheticWords(40 + Math.floor(random() ** 3 * 2_000), random), random);
  started = performance.now();
  const { similarMemos } = await findSimilarMemos(db, { workspaceId: "ws", contentMarkdown: note });
  newTimings.push(performance.now() - started);
  unrelatedHits += similarMemos.length;
}
console.log(`Lookup of an edited copy among ${noteCount} notes, ms: ${summary(timings)}`);
console.log(`Lookup of a new note among ${noteCount} notes, ms: ${summary(newTimings)}`);
console.log(`Copies with 5% of the words changed: ${found}/${lookups} found, ${unrelatedHits} unrelated notes reported`);
console.log(`Share within a SimHash distance of 3: ${((distances.filter((value) => value <= 3).length / lookups) * 100).toFixed(1)}%; largest distance ${Math.max(...distances)}`);

const [left, right] = [0, 1].map(() => nearDuplicateTokens(renderNote(syntheticWords(400, random), random)));
const [first, second] = [nearDuplicateFingerprint(left), nearDuplicateFingerprint(right)];
started = performance.now();
for (let index = 0; index < 1_000_000; index++) nearDuplicateDistance(first, second);
console.log(`One SimHash comparison: ${(performance.now() - started).toFixed(1)} ns`);
const score = createSimilarityScorer(left);
started = performance.now();
for (let index = 0; index < 1_000; index++) score(right);
console.log(`One text comparison (400 words): ${((performance.now() - started) / 1_000).toFixed(3)} ms`);
