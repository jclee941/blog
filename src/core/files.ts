import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { HashSchema } from "./schema";
import { StorageError } from "./errors";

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
    work: join(base, "work"),
    releases: join(base, "releases"),
    current: join(base, "current"),
    backups: join(base, "backups"),
  } as const;
}

export function treeHash(root: string) {
  const hash = createHash("sha256");
  function visit(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(directory, entry.name);
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
        throw new StorageError(
          "corrupt-release",
          "Hidden files and symlinks are not public assets",
        );
      }
      hash.update(path.slice(root.length)).update("\0");
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        hash.update(readFileSync(path));
        syncPath(path);
      } else throw new StorageError("corrupt-release", "Unsupported public file");
    }
    syncPath(directory);
  }
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    throw new StorageError("corrupt-release", "Public output directory is missing");
  }
  visit(root);
  return HashSchema.parse(hash.digest("hex"));
}
