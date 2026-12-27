import type { AuditActor } from "./api-context";
import { isoNow } from "./entity-utils";
import { deleteStoredObjects, type ObjectStorageEnvironment } from "./object-storage";
import { isAgent, type Touched } from "./original-texts";
import type { DatabaseAdapter, PreparedStatementAdapter } from "./storage-contract";

/*
 * A stored file that is deleted does not come back when a transaction is rolled back, and nobody can say when
 * a deletion that hangs has really ended. So the transaction goes first where an agent deletes files. It holds
 * the guard for originals, takes the files from their notes and puts them on the list deleted_files. Only then
 * they go from the storage, however long that takes, and a file stays on the list until it is gone.
 *
 * A file on the list never belongs to a note again: every upload gets a key of its own, and a note that comes
 * back from the trash comes back without it. So nothing that is still being deleted belongs to a note that is
 * marked as an original by then.
 */
type StoredFile = { storage_config_id: string; object_key: string };

const FILES_PER_CALL = 1000;
const AGAIN_MS = 60 * 60_000;

/** Puts files on the list. The SQL begins with FROM and calls the rows of resources r. */
const listFiles = (db: DatabaseAdapter, { sql, binds }: Touched, now: string): PreparedStatementAdapter => db.prepare(
  `INSERT INTO deleted_files (storage_config_id, object_key, deleted_at, due_at) SELECT r.storage_config_id, r.object_key, ?, ? ${sql}
   ON CONFLICT (storage_config_id, object_key) DO UPDATE SET due_at = excluded.due_at`,
).bind(now, now, ...binds);

/** Deletes files on the list from the storage. One that cannot be deleted now stays on the list for later. */
const deleteListed = async (env: ObjectStorageEnvironment, files: StoredFile[]) => {
  const { db } = env.storage;
  const keys = new Map<string, string[]>();
  for (const file of files) {
    const same = keys.get(file.storage_config_id);
    if (same) same.push(file.object_key);
    else keys.set(file.storage_config_id, [file.object_key]);
  }
  for (const [config, all] of keys) {
    for (let from = 0; from < all.length; from += FILES_PER_CALL) {
      const some = all.slice(from, from + FILES_PER_CALL);
      const these = "WHERE storage_config_id = ? AND object_key IN (SELECT value FROM json_each(?))";
      try {
        await deleteStoredObjects(env, some.map((object_key) => ({ storage_config_id: config, object_key })));
        await db.prepare(`DELETE FROM deleted_files ${these}`).bind(config, JSON.stringify(some)).run();
      } catch (error) {
        console.warn("[files] deleted files are still in the storage and are tried again later", { count: some.length, error });
        await db.prepare(`UPDATE deleted_files SET due_at = ? ${these}`).bind(new Date(Date.now() + AGAIN_MS).toISOString(), config, JSON.stringify(some)).run().catch(() => undefined);
      }
    }
  }
};

const LISTED = "SELECT storage_config_id, object_key FROM deleted_files";
/** Right after the transaction. What it put on the list counts as deleted, so nothing here fails the request. */
const deleteNow = async (env: ObjectStorageEnvironment, now: string) => {
  try {
    await deleteListed(env, (await env.storage.db.prepare(`${LISTED} WHERE due_at = ?`).bind(now).all<StoredFile>()).results);
  } catch (error) {
    console.warn("[files] deleted files are still in the storage and are tried again later", error);
  }
};

/** Every few minutes: what a failed storage or a stopped server has left. */
export const deleteFilesLeftOver = async (env: ObjectStorageEnvironment) =>
  deleteListed(env, (await env.storage.db.prepare(`${LISTED} WHERE due_at <= ? ORDER BY due_at LIMIT ${FILES_PER_CALL}`).bind(isoNow()).all<StoredFile>()).results);

type Write<T> = (list: PreparedStatementAdapter[]) => Promise<T>;
/**
 * For an agent. `write` puts the statement that it gets between its guard and the statements that take the
 * files from their notes, all in one transaction. After that the files go from the storage.
 */
export const takeFiles = async <T>(env: ObjectStorageEnvironment, files: Touched, write: Write<T>): Promise<T> => {
  const now = isoNow();
  const written = await write([listFiles(env.storage.db, files, now)]);
  await deleteNow(env, now);
  return written;
};

/**
 * Deletes the files of notes together with what `write` does. A person may delete originals, so for a person
 * the files go first, and if the storage fails, everything stays as it was.
 */
export const deleteFiles = async <T>(env: ObjectStorageEnvironment, actor: Pick<AuditActor, "actorType" | "viaTool">, files: Touched, write: Write<T>): Promise<T> => {
  if (isAgent(actor)) return takeFiles(env, files, write);
  const { results } = await env.storage.db.prepare(`SELECT r.storage_config_id, r.object_key ${files.sql}`).bind(...files.binds).all<StoredFile>();
  if (results.length) await deleteStoredObjects(env, results);
  return write([]);
};

/** Deletes files that were taken from their notes just before, but not one that has come back with its note from the trash since. */
export const deleteReleasedFiles = async (env: ObjectStorageEnvironment, files: { objectKey: string; storageConfigId: string }[]) => {
  const now = isoNow();
  try {
    await listFiles(env.storage.db, {
      sql: `FROM json_each(?) item CROSS JOIN resources r ON r.storage_config_id = item.value ->> 'storageConfigId' AND r.object_key = item.value ->> 'objectKey' WHERE r.is_deleted = 1`,
      binds: [JSON.stringify(files)],
    }, now).run();
  } catch (error) {
    console.warn("[files] released files stay in the storage", error);
    return;
  }
  await deleteNow(env, now);
};
