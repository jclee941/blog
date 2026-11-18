import { expect, test } from "bun:test";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContext,
  candidate,
  contextPaths,
  existingPR,
  parseFix,
} from "../../.cicd/fix-context";
import type { FailureIssue } from "../../.cicd/fix-context";

const issue: FailureIssue = {
  number: 42,
  state: "open",
  user: { login: "github-actions[bot]" },
  labels: [{ name: "job-failure" }],
  body: "<!-- fingerprint: daily:http-302 -->\nOccurrences: 2",
};
const diff = [
  "diff --git a/automation/http.ts b/automation/http.ts",
  "--- a/automation/http.ts",
  "+++ b/automation/http.ts",
  "@@ -1 +1 @@",
  '-const url = "https://example.com/old";',
  '+const url = "https://example.com/new";',
].join("\n");
const output = JSON.stringify({ diff, explanation: "Keep redirects on the source domain." });

test.each([
  ["github-actions[bot]", "job-failure", "open", true],
  ["someone-else", "job-failure", "open", false],
  ["github-actions[bot]", "other-label", "open", false],
  ["github-actions[bot]", "job-failure", "closed", false],
])("only bot-authored open failure issues qualify: %s %s %s", (author, label, state, expected) => {
  expect(
    Boolean(candidate({ ...issue, user: { login: author }, labels: [{ name: label }], state }, [])),
  ).toBe(expected);
});

test("a recorded attempt blocks the same occurrence but permits a new occurrence", () => {
  const comments = [
    { id: 1, user: { login: "github-actions[bot]" }, body: "<!-- fix-attempt: 42-2 -->" },
  ];
  expect([
    candidate(issue, comments),
    candidate(
      { ...issue, body: issue.body?.replace("Occurrences: 2", "Occurrences: 3") ?? "" },
      comments,
    )?.marker,
  ]).toEqual([undefined, "<!-- fix-attempt: 42-3 -->"]);
});

test("a digest failure qualifies and gets the digest files as context", () => {
  const digest = {
    ...issue,
    body: "<!-- fingerprint: digest:wordpress-http-500 -->\nOccurrences: 1",
  };
  expect(candidate(digest, [])?.fingerprint).toBe("digest:wordpress-http-500");
  expect(contextPaths("digest:wordpress-http-500")).toContain("automation/digest.ts");
});

test("an untrusted marker cannot supply a job identity or occurrence", () => {
  expect(
    candidate({ ...issue, body: "<!-- fingerprint: ../../secret -->\nOccurrences: 2" }, []),
  ).toBeUndefined();
});

test("open PR dedupe matches the exact fingerprint marker", () => {
  expect(
    existingPR("daily:http-302", [
      {
        html_url: "https://github.com/example/repo/pull/1",
        body: "<!-- fix-for: daily:http-3020 -->",
      },
      {
        html_url: "https://github.com/example/repo/pull/2",
        body: "<!-- fix-for: daily:http-302 -->",
      },
    ]),
  ).toBe("https://github.com/example/repo/pull/2");
});

test.each([
  output,
  `\`\`\`json\n${output}\n\`\`\``,
  JSON.stringify({
    diff: `\`\`\`diff\n${diff.replaceAll("https://example.com/new", "[https://example.com/new](https://example.com/new)")}\n\`\`\``,
    explanation: "Keep redirects on the source domain.",
  }),
])("strict JSON and fenced or linkified output resolve to a usable patch", async (content) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "blog-fix-diff-"));
  mkdirSync(join(dir.path, "automation"));
  writeFileSync(join(dir.path, "automation/http.ts"), 'const url = "https://example.com/old";\n');
  const fix = parseFix(content, contextPaths("daily:http-302"));
  const child = Bun.spawn(["git", "apply", "-"], {
    cwd: dir.path,
    env: process.env,
    stdin: Buffer.from(fix.diff),
    stdout: "ignore",
    stderr: "pipe",
  });
  const error = await new Response(child.stderr).text();
  expect(await child.exited, error).toBe(0);
  expect(readFileSync(join(dir.path, "automation/http.ts"), "utf8")).toBe(
    'const url = "https://example.com/new";\n',
  );
});

test.each([
  JSON.stringify({ diff, explanation: "x", extra: "unsupported" }),
  JSON.stringify({ diff: diff.replaceAll("automation/http.ts", "../../secret"), explanation: "x" }),
  JSON.stringify({ diff: `${diff}\nnew file mode 100644`, explanation: "x" }),
  JSON.stringify({
    diff: diff.replace("+++ b/automation/http.ts", "+++ b/.github/workflows/ci.yml"),
    explanation: "x",
  }),
  JSON.stringify({ diff: "not a git diff", explanation: "x" }),
])("unsafe or malformed model output is rejected", (content) => {
  expect(() => parseFix(content, contextPaths("daily:http-302"))).toThrow();
});

test("the context cap retains incident, history and selected source data", () => {
  const context = buildContext({
    issue: "issue-data",
    log: "commit-data",
    files: contextPaths("daily:storage-io").map((path) => ({ path, content: "x".repeat(10_000) })),
  });
  expect(context.length).toBeLessThanOrEqual(48_000);
  expect(context).toContain("issue-data");
  expect(context).toContain("commit-data");
  expect(context).toContain("FILE src/core/store.ts");
  expect(context).not.toContain("x".repeat(6501));
});

test("a saturated context never exceeds the final size cap", () => {
  expect(
    buildContext({
      issue: "i".repeat(20_000),
      log: "l".repeat(10_000),
      files: contextPaths("daily:storage-io").map((path) => ({
        path,
        content: "x".repeat(10_000),
      })),
    }).length,
  ).toBe(48_000);
});
