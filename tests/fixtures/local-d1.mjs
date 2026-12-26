// Cloudflare's local D1 emulator with every migration applied, for measurements.
// It counts rows like D1 does, but its times are those of this computer and
// include the hop to the emulator. They say nothing about a deployed database.
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

export const openLocalD1 = async () => {
  const requireWrangler = createRequire(new URL("../../packages/wrangler/package.json", import.meta.url));
  const wrangler = requireWrangler.resolve("edgeever-wrangler-cli");
  const { unstable_splitSqlQuery } = await import(wrangler);
  const { Miniflare } = createRequire(wrangler)("miniflare");
  const miniflare = new Miniflare({
    modules: true, script: "export default {};", compatibilityDate: "2026-07-14", d1Databases: { DB: "edgeever-benchmark" },
  });
  const d1 = await miniflare.getD1Database("DB");
  for (const file of globSync("migrations/*.sql").sort()) {
    await d1.batch(unstable_splitSqlQuery(readFileSync(file, "utf8")).map((sql) => d1.prepare(sql)));
  }

  const usage = { queries: 0, rowsRead: 0, rowsWritten: 0 };
  const count = (result) => {
    usage.queries++;
    usage.rowsRead += result.meta.rows_read ?? 0;
    usage.rowsWritten += result.meta.rows_written ?? 0;
    return result;
  };
  const wrap = (statement) => ({
    statement,
    bind: (...values) => wrap(statement.bind(...values)),
    all: async () => count(await statement.all()),
    run: async () => count(await statement.run()),
    first: async (column) => {
      const row = count(await statement.all()).results[0] ?? null;
      return column === undefined ? row : row?.[column] ?? null;
    },
  });
  return {
    db: {
      prepare: (sql) => wrap(d1.prepare(sql)),
      batch: async (statements) => (await d1.batch(statements.map(({ statement }) => statement))).map(count),
    },
    /** Runs a task and returns what it cost. */
    measure: async (task) => {
      const before = { ...usage };
      const started = performance.now();
      const result = await task();
      const ms = performance.now() - started;
      return { result, ms, ...Object.fromEntries(Object.keys(usage).map((key) => [key, usage[key] - before[key]])) };
    },
    dispose: () => miniflare.dispose(),
  };
};
