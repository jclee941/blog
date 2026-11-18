import { describe, expect, test } from "bun:test";
import { fingerprint, isBug, readRun, terminalJobs } from "../../.cicd/job-watch-model";
import type { Job, TerminalJob } from "../../.cicd/job-watch-model";
import { plans } from "../../.cicd/job-watch-plan";
import type { Issue } from "../../.cicd/job-watch-plan";

const now = Date.parse("2026-11-17T12:50:00Z");
const failed: TerminalJob = {
  name: "daily-123",
  kind: "daily",
  at: "2026-11-17T12:15:00Z",
  succeeded: false,
  reason: "BackoffLimitExceeded",
};
const failure = readRun(failed, '{"status":"failed","code":"http-302"}');
const issue = (state: "open" | "closed" = "open"): Issue => ({
  number: 42,
  state,
  body: '<!-- fingerprint: daily:http-302 -->\n<!-- occurrence: {"job":"daily-previous","at":"2026-11-17T11:15:00Z"} -->\nOccurrences: 1',
  comments: [],
});

test("failed worker result takes precedence over Kubernetes generic failure", () => {
  expect(fingerprint(failure, failure.codes[0] ?? "")).toBe("daily:http-302");
});

test("replaying a failed job creates no issue and is not a successful run", () => {
  const replay = readRun(
    { ...failed, reason: "PodFailurePolicy" },
    '{"status":"failed","code":"job-already-failed"}',
  );
  expect(replay).toMatchObject({ succeeded: false, codes: [] });
  expect(plans({ jobs: [replay], issues: [], now })).toEqual([]);
});

test.each([
  ["article-too-short", false],
  ["no-new-source-revisions", false],
  ["policy-rejected", false],
  ["http-302", true],
  ["http-timeout-or-cancelled", true],
  ["invalid-external-data", true],
  ["stale-source", true],
])("skipped rejection %s is operational: %s", (code, expected) => {
  expect(isBug(code)).toBe(expected);
});

test("successful skipped runs report only bug codes and retain the rejected list", () => {
  const rejected = [
    { keyword: "short", code: "article-too-short" },
    { keyword: "transport", code: "http-302" },
    { keyword: "again", code: "http-302" },
    { keyword: "stale", code: "stale-source" },
  ];
  const job = readRun(
    { ...failed, succeeded: true },
    JSON.stringify({
      status: "succeeded",
      result: JSON.stringify({ status: "skipped", code: "no-eligible-trend", rejected }),
    }),
  );
  expect([job.succeeded, job.codes, job.rejected]).toEqual([
    true,
    ["http-302", "stale-source"],
    rejected,
  ]);
});

test.each([
  ["backup", "", "DeadlineExceeded"],
  ["daily", "not JSON", "DeadlineExceeded"],
])("terminal %s failure without JSON uses Kubernetes reason", (kind, logs, code) => {
  const job = readRun(
    { ...failed, kind: kind === "backup" ? "backup" : "daily", reason: code },
    logs,
  );
  expect(job.codes).toEqual([code]);
});

test("only terminal Jobs owned by the watched CronJobs are monitored", () => {
  const item = (name: string, type: string) => ({
    metadata: {
      name: `${name}-123`,
      creationTimestamp: failed.at,
      ownerReferences: [{ kind: "CronJob", name }],
    },
    status: { conditions: [{ type, status: "True", lastTransitionTime: failed.at }] },
  });
  expect(
    terminalJobs({
      items: [
        item("daily", "Complete"),
        item("backup", "Failed"),
        item("digest", "Failed"),
        item("migrate-existing", "Failed"),
        item("daily", "FailureTarget"),
      ],
    }).map((j) => [j.kind, j.succeeded]),
  ).toEqual([
    ["daily", true],
    ["backup", false],
    ["digest", false],
  ]);
});

test("the worker's JSON outcome is read past the package runner's trailing exit line", () => {
  const job = readRun(
    failed,
    '{"status":"failed","code":"stale-source"}\nerror: script "job:daily" exited with code 1',
  );
  expect(job.codes).toEqual(["stale-source"]);
});

test("operator-created runs of a CronJob are not monitored", () => {
  const manual = {
    metadata: {
      name: "daily-debug",
      creationTimestamp: failed.at,
      ownerReferences: [{ kind: "CronJob", name: "daily" }],
      annotations: { "cronjob.kubernetes.io/instantiate": "manual" },
    },
    status: { conditions: [{ type: "Failed", status: "True", lastTransitionTime: failed.at }] },
  };
  expect(terminalJobs({ items: [manual] })).toEqual([]);
});

