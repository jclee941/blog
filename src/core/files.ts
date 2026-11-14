import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { HashSchema } from "./schema";

export function digest(value: string | Uint8Array) {
  return HashSchema.parse(createHash("sha256").update(value).digest("hex"));
}

export function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function durableWrite(path: string, value: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, value, { flag: "wx", mode: 0o600 });
  syncPath(temporary);
  renameSync(temporary, path);
  syncPath(dirname(path));
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function dataPaths(root: string) {
  const base = resolve(root);
  return {
    root: base,
    database: join(base, "state.sqlite"),
    sources: join(base, "sources"),
    drafts: join(base, "drafts"),
    approved: join(base, "approved"),
  } as const;
}
