import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// What a run did, kept after its pod is gone: every model/image timing, every rejected candidate
// or phase and the topic that was written (`pick`). Only the fields below are stored: the keyword
// says which topic it was, article ids stay out.
const EventSchema = z.object({
  status: z.enum(["timing", "warning", "pick"]),
  keyword: z.string().optional(),
  call: z.string().optional(),
  outcome: z.string().optional(),
  ms: z.number().optional(),
  code: z.string().optional(),
  cause: z.string().optional(),
  role: z.enum(["featured", "body", "body-2"]).optional(),
});
const RunSchema = z.object({
  at: z.iso.datetime(),
  command: z.string(),
  status: z.enum(["succeeded", "skipped", "failed"]),
  code: z.string().optional(),
  // The WordPress post id a succeeded run answered with.
  post: z.number().optional(),
  ms: z.number(),
  events: z.array(EventSchema),
});
export type RunEvent = z.infer<typeof EventSchema>;
export type Run = z.infer<typeof RunSchema>;

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const events: RunEvent[] = [];

/** Clears recorded events from an earlier in-process run before a new run starts. */
export function beginRun(): void {
  events.length = 0;
}

/** Prints one JSON line to stderr (the pod log) and remembers it for this process's run record. */
export function record(event: RunEvent & Readonly<Record<string, unknown>>): void {
  const line = JSON.stringify(event);
  if (event.status === "warning") console.warn(line);
  else console.error(line);
  events.push(EventSchema.parse(event));
}

export function runEvents(): readonly RunEvent[] {
  return events;
}

const runsPath = (dir: string) => join(dir, "runs.jsonl");

/** Appends this process's run, with its recorded events, to runs.jsonl on the data volume. */
export function saveRun(dir: string, run: Omit<Run, "events">): void {
  appendFileSync(runsPath(dir), `${JSON.stringify(RunSchema.parse({ ...run, events }))}\n`);
}

/** Stored runs, oldest first; a line cut short by a killed pod is left out. */
export function readRuns(dir: string): readonly Run[] {
  const path = runsPath(dir);
  if (!existsSync(path)) return [];
  const runs: Run[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const run = RunSchema.safeParse(value);
    if (run.success) runs.push(run.data);
  }
  return runs;
}

/** Drops runs older than 30 days; called once a day by the digest run. */
export function pruneRuns(dir: string, now: number): void {
  const path = runsPath(dir);
  if (!existsSync(path)) return;
  const kept = readRuns(dir).filter((run) => Date.parse(run.at) > now - RETENTION_MS);
  writeFileSync(`${path}.tmp`, kept.map((run) => `${JSON.stringify(run)}\n`).join(""));
  renameSync(`${path}.tmp`, path);
}
