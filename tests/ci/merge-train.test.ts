import { expect, test } from "bun:test";
import { checksOf, plan } from "../../.cicd/merge-train-plan";
import type { QueuedPR } from "../../.cicd/merge-train-plan";

const pr = (number: number, enabledAt: string, rest: Partial<QueuedPR> = {}): QueuedPR => ({
  number,
  enabledAt,
  mergeState: "BEHIND",
  crossRepository: false,
  checks: "success",
  ...rest,
});

test("nothing moves while main's release is in flight", () => {
  expect(plan({ mainSettled: false, queue: [pr(1, "2026-11-19T01:00:00Z")] })).toEqual([
    { kind: "wait", reason: "main-not-released" },
  ]);
});

test("only the earliest enabled pull request is updated, whatever its number", () => {
  const queue = [pr(51, "2026-11-19T02:00:00Z"), pr(56, "2026-11-19T01:00:00Z")];
  expect(plan({ mainSettled: true, queue })).toEqual([{ kind: "update", number: 56 }]);
});

test("unmergeable heads leave the queue and the next one moves in the same run", () => {
  const queue = [
    pr(1, "2026-11-19T01:00:00Z", { mergeState: "DIRTY" }),
    pr(2, "2026-11-19T01:01:00Z", { mergeState: "BLOCKED", checks: "failure" }),
    pr(3, "2026-11-19T01:02:00Z", { crossRepository: true }),
    pr(4, "2026-11-19T01:03:00Z"),
  ];
  expect(plan({ mainSettled: true, queue })).toEqual([
    { kind: "drop", number: 1, reason: "conflict" },
    { kind: "drop", number: 2, reason: "checks-failed" },
    { kind: "drop", number: 3, reason: "fork" },
    { kind: "update", number: 4 },
  ]);
});

test.each([
  ["BLOCKED", "missing", { kind: "dispatch", number: 7 }],
  ["BLOCKED", "pending", { kind: "wait", reason: "pr-7-blocked" }],
  ["CLEAN", "success", { kind: "wait", reason: "pr-7-clean" }],
] as const)("an up-to-date head in %s with %s checks", (mergeState, checks, step) => {
  const queue = [
    pr(7, "2026-11-19T01:00:00Z", { mergeState, checks }),
    pr(8, "2026-11-19T02:00:00Z"),
  ];
  expect(plan({ mainSettled: true, queue })).toEqual([step]);
});

test("an empty queue waits", () => {
  expect(plan({ mainSettled: true, queue: [] })).toEqual([{ kind: "wait", reason: "queue-empty" }]);
});

test.each([
  [[], "missing"],
  [[{ name: "check", conclusion: "success" }], "pending"],
  [
    [
      { name: "check", conclusion: "success" },
      { name: "image", conclusion: null },
    ],
    "pending",
  ],
  [
    [
      { name: "check", conclusion: "success" },
      { name: "image", conclusion: "failure" },
    ],
    "failure",
  ],
  [
    [
      { name: "check", conclusion: "failure" },
      { name: "check", conclusion: "success" },
      { name: "image", conclusion: "success" },
      { name: "unrelated", conclusion: "failure" },
    ],
    "success",
  ],
] as const)("required checks %j are %s", (runs, expected) => {
  expect(checksOf(["check", "image"], runs)).toBe(expected);
});
