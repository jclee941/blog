import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { dataPaths, syncPath } from "./files";
import { LeaseSchema } from "./schema";
import type { Lease } from "./schema";
import { StorageError } from "./errors";

const LeaseRowSchema = z.object({ token: LeaseSchema, expires_at: z.number() });
const DurationSchema = z.number().int().positive().max(3_600_000);
export type StoreOptions = {
  readonly root: string;
  readonly now?: () => number;
};

/** Internal SQLite seam. Mutations execute synchronously under BEGIN IMMEDIATE. */
export class State {
  readonly db: Database;
  readonly paths: ReturnType<typeof dataPaths>;
  readonly now: () => number;

  constructor(options: StoreOptions) {
    this.paths = dataPaths(options.root);
    this.now = options.now ?? Date.now;
    for (const path of [
      this.paths.root,
      this.paths.sources,
      this.paths.drafts,
      this.paths.approved,
      this.paths.work,
      this.paths.releases,
      this.paths.backups,
    ])
      mkdirSync(path, { recursive: true });
    syncPath(this.paths.root);
    this.db = new Database(this.paths.database, { create: true, strict: true });
    this.db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;",
    );
    const version = z
      .object({ user_version: z.number() })
      .parse(this.db.query("PRAGMA user_version").get());
    if (version.user_version > 1) {
      this.db.close();
      throw new StorageError("conflict", "Database schema is newer than this application");
    }
    this.db
      .transaction(() => {
        this.db.exec(readFileSync(new URL("../../db/001-initial.sql", import.meta.url), "utf8"));
      })
      .immediate();
  }

  acquire(owner: string, ttlMs = 900_000): Lease {
    const duration = DurationSchema.parse(ttlMs);
    z.string().min(1).max(200).parse(owner);
    return this.db
      .transaction(() => {
        const row = this.db.query("SELECT token, expires_at FROM writer WHERE singleton = 1").get();
        if (row && LeaseRowSchema.parse(row).expires_at > this.now()) {
          throw new StorageError("busy", "Another worker holds the global writer lease");
        }
        const token = LeaseSchema.parse(randomUUID());
        this.db
          .query(
            "INSERT INTO writer VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET token=excluded.token, owner=excluded.owner, expires_at=excluded.expires_at",
          )
          .run(token, owner, this.now() + duration);
        return token;
      })
      .immediate();
  }

  assertLease(lease: Lease): void {
    const row = this.db.query("SELECT token, expires_at FROM writer WHERE singleton = 1").get();
    const parsed = row ? LeaseRowSchema.parse(row) : null;
    if (!parsed || parsed.token !== lease || parsed.expires_at <= this.now()) {
      throw new StorageError("lease-lost", "Writer lease expired or was replaced");
    }
  }

  write<T>(lease: Lease, operation: () => T): T {
    return this.db
      .transaction(() => {
        this.assertLease(lease);
        return operation();
      })
      .immediate();
  }

  heartbeat(lease: Lease, ttlMs = 900_000): void {
    const duration = DurationSchema.parse(ttlMs);
    this.write(lease, () => {
      this.db
        .query("UPDATE writer SET expires_at = ? WHERE token = ?")
        .run(this.now() + duration, lease);
    });
  }

  release(lease: Lease): void {
    this.db.query("DELETE FROM writer WHERE token = ?").run(lease);
  }
}
