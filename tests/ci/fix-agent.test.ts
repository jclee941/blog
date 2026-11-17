import { expect, test } from "bun:test";
import { attempt, run } from "../../.cicd/fix-agent";
import type { AgentIO } from "../../.cicd/fix-agent";
import { FixError } from "../../.cicd/fix-context";
import type { Candidate } from "../../.cicd/fix-context";

const target: Candidate = {
  fingerprint: "daily:http-302",
  occurrence: 1,
  marker: "<!-- fix-attempt: 42-1 -->",
  issue: {
    number: 42,
    state: "open",
    user: { login: "github-actions[bot]" },
    labels: [{ name: "job-failure" }],
    body: "<!-- fingerprint: daily:http-302 -->\nOccurrences: 1",
  },
};
const patch = JSON.stringify({
  explanation: "Fix the source redirect policy.",
  diff: "diff --git a/automation/http.ts b/automation/http.ts\n--- a/automation/http.ts\n+++ b/automation/http.ts\n@@ -1 +1 @@\n-before\n+after\n",
});

function fixture(fail = "", prs: readonly { html_url: string; body: string | null }[] = []) {
  const comments = new Map<number, string>();
  const remote = new Set<string>();
  const drafts: { branch: string; title: string; body: string }[] = [];
  const reach = (stage: string) => {
    if (fail === stage) throw new FixError(`${stage}-failed`);
  };
  const io: AgentIO = {
    openIssues: async () => [target.issue],
    comments: async () => [],
    comment: async (_issue, body) => {
      comments.set(1, body);
      return 1;
    },
    updateComment: async (id, body) => {
      comments.set(id, body);
    },
    openPRs: async () => {
      reach("dedupe");
      return prs;
    },
    gitLog: async () => "abc123 last change",
    read: async () => {
      reach("context");
      return "source";
    },
    model: async () => {
      reach("model");
      return fail === "parse" ? '{"diff":' : patch;
    },
    branch: async () => {
      reach("apply");
    },
    apply: async () => {
      reach("apply");
    },
    check: async () => {
      reach("check");
    },
    commit: async () => {
      reach("commit");
    },
    push: async (branch) => {
      reach("push");
      remote.add(branch);
    },
    draftPR: async (input) => {
      reach("pull-request");
      drafts.push(input);
      return "https://github.com/example/repo/pull/7";
    },
    removeBranch: async (branch) => {
      remote.delete(branch);
    },
  };
  return { io, comments, remote, drafts };
}

test("each scan handles at most one unattempted issue after ignoring untrusted and attempted ones", async () => {
  const f = fixture();
  await run({
    ...f.io,
    openIssues: async () => [
      { ...target.issue, number: 1, user: { login: "human" } },
      { ...target.issue, number: 2 },
      target.issue,
      { ...target.issue, number: 99 },
    ],
    comments: async (number) =>
      number === 2
        ? [
            {
              id: 2,
              user: { login: "github-actions[bot]" },
              body: "<!-- fix-attempt: 2-1 -->",
            },
          ]
        : [],
  });
  expect(f.drafts.map((pr) => pr.body)).toEqual([
    "Fix the source redirect policy.\n\nFixes #42\n\n<!-- fix-for: daily:http-302 -->",
  ]);
});

test("a verified fix produces a draft request tied to its issue and fingerprint", async () => {
  const f = fixture();
  await attempt(target, f.io);
  expect([...f.remote]).toEqual(["fix/auto-daily-http-302-42"]);
  expect(f.drafts).toEqual([
    {
      branch: "fix/auto-daily-http-302-42",
      title: "Fix daily:http-302",
      body: "Fix the source redirect policy.\n\nFixes #42\n\n<!-- fix-for: daily:http-302 -->",
    },
  ]);
  expect(f.comments.get(1)).toContain("Draft fix PR: https://github.com/example/repo/pull/7");
  expect(f.comments.get(1)).toContain(target.marker);
});

test("an existing fingerprint PR is reported without publishing another branch", async () => {
  const f = fixture("model", [
    {
      html_url: "https://github.com/example/repo/pull/6",
      body: "<!-- fix-for: daily:http-302 -->",
    },
  ]);
  await attempt(target, f.io);
  expect([...f.remote]).toEqual([]);
  expect(f.drafts).toEqual([]);
  expect(f.comments.get(1)).toContain("already exists: https://github.com/example/repo/pull/6");
});

test.each(["dedupe", "context", "model", "apply", "check", "commit", "push", "pull-request"])(
  "failure at %s comments the stage and leaves no published branch or PR",
  async (stage) => {
    const f = fixture(stage);
    await attempt(target, f.io);
    expect(f.comments.get(1)).toBe(
      `${target.marker}\nFix attempt failed at ${stage}: ${stage}-failed.`,
    );
    expect([...f.remote]).toEqual([]);
    expect(f.drafts).toEqual([]);
  },
);

test("invalid model JSON reports the model stage without applying or publishing", async () => {
  const f = fixture("parse");
  await attempt(target, f.io);
  expect(f.comments.get(1)).toContain("failed at model: invalid-json");
  expect([...f.remote]).toEqual([]);
});

test("unexpected exceptions never echo credential-bearing error messages", async () => {
  const f = fixture();
  await attempt(target, {
    ...f.io,
    model: async () => {
      throw new Error("secret-token-value");
    },
  });
  expect(f.comments.get(1)).toBe(
    `${target.marker}\nFix attempt failed at model: operation-failed.`,
  );
  expect([...f.remote]).toEqual([]);
});

test("branch cleanup failure still reports the failed draft stage to the issue", async () => {
  const f = fixture("pull-request");
  await attempt(target, {
    ...f.io,
    removeBranch: async () => {
      throw new FixError("api-unavailable");
    },
  });
  expect(f.comments.get(1)).toContain("Fix attempt failed at pull-request");
  expect(f.comments.get(1)).toContain("operator cleanup is required");
});
