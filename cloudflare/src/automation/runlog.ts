import { z } from "zod";

export const RunEventSchema = z.object({
  status: z.enum(["timing", "warning", "pick"]),
  keyword: z.string().optional(),
  call: z.string().optional(),
  outcome: z.string().optional(),
  ms: z.number().optional(),
  code: z.string().optional(),
  cause: z.string().optional(),
  role: z.enum(["featured", "body", "body-2"]).optional(),
});

export const RunSchema = z.object({
  at: z.iso.datetime(),
  command: z.string(),
  status: z.enum(["succeeded", "skipped", "failed"]),
  code: z.string().optional(),
  post: z.number().optional(),
  ms: z.number(),
  events: z.array(RunEventSchema),
});

export type RunEvent = z.infer<typeof RunEventSchema>;
export type RunRecord = z.infer<typeof RunSchema>;

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_COLLECTOR_EVENTS = 500;

export class RunCollector {
  private readonly items: RunEvent[] = [];

  record(event: RunEvent & Readonly<Record<string, unknown>>): void {
    const line = JSON.stringify(event);
    if (
      event.status === "warning" ||
      (event.status === "timing" && event.outcome !== undefined && event.outcome !== "ok")
    ) {
      console.warn(line);
    } else {
      console.log(line);
    }
    this.items.push(RunEventSchema.parse(event));
    if (this.items.length > MAX_COLLECTOR_EVENTS) {
      this.items.splice(0, this.items.length - MAX_COLLECTOR_EVENTS);
    }
  }

  events(): readonly RunEvent[] {
    return [...this.items];
  }

  clear(): void {
    this.items.length = 0;
  }
}

let activeCollector = new RunCollector();
const signalCollectors = new WeakMap<AbortSignal, RunCollector>();

export function beginRun(collector?: RunCollector): RunCollector {
  activeCollector = collector ?? new RunCollector();
  activeCollector.clear();
  return activeCollector;
}

/** Bind an isolated RunCollector to an AbortSignal so concurrent requests never share run events. */
export function bindRunCollector(
  signal: AbortSignal,
  collector = new RunCollector(),
): RunCollector {
  signalCollectors.set(signal, collector);
  return collector;
}

export function currentCollector(signal?: AbortSignal): RunCollector {
  return (signal ? signalCollectors.get(signal) : undefined) ?? activeCollector;
}

export function record(
  event: RunEvent & Readonly<Record<string, unknown>>,
  target?: RunCollector | AbortSignal,
): void {
  const collector =
    target instanceof RunCollector
      ? target
      : target !== undefined
        ? currentCollector(target)
        : activeCollector;
  collector.record(event);
}

export function runEvents(target?: RunCollector | AbortSignal): readonly RunEvent[] {
  const collector =
    target instanceof RunCollector
      ? target
      : target !== undefined
        ? currentCollector(target)
        : activeCollector;
  return collector.events();
}

export async function saveRunToD1(
  db: D1Database,
  run: Omit<RunRecord, "events"> & { readonly events?: readonly RunEvent[] },
): Promise<void> {
  const parsed = RunSchema.parse({
    ...run,
    events: run.events ?? activeCollector.events(),
  });
  await db
    .prepare(
      "INSERT INTO runs (at, command, status, code, post_id, ms, events_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      parsed.at,
      parsed.command,
      parsed.status,
      parsed.code ?? null,
      parsed.post ?? null,
      parsed.ms,
      JSON.stringify(parsed.events),
    )
    .run();
}

interface RawRunRow {
  readonly at: string;
  readonly command: string;
  readonly status: string;
  readonly code: string | null;
  readonly post_id: number | null;
  readonly ms: number;
  readonly events_json: string;
}

export async function readRunsFromD1(
  db: D1Database,
  sinceIso?: string,
): Promise<readonly RunRecord[]> {
  const result = sinceIso
    ? await db
        .prepare(
          "SELECT at, command, status, code, post_id, ms, events_json FROM runs WHERE at >= ? ORDER BY at ASC, id ASC",
        )
        .bind(sinceIso)
        .all<RawRunRow>()
    : await db
        .prepare(
          "SELECT at, command, status, code, post_id, ms, events_json FROM runs ORDER BY at ASC, id ASC",
        )
        .all<RawRunRow>();

  const runs: RunRecord[] = [];
  for (const row of result.results) {
    let parsedEvents: unknown = [];
    try {
      parsedEvents = JSON.parse(row.events_json);
    } catch {
      parsedEvents = [];
    }
    const parsed = RunSchema.safeParse({
      at: row.at,
      command: row.command,
      status: row.status,
      ...(row.code !== null ? { code: row.code } : {}),
      ...(row.post_id !== null ? { post: row.post_id } : {}),
      ms: row.ms,
      events: parsedEvents,
    });
    if (parsed.success) runs.push(parsed.data);
  }
  return runs;
}

export async function pruneRunsInD1(db: D1Database, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - RETENTION_MS).toISOString();
  const res = await db.prepare("DELETE FROM runs WHERE at < ?").bind(cutoff).run();
  return res.meta.changes ?? 0;
}
