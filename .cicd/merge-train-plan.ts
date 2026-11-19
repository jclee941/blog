// Pure decisions for the merge train: which queued pull request moves next, and which leave.
// The queue is every open pull request with auto-merge enabled, oldest enablement first.

export type Checks = "success" | "pending" | "failure" | "missing";
export type QueuedPR = {
  readonly number: number;
  readonly enabledAt: string;
  readonly mergeState: string;
  readonly crossRepository: boolean;
  readonly checks: Checks;
};
export type DropReason = "conflict" | "checks-failed" | "fork";
export type Step =
  | { readonly kind: "drop"; readonly number: number; readonly reason: DropReason }
  | { readonly kind: "update"; readonly number: number }
  | { readonly kind: "dispatch"; readonly number: number }
  | { readonly kind: "wait"; readonly reason: string };

/** The state of the required checks named by the ruleset, from one commit's check runs. */
export function checksOf(
  required: readonly string[],
  runs: readonly { readonly name: string; readonly conclusion: string | null }[],
): Checks {
  const found = required.map((name) => runs.filter((r) => r.name === name));
  if (found.every((r) => r.length === 0)) return "missing";
  // A check reported more than once (a rerun) counts by its best result.
  const states = found.map((r) =>
    r.some((x) => x.conclusion === "success")
      ? "success"
      : r.some((x) => x.conclusion === null)
        ? "pending"
        : r.length
          ? "failure"
          : "pending",
  );
  if (states.includes("failure")) return "failure";
  return states.every((s) => s === "success") ? "success" : "pending";
}

/**
 * Pull requests the head of the queue cannot merge leave it; the first one that can is moved
 * forward by at most one step. Nothing moves while main still has a release in flight.
 */
export function plan(input: {
  readonly mainSettled: boolean;
  readonly queue: readonly QueuedPR[];
}): Step[] {
  if (!input.mainSettled) return [{ kind: "wait", reason: "main-not-released" }];
  const steps: Step[] = [];
  for (const pr of input.queue.toSorted((a, b) => a.enabledAt.localeCompare(b.enabledAt))) {
    if (pr.mergeState === "DIRTY") {
      steps.push({ kind: "drop", number: pr.number, reason: "conflict" });
      continue;
    }
    if (pr.checks === "failure") {
      steps.push({ kind: "drop", number: pr.number, reason: "checks-failed" });
      continue;
    }
    if (pr.mergeState === "BEHIND") {
      // The workflow token cannot push to a fork's branch.
      if (pr.crossRepository) {
        steps.push({ kind: "drop", number: pr.number, reason: "fork" });
        continue;
      }
      steps.push({ kind: "update", number: pr.number });
      return steps;
    }
    if (pr.checks === "missing") {
      steps.push({ kind: "dispatch", number: pr.number });
      return steps;
    }
    // Checks running or green: auto-merge itself finishes this one.
    steps.push({ kind: "wait", reason: `pr-${pr.number}-${pr.mergeState.toLowerCase()}` });
    return steps;
  }
  steps.push({ kind: "wait", reason: "queue-empty" });
  return steps;
}
