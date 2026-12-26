// Measures near-duplicate lookups on invented notes in a local SQLite database.
// With --d1 it also counts the rows and queries of some lookups in Cloudflare's local D1 emulator.
// Usage: bun scripts/benchmark-near-duplicates.mjs [notes=10000] [lookups=600] [seed=2026] [--d1]
import { Database } from "bun:sqlite";
import { globSync, readFileSync } from "node:fs";
import { findSimilarMemos, refreshMemoFingerprints } from "../apps/api/src/memo-similarity-service.ts";
import { createSimilarityScorer, nearDuplicateDistance, nearDuplicateFingerprint, nearDuplicateTokens } from "../packages/shared/src/near-duplicate.ts";
import { createRandom, editWords, reformatNote, renderNote, syntheticWords } from "../tests/fixtures/synthetic-notes.mjs";

const [noteCount = 10_000, lookups = 600, seed = 2026] = process.argv.slice(2).filter((value) => value !== "--d1").map(Number);
const random = createRandom(seed);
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

if (process.argv.includes("--d1")) {
  const { openLocalD1 } = await import("../tests/fixtures/local-d1.mjs");
  const { db: d1, measure, dispose } = await openLocalD1();
  try {
    await d1.batch([
      d1.prepare("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws', 'Benchmark', 1)"),
      d1.prepare("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb', 'ws', 'Notes', 0, '', ''), ('nb_other', 'ws', 'Other', 1, '', '')"),
    ]);
    const bodies = notes.map((note) => ({ id: note.id, markdown: renderNote(note.words, random) }));
    for (let offset = 0; offset < bodies.length; offset += 100) {
      const chunk = JSON.stringify(bodies.slice(offset, offset + 100).map((body) => [body.id, body.markdown]));
      await d1.batch([
        d1.prepare("INSERT INTO memos (id, workspace_id, notebook_id, title, excerpt, tags_json, created_at, updated_at) SELECT value ->> 0, 'ws', 'nb', 'Note', '', '[]', '', '' FROM json_each(?)").bind(chunk),
        d1.prepare("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_text, content_hash, revision, created_at, updated_at) SELECT value ->> 0, '{}', value ->> 1, '', value ->> 0, 0, '', '' FROM json_each(?)").bind(chunk),
      ]);
    }
    const build = await measure(async () => { while (!(await refreshMemoFingerprints(d1, { memoLimit: 100 })).complete); });
    console.log(`Local D1 emulator, ${noteCount} notes. Index build: ${build.rowsRead} rows read, ${build.rowsWritten} written, ${build.queries} queries`);
    for (const [name, text, options] of [
      ["edited copy", (note) => reformatNote(renderNote(editWords(note.words, 0.05, random, "replace"), random)), {}],
      ["new note", () => renderNote(syntheticWords(40 + Math.floor(random() ** 3 * 2_000), random), random), {}],
      ["edited copy, one notebook only", (note) => reformatNote(renderNote(editWords(note.words, 0.05, random, "replace"), random)), { notebookId: "nb" }],
    ]) {
      const costs = [];
      let hits = 0;
      for (let lookup = 0; lookup < Math.min(lookups, 100); lookup++) {
        const cost = await measure(() => findSimilarMemos(d1, {
          workspaceId: "ws", contentMarkdown: text(notes[Math.floor(random() * notes.length)]), ...options,
        }));
        costs.push(cost);
        hits += Number(cost.result.similarMemos.length > 0);
      }
      const of = (key, digits = 0) => `median ${percentile(costs.map((cost) => cost[key]), 0.5).toFixed(digits)}, max ${Math.max(...costs.map((cost) => cost[key])).toFixed(digits)}`;
      console.log(`- ${name}: ${hits}/${costs.length} found; rows read ${of("rowsRead")}; queries ${of("queries")}; ms on this computer ${of("ms", 1)}`);
    }
  } finally {
    await dispose();
  }
}
