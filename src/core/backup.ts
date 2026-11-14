import { Database } from "bun:sqlite";
import { cpSync, mkdirSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { currentRelease } from "./releases";
import { durableWrite, syncPath } from "./files";
import type { State } from "./state";
import type { Lease } from "./schema";

/** A snapshot is complete only after its directory is renamed out of .pending. */
export function backup(state: State, lease: Lease): string {
  return state.write(lease, () => {
    const id = randomUUID();
    const destination = join(state.paths.backups, id);
    const staging = `${destination}.pending`;
    mkdirSync(staging);
    const current = currentRelease(state.paths.root);
    // SQLite deserialize requires rollback format (sqlite.org/c3ref/deserialize.html).
    // serialize() includes the WAL pages, but retains WAL header bytes 18 and 19.
    const bytes = state.db.serialize();
    bytes[18] = 1;
    bytes[19] = 1;
    const snapshot = Database.deserialize(bytes);
    try {
      snapshot.exec("PRAGMA journal_mode = DELETE; DELETE FROM writer;");
      durableWrite(join(staging, "state.sqlite"), snapshot.serialize());
    } finally {
      snapshot.close();
    }
    for (const name of ["sources", "drafts", "approved", "releases"] as const) {
      cpSync(state.paths[name], join(staging, name), { recursive: true, dereference: false });
    }
    if (current) symlinkSync(`releases/${current.id}`, join(staging, "current"));
    durableWrite(
      join(staging, "backup.json"),
      JSON.stringify({
        schemaVersion: 1,
        createdAt: new Date(state.now()).toISOString(),
        releaseId: current?.id ?? null,
      }),
    );
    // fsync all copied files and directories before exposing the complete backup.
    syncBackup(staging);
    renameSync(staging, destination);
    syncPath(state.paths.backups);
    return destination;
  });
}

function syncBackup(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) syncBackup(full);
    else if (entry.isFile()) syncPath(full);
  }
  syncPath(path);
}
