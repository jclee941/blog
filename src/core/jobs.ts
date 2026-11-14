import { z } from "zod";
import { LeaseSchema } from "./schema";
import type { Lease } from "./schema";
import { StorageError } from "./errors";
import type { State } from "./state";

export const JobKindSchema = z.enum(["daily", "publish", "reports", "backup", "recover"]);
export const JobSchema = z
  .object({
    key: z.string(),
    kind: JobKindSchema,
    status: z.enum(["running", "succeeded", "retryable", "failed"]),
    attempt: z.number().int(),
    lease: LeaseSchema,
    started_at: z.number(),
    finished_at: z.number().nullable(),
    error: z.string().nullable(),
    result: z.string().nullable(),
  })
  .readonly();
export type Job = z.infer<typeof JobSchema>;
const JobInputSchema = z
  .strictObject({
    key: z.string().min(1).max(240),
    kind: JobKindSchema,
  })
  .readonly();
const OutcomeSchema = z
  .discriminatedUnion("status", [
    z.strictObject({ status: z.literal("succeeded"), result: z.string().max(10_000) }),
    z.strictObject({ status: z.literal("retryable"), error: z.string().min(1).max(2000) }),
    z.strictObject({ status: z.literal("failed"), error: z.string().min(1).max(2000) }),
  ])
  .readonly();
export type JobOutcome = z.infer<typeof OutcomeSchema>;

export class JobStore {
  constructor(private readonly state: State) {}

  get(key: string): Job | null {
    const row = this.state.db.query("SELECT * FROM jobs WHERE key = ?").get(key);
    return row ? JobSchema.parse(row) : null;
  }

  claim(lease: Lease, input: z.infer<typeof JobInputSchema>): Job {
    const job = JobInputSchema.parse(input);
    return this.state.write(lease, () => {
      const previous = this.get(job.key);
      if (previous && previous.kind !== job.kind)
        throw new StorageError("conflict", "Job key belongs to another kind");
      if (previous) {
        switch (previous.status) {
          case "succeeded":
            return previous;
          case "running":
            throw new StorageError("busy", "Job is already running");
          case "failed":
            throw new StorageError(
              "invalid-transition",
              "Permanent failure requires a new operator job key",
            );
          case "retryable":
            break;
          default:
            return assertNever(previous.status);
        }
      }
      this.state.db
        .query(
          "INSERT INTO jobs VALUES (?, ?, 'running', 1, ?, ?, NULL, NULL, NULL) ON CONFLICT(key) DO UPDATE SET status='running', attempt=jobs.attempt+1, lease=excluded.lease, started_at=excluded.started_at, finished_at=NULL, error=NULL, result=NULL",
        )
        .run(job.key, job.kind, lease, this.state.now());
      return JobSchema.parse(this.state.db.query("SELECT * FROM jobs WHERE key = ?").get(job.key));
    });
  }

  finish(lease: Lease, key: string, input: JobOutcome): Job {
    const outcome = OutcomeSchema.parse(input);
    return this.state.write(lease, () => {
      const job = this.get(key);
      if (!job || job.lease !== lease) {
        throw new StorageError("invalid-transition", "Only the owning running job can finish");
      }
      switch (job.status) {
        case "running":
          break;
        case "succeeded":
        case "retryable":
        case "failed":
          throw new StorageError("invalid-transition", "Only the owning running job can finish");
        default:
          return assertNever(job.status);
      }
      let result: string | null = null;
      let error: string | null = null;
      switch (outcome.status) {
        case "succeeded":
          result = outcome.result;
          break;
        case "retryable":
        case "failed":
          error = outcome.error;
          break;
        default:
          return assertNever(outcome);
      }
      this.state.db
        .query("UPDATE jobs SET status=?, finished_at=?, error=?, result=? WHERE key=?")
        .run(outcome.status, this.state.now(), error, result, key);
      return JobSchema.parse(this.state.db.query("SELECT * FROM jobs WHERE key = ?").get(key));
    });
  }

  recover(lease: Lease): void {
    this.state.write(lease, () => {
      this.state.db
        .query(
          "UPDATE jobs SET status='retryable', finished_at=?, error='Interrupted worker; resume using the same idempotency key' WHERE status='running' AND lease != ?",
        )
        .run(this.state.now(), lease);
    });
  }
}

function assertNever(value: never): never {
  throw new StorageError("invalid-transition", `Unknown job variant: ${String(value)}`);
}
