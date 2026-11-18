import { z } from "zod";

const Code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/);
export const JobName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/);
export const Kind = z.enum(["daily", "digest", "backup"]);
const Rejection = z.object({ keyword: z.string().max(200), code: Code }).readonly();
const Outcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("failed"), code: Code }),
  z.object({ status: z.literal("succeeded"), result: z.string() }),
]);
const Skipped = z.object({
  status: z.literal("skipped"),
  code: z.literal("no-eligible-trend"),
  rejected: z.array(Rejection),
});
export const Jobs = z.object({
  items: z.array(
    z.object({
      metadata: z.object({
        name: JobName,
        creationTimestamp: z.iso.datetime(),
        ownerReferences: z.array(z.object({ kind: z.string(), name: z.string() })).default([]),
        annotations: z.record(z.string(), z.string()).default({}),
      }),
      status: z.object({
        completionTime: z.iso.datetime().optional(),
        conditions: z
          .array(
            z.object({
              type: z.string(),
              status: z.string(),
              reason: Code.optional(),
              lastTransitionTime: z.iso.datetime(),
            }),
          )
          .default([]),
      }),
    }),
  ),
});
export type Job = Readonly<{
  name: string;
  kind: z.infer<typeof Kind>;
  at: string;
  succeeded: boolean;
  codes: readonly string[];
  rejected: readonly z.infer<typeof Rejection>[];
}>;
export type TerminalJob = Readonly<{
  name: string;
  kind: z.infer<typeof Kind>;
  at: string;
  succeeded: boolean;
  reason: string;
}>;
const hour = 3_600_000;
export const recentWindow = 3 * hour;

export function terminalJobs(input: unknown): readonly TerminalJob[] {
  return Jobs.parse(input).items.flatMap((job) => {
    const owner = job.metadata.ownerReferences.find((ref) => ref.kind === "CronJob");
    const kind = Kind.safeParse(owner?.name);
    const condition = job.status.conditions.find(
      (c) => c.status === "True" && (c.type === "Complete" || c.type === "Failed"),
    );
    // Operator runs (kubectl create job --from=cronjob/...) keep the CronJob owner but are marked
    // manual; their failures are experiments, not the schedule failing.
    const manual = job.metadata.annotations["cronjob.kubernetes.io/instantiate"] === "manual";
    if (!kind.success || !condition || manual) return [];
    return [
      {
        name: job.metadata.name,
        kind: kind.data,
        at: job.status.completionTime ?? condition.lastTransitionTime,
        succeeded: condition.type === "Complete",
        reason: condition.reason ?? "job-failed",
      },
    ];
  });
}

// Skips are editorial by default; transport, malformed input and stale sources are operational.
export function isBug(code: string): boolean {
  return code.startsWith("http-") || code === "invalid-external-data" || code === "stale-source";
}

export function readRun(job: TerminalJob, logs: string): Job {
  if (job.kind === "backup") {
    return { ...job, codes: job.succeeded ? [] : [job.reason], rejected: [] };
  }
  // The worker's JSON line is followed by the package runner's own "exited with code" line on
  // failure, so the outcome is the last line that is a JSON object.
  const line =
    logs
      .trim()
      .split("\n")
      .findLast((l) => l.trimStart().startsWith("{")) ?? "";
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      ...job,
      succeeded: false,
      codes: [job.succeeded ? "missing-result" : job.reason],
      rejected: [],
    };
  }
  const outcome = Outcome.safeParse(raw);
  if (!outcome.success) {
    return { ...job, succeeded: false, codes: ["invalid-external-data"], rejected: [] };
  }
  switch (outcome.data.status) {
    case "failed":
      return {
        ...job,
        succeeded: false,
        codes: outcome.data.code === "job-already-failed" ? [] : [outcome.data.code],
        rejected: [],
      };
    case "succeeded": {
      let result: unknown;
      try {
        result = JSON.parse(outcome.data.result);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { ...job, codes: job.succeeded ? [] : [job.reason], rejected: [] };
      }
      const skipped = Skipped.safeParse(result);
      const rejected = skipped.success ? skipped.data.rejected : [];
      return {
        ...job,
        codes: [
          ...new Set([
            ...rejected.filter((r) => isBug(r.code)).map((r) => r.code),
            ...(job.succeeded ? [] : [job.reason]),
          ]),
        ],
        rejected,
      };
    }
    default: {
      const unreachable: never = outcome.data;
      return unreachable;
    }
  }
}

export function fingerprint(job: Job, code: string): string {
  return `${job.kind}:${code}`;
}
