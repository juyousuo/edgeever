import { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";

// An operator-provisioned local database file. No credentials, browser data,
// prompt text, session ID or task content are stored in this journal.
export function openWorkItemJournal(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.startsWith("\\\\")) {
    throw new TypeError("A dedicated local journal path is required.");
  }
  const db = new Database(path, {create:true, strict:true});
  try {
    db.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    db.exec(`CREATE TABLE IF NOT EXISTS work_item_receipt_reservations(
      work_item_key TEXT PRIMARY KEY NOT NULL, receipt_id TEXT NOT NULL,
      binding_sha TEXT NOT NULL, reserved_at INTEGER NOT NULL
    ) STRICT;`);
    const insert = db.prepare(`INSERT INTO work_item_receipt_reservations
      (work_item_key, receipt_id, binding_sha, reserved_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(work_item_key) DO NOTHING`);
    return {
      reserve(key, record) {
        if (typeof key !== "string" || key.length > 512 || !record || typeof record.receiptId !== "string"
          || !/^wi-[a-f0-9-]{36}$/.test(record.receiptId) || typeof record.digest !== "string"
          || !/^[a-f0-9]{64}$/.test(record.digest)) throw new TypeError("Invalid reservation.");
        return insert.run(key, record.receiptId, record.digest, Date.now()).changes === 1;
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
