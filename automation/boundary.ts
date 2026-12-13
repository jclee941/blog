import { z } from "zod";
import { WorkerError } from "./http";

const NONE: ReadonlySet<string> = new Set();

/**
 * A failure as the WorkerError a run records: a WorkerError as it is, a Zod or JSON failure (data
 * that did not parse) under `invalid`, the code that names its producer; null for anything else.
 */
export function workerFailure(
  error: unknown,
  invalid = "invalid-external-data",
): WorkerError | null {
  if (error instanceof WorkerError) return error;
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return new WorkerError(invalid, false, `${error.name}: ${error.message}`);
  return null;
}

/**
 * The one rule for what stays inside a failure boundary (a candidate, a screening phase, a feed, a
 * data block): a failure workerFailure names, unless its code is one of `shared`, configuration
 * the boundary cannot route around. Cancellation, the writer lease's storage and bugs end the run.
 * A module whose own I/O fails another way (bun:sqlite on an auxiliary file) converts that to a
 * WorkerError where it reads, so this rule never grows a case per dependency.
 */
export function localFailure(
  error: unknown,
  signal: AbortSignal,
  shared: ReadonlySet<string> = NONE,
): WorkerError {
  signal.throwIfAborted();
  const failure = workerFailure(error);
  if (!failure || shared.has(failure.code)) throw error;
  return failure;
}