describe("issue lifecycle", () => {
  test("one fingerprint produces one issue even when the same failure is read twice", () => {
    const result = plans({ jobs: [failure, failure], issues: [], now });
    expect(result).toHaveLength(1);
    expect(result[0]?.body).toContain("Occurrences: 1");
    expect(result[0]?.comments).toEqual([]);
  });

  test.each(["open", "closed"] as const)(
    "a new job reuses the %s issue and counts once",
    (state) => {
      const result = plans({ jobs: [failure, failure], issues: [issue(state)], now });
      expect(result.map((p) => [p.issue?.number, p.state, p.comments.length])).toEqual([
        [42, "open", 1],
      ]);
      expect(result[0]?.body).toContain("Occurrences: 2");
      expect(result[0]?.comments[0]).toContain('"job":"daily-123"');
    },
  );

  test("an already recorded job produces no repeated comment or update", () => {
    const [change] = plans({ jobs: [failure], issues: [issue()], now });
    if (!change) throw new Error("expected update");
    const recorded = { ...issue(), body: change.body, comments: change.comments };
    expect(plans({ jobs: [failure], issues: [recorded], now })).toEqual([]);
  });

  test("a comment committed before a failed body update repairs the count without duplicating it", () => {
    const [change] = plans({ jobs: [failure], issues: [issue()], now });
    if (!change) throw new Error("expected update");
    const result = plans({
      jobs: [failure],
      issues: [{ ...issue(), comments: change.comments }],
      now,
    });
    expect(result[0]?.comments).toEqual([]);
    expect(result[0]?.body).toContain("Occurrences: 2");
  });

  test("multiple recent jobs are recorded on creation for idempotent replay", () => {
    const [change] = plans({ jobs: [failure, { ...failure, name: "daily-124" }], issues: [], now });
    if (!change) throw new Error("expected creation");
    expect(change.comments).toHaveLength(1);
    expect(
      plans({
        jobs: [failure, { ...failure, name: "daily-124" }],
        issues: [{ number: 5, state: "open", body: change.body, comments: change.comments }],
        now,
      }),
    ).toEqual([]);
  });
});

const healthy = (count: number): readonly Job[] =>
  Array.from({ length: count }, (_, i) => ({
    ...failure,
    name: `daily-good-${i}`,
    at: new Date(now + (i + 1) * 3_600_000).toISOString(),
    succeeded: true,
    codes: [],
  }));

test.each([5, 6])("daily recovery requires six later successful runs: %i", (count) => {
  const result = plans({ jobs: healthy(count), issues: [issue()], now: now + 7 * 3_600_000 });
  expect(result.map((p) => p.state)).toEqual(count === 6 ? ["closed"] : []);
});

test.each([
  ["digest", 1, ["closed"]],
  ["daily", 6, []],
] as const)(
  "a digest issue recovers after one later %s success: %i runs",
  (kind, count, states) => {
    const digestFailure = readRun(
      { ...failed, name: "digest-1", kind: "digest" },
      '{"status":"failed","code":"wordpress-http-500"}',
    );
    expect(fingerprint(digestFailure, digestFailure.codes[0] ?? "")).toBe(
      "digest:wordpress-http-500",
    );
    const [created] = plans({ jobs: [digestFailure], issues: [], now });
    if (!created) throw new Error("expected creation");
    const later = healthy(count).map((j) => ({ ...j, kind }));
    const result = plans({
      jobs: later,
      issues: [{ number: 7, state: "open", body: created.body, comments: [] }],
      now: now + 7 * 3_600_000,
    });
    expect(result.map((p) => p.state)).toEqual([...states]);
  },
);

test("a recurring skipped bug resets recovery even though Kubernetes marks the job successful", () => {
  const [last] = healthy(1);
  if (!last) throw new Error("missing fixture");
  const snapshot = issue();
  const result = plans({
    jobs: [
      ...healthy(6),
      {
        ...last,
        name: "daily-recurrence",
        codes: ["http-302"],
        at: new Date(now + 6.5 * 3_600_000).toISOString(),
      },
    ],
    issues: [snapshot],
    now: now + 7 * 3_600_000,
  });
  expect(result[0]?.state).toBe("open");
  expect(result[0]?.body).toContain("Occurrences: 2");
});

test.each([23, 24])("backup recovery waits 24 hours without recurrence: %i", (hours) => {
  const snapshot = {
    ...issue(),
    body: issue().body?.replace("daily:http-302", "backup:job-failed") ?? "",
  };
  const at = Date.parse("2026-11-17T11:15:00Z");
  const result = plans({ jobs: [], issues: [snapshot], now: at + hours * 3_600_000 });
  expect(result.map((p) => p.state)).toEqual(hours === 24 ? ["closed"] : []);
});

test("old failures are not newly reported or reopened", () => {
  expect(plans({ jobs: [failure], issues: [issue("closed")], now: now + 4 * 3_600_000 })).toEqual(
    [],
  );
});

test("a retained backup recurrence outside the reporting window still prevents premature recovery", () => {
  const snapshot = {
    ...issue(),
    body: '<!-- fingerprint: backup:job-failed -->\n<!-- occurrence: {"job":"backup-first","at":"2026-11-16T10:15:00Z"} -->\nOccurrences: 1',
  };
  const recurrence: Job = {
    ...failure,
    name: "backup-next",
    kind: "backup",
    codes: ["job-failed"],
    at: "2026-11-17T08:15:00Z",
  };
  expect(plans({ jobs: [recurrence], issues: [snapshot], now })).toEqual([]);
});
