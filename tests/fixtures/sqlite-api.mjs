import { Database } from "bun:sqlite";
import { globSync, readFileSync } from "node:fs";
import { callMcpTool } from "../../apps/api/src/index.ts";
import { runOnlineTableMigration } from "../../apps/api/src/table-storage-migration.ts";

const migrations = globSync("migrations/*.sql").sort().map((path) => readFileSync(path, "utf8"));

class Statement {
  constructor(owner, sql, bindings = []) { Object.assign(this, { owner, sql, bindings }); }
  bind(...bindings) { return new Statement(this.owner, this.sql, bindings); }
  // Lets a test run something else, such as another caller's write, right before a statement.
  async interrupt() { await this.owner.before?.(this.sql); }
  async all() { await this.interrupt(); this.owner.log.push(this.sql); return { results: this.owner.db.query(this.sql).all(...this.bindings), success: true, meta: {} }; }
  async first(column) {
    await this.interrupt();
    this.owner.log.push(this.sql);
    const row = this.owner.db.query(this.sql).get(...this.bindings) ?? null;
    return column === undefined ? row : row?.[column] ?? null;
  }
  async run() { await this.interrupt(); this.owner.log.push(this.sql); this.owner.db.query(this.sql).run(...this.bindings); return { results: [], success: true, meta: {} }; }
}

/**
 * The MCP tools on an in-process SQLite database with every migration applied.
 * `copyOf` starts from another fixture as it stands, which is much faster than a new one.
 */
export const sqliteApi = async ({ sharedStorage = true, copyOf } = {}) => {
  const sqlite = copyOf ? Database.deserialize(copyOf.sqlite.serialize()) : new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  if (!copyOf) for (const sql of migrations) sqlite.exec(sql);
  const now = new Date().toISOString();
  sqlite.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_a', 'A', 1), ('ws_b', 'B', 1)").run();
  for (const [id, workspace] of [["nb_a", "ws_a"], ["nb_other", "ws_a"], ["nb_b", "ws_b"]]) {
    sqlite.query("INSERT OR IGNORE INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(id, workspace, id, now, now);
  }
  const owner = { db: sqlite, log: [] };
  const db = {
    prepare: (sql) => new Statement(owner, sql),
    batch: async (statements) => (await owner.before?.("BATCH"), sqlite.transaction(() => statements.map((s) => {
      owner.log.push(s.sql);
      const results = /^\s*(SELECT|WITH)/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql) ? sqlite.query(s.sql).all(...s.bindings) : [];
      const changes = results.length ? 0 : sqlite.query(s.sql).run(...s.bindings).changes;
      return { results, success: true, meta: { changes } };
    }))()),
  };
  if (sharedStorage && !copyOf) for (let step = 0; step < 20; step++) if ((await runOnlineTableMigration(db, 100)).phase === "active") break;
  const caller = (options = {}) => {
    const auth = {
      kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
      scopes: ["read:memos", "write:memos"], workspaceId: "ws_a", role: "member", notebookAccess: null, ...options,
    };
    const context = { env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) };
    return (tool, args = {}) => callMcpTool(context, auth, tool, args);
  };
  /** Runs `action` before each statement that matches, `times` times at most. */
  const interruptBefore = (pattern, action, times = 1) => {
    owner.before = async (sql) => {
      if (!pattern.test(sql) || times < 1) return;
      times--;
      const { before } = owner;
      owner.before = undefined;
      await action();
      owner.before = before;
    };
  };
  return { sqlite, db, log: owner.log, caller, call: caller(), interruptBefore };
};
