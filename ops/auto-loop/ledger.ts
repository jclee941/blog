import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { renderKnowledgeEntry } from "./evaluate";
import {
  ExperimentRecordSchema,
  IncidentStateSchema,
  MetricSnapshotSchema,
  type ExperimentRecord,
  type IncidentState,
  type MetricSnapshot,
} from "./schema";

export const DEFAULT_KNOWLEDGE_FILE = join(
  homedir(),
  ".agents",
  "knowledge",
  "projects",
  "blog.md",
);

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env["BLOG_LOOP_STATE_DIR"]) return env["BLOG_LOOP_STATE_DIR"];
  const xdg = env["XDG_STATE_HOME"] || join(homedir(), ".local", "state");
  return join(xdg, "blog-auto-loop");
}

function withFileLock<T>(targetPath: string, fn: () => T): T {
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      closeSync(fd);
      acquired = true;
    } catch {
      try {
        const age = Date.now() - statSync(lockPath).mtimeMs;
        if (age > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`lock timeout: ${lockPath}`);
      }
      Bun.sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
}

function readJsonl<T>(path: string, parse: (raw: unknown) => T): T[] {
  if (!existsSync(path)) return [];
  const items: T[] = [];
  const lines = readFileSync(path, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      items.push(parse(JSON.parse(line)));
    } catch {
      console.error(`auto-loop: skipping corrupt JSONL line ${i + 1} in ${path}`);
    }
  }
  return items;
}

export function appendSnapshot(snapshot: MetricSnapshot, stateDir = resolveStateDir()): void {
  const path = join(stateDir, "snapshots.jsonl");
  const validated = MetricSnapshotSchema.parse(snapshot);
  withFileLock(path, () => {
    const existing = readSnapshots(stateDir);
    const next = [...existing.slice(-299), validated];
    writeAtomic(path, `${next.map((item) => JSON.stringify(item)).join("\n")}\n`);
  });
}

export function readSnapshots(stateDir = resolveStateDir()): MetricSnapshot[] {
  return readJsonl(join(stateDir, "snapshots.jsonl"), (raw) => MetricSnapshotSchema.parse(raw));
}

export function latestSnapshot(
  stateDir = resolveStateDir(),
  mode?: "fast" | "full",
): MetricSnapshot | undefined {
  const all = readSnapshots(stateDir);
  if (!mode) return all.at(-1);
  return all.filter((s) => s.mode === mode).at(-1);
}

export function loadWatchSnapshot(stateDir = resolveStateDir()): MetricSnapshot | undefined {
  const path = join(stateDir, "watch-last-snapshot.json");
  if (!existsSync(path)) return undefined;
  try {
    return MetricSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    console.error(`auto-loop: ignoring corrupt watch snapshot ${path}`);
    return undefined;
  }
}

export function saveWatchSnapshot(snapshot: MetricSnapshot, stateDir = resolveStateDir()): void {
  const path = join(stateDir, "watch-last-snapshot.json");
  const validated = MetricSnapshotSchema.parse(snapshot);
  withFileLock(path, () => {
    writeAtomic(path, `${JSON.stringify(validated, null, 2)}\n`);
  });
}

export function readExperiments(stateDir = resolveStateDir()): ExperimentRecord[] {
  return readJsonl(join(stateDir, "experiments.jsonl"), (raw) => ExperimentRecordSchema.parse(raw));
}

export function getExperiment(
  id: string,
  stateDir = resolveStateDir(),
): ExperimentRecord | undefined {
  return readExperiments(stateDir).find((entry) => entry.id === id);
}

export function upsertExperiment(
  record: ExperimentRecord,
  stateDir = resolveStateDir(),
): ExperimentRecord {
  const validated = ExperimentRecordSchema.parse(record);
  const path = join(stateDir, "experiments.jsonl");
  return withFileLock(path, () => {
    const existing = readExperiments(stateDir);
    const idx = existing.findIndex((entry) => entry.id === validated.id);
    const next =
      idx >= 0
        ? [...existing.slice(0, idx), validated, ...existing.slice(idx + 1)]
        : [...existing, validated];
    writeAtomic(path, `${next.map((item) => JSON.stringify(item)).join("\n")}\n`);
    return validated;
  });
}

export function loadIncidentState(stateDir = resolveStateDir()): IncidentState {
  const path = join(stateDir, "incidents.json");
  if (!existsSync(path)) return { entries: {} };
  try {
    return IncidentStateSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    console.error(`auto-loop: resetting corrupt incident state ${path}`);
    return { entries: {} };
  }
}

export function saveIncidentState(state: IncidentState, stateDir = resolveStateDir()): void {
  const path = join(stateDir, "incidents.json");
  const validated = IncidentStateSchema.parse(state);
  withFileLock(path, () => {
    writeAtomic(path, `${JSON.stringify(validated, null, 2)}\n`);
  });
}

const SECTION_HEADER = "## 자율 실험·자가 학습 이력";

export function appendKnowledgeLesson(
  experiment: ExperimentRecord,
  knowledgeFile = DEFAULT_KNOWLEDGE_FILE,
): { readonly appended: boolean; readonly line: string } {
  const line = renderKnowledgeEntry(experiment);
  const marker = `<!-- exp:${experiment.id} -->`;
  return withFileLock(knowledgeFile, () => {
    const existing = existsSync(knowledgeFile) ? readFileSync(knowledgeFile, "utf8") : "";
    if (existing.includes(marker)) {
      return { appended: false, line };
    }
    const trimmed = existing.trimEnd();
    let next: string;
    if (trimmed.includes(SECTION_HEADER)) {
      next = `${trimmed}\n${line}\n`;
    } else if (trimmed.length === 0) {
      next = `${SECTION_HEADER}\n\n${line}\n`;
    } else {
      next = `${trimmed}\n\n---\n\n${SECTION_HEADER}\n\n${line}\n`;
    }
    writeAtomic(knowledgeFile, next);
    return { appended: true, line };
  });
}
