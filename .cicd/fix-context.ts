import { z } from "zod";

export const FailureIssue = z
  .object({
    number: z.number().int().positive(),
    body: z.string().nullable(),
    state: z.string(),
    user: z.object({ login: z.string() }),
    labels: z.array(z.object({ name: z.string() })),
  })
  .readonly();
export type FailureIssue = z.infer<typeof FailureIssue>;
export type Candidate = Readonly<{
  issue: FailureIssue;
  fingerprint: string;
  occurrence: number;
  marker: string;
}>;
export const Comment = z
  .object({
    id: z.number().int().positive(),
    body: z.string(),
    user: z.object({ login: z.string() }),
  })
  .readonly();
export type Comment = z.infer<typeof Comment>;

export function candidate(
  issue: FailureIssue,
  comments: readonly Comment[],
): Candidate | undefined {
  if (
    issue.state !== "open" ||
    issue.user.login !== "github-actions[bot]" ||
    !issue.labels.some((label) => label.name === "job-failure")
  )
    return undefined;
  const fingerprint = issue.body?.match(
    /<!-- fingerprint: ((?:daily|digest|backup):[a-zA-Z0-9-]{1,80}) -->/,
  )?.[1];
  const count = issue.body?.match(/^Occurrences: ([1-9]\d*)$/m)?.[1];
  if (!fingerprint || !count) return undefined;
  const occurrence = z.coerce.number().int().positive().safeParse(count);
  if (!occurrence.success) return undefined;
  const marker = `<!-- fix-attempt: ${issue.number}-${occurrence.data} -->`;
  if (comments.some((c) => c.user.login === "github-actions[bot]" && c.body.includes(marker)))
    return undefined;
  return { issue, fingerprint, occurrence: occurrence.data, marker };
}

export function existingPR(
  fingerprint: string,
  prs: readonly Readonly<{
    html_url: string;
    body: string | null;
  }>[],
): string | undefined {
  return prs.find((pr) => pr.body?.includes(`<!-- fix-for: ${fingerprint} -->`))?.html_url;
}

// Fixed paths only: issue/model text cannot choose arbitrary files to read or change.
export function contextPaths(fingerprint: string): readonly string[] {
  const [kind, code = ""] = fingerprint.split(":");
  if (kind === "backup") return ["deploy/k3s/wordpress/backup.sh"];
  if (kind === "digest")
    return [
      "automation/digest.ts",
      "automation/wordpress.ts",
      "automation/worker.ts",
      "tests/automation/digest.test.ts",
    ];
  if (code.startsWith("http-"))
    return [
      "automation/http.ts",
      "automation/collect.ts",
      "automation/google-news.ts",
      "automation/trends.ts",
      "tests/automation/redirects.test.ts",
      "tests/automation/google-news.test.ts",
    ];
  if (code.startsWith("storage-") || /lease|content-conflict|job-conflict/.test(code))
    return [
      "src/core/content.ts",
      "src/core/errors.ts",
      "src/core/files.ts",
      "src/core/jobs.ts",
      "src/core/state.ts",
      "src/core/store.ts",
      "tests/core/jobs.test.ts",
    ];
  if (code === "stale-source")
    return [
      "automation/collect.ts",
      "automation/validate.ts",
      "automation/google-news.ts",
      "tests/automation/freshness.test.ts",
    ];
  return [
    "automation/worker.ts",
    "automation/model.ts",
    "automation/validate.ts",
    "automation/candidates.ts",
    "tests/automation/failures.test.ts",
  ];
}

export function buildContext(
  input: Readonly<{
    issue: string;
    log: string;
    files: readonly Readonly<{ path: string; content: string }>[];
  }>,
): string {
  return [
    `ISSUE DATA\n${input.issue.slice(0, 8000)}`,
    `RECENT COMMITS\n${input.log.slice(0, 3000)}`,
    ...input.files.map((file) => `FILE ${file.path}\n${file.content.slice(0, 6500)}`),
  ]
    .join("\n\n")
    .slice(0, 48_000);
}

const Output = z
  .strictObject({
    diff: z.string().min(1).max(64_000),
    explanation: z.string().min(1).max(4000),
  })
  .readonly();
export class FixError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const unfence = (text: string) =>
  text.trim().replace(/^```(?:json|diff)?\s*\n([\s\S]*?)\n```$/, "$1");

export function parseFix(text: string, allowed: readonly string[]): z.infer<typeof Output> {
  const output = Output.parse(JSON.parse(unfence(text)));
  const diff = unfence(output.diff).replace(/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g, "$1");
  const headers = [...diff.matchAll(/^diff --git a\/([\w./-]+) b\/([\w./-]+)$/gm)];
  if (
    !headers.length ||
    diff.match(/^diff --git /gm)?.length !== headers.length ||
    /^(?:GIT binary patch|Binary files|(?:new|deleted) file mode|old mode|new mode|rename |copy )/m.test(
      diff,
    )
  ) {
    throw new FixError("unsupported-diff");
  }
  for (const header of headers) {
    const before = header[1];
    const after = header[2];
    if (
      !before ||
      before !== after ||
      !allowed.includes(before) ||
      before.split("/").includes("..")
    ) {
      throw new FixError("diff-outside-context");
    }
  }
  // Reject path overrides hidden in ---/+++ lines; git apply still owns hunk validation.
  const paths = [...diff.matchAll(/^(?:--- a\/|\+\+\+ b\/)([^\r\n]+)$/gm)].map((m) => m[1]);
  if (paths.length !== headers.length * 2 || paths.some((p) => !p || !allowed.includes(p))) {
    throw new FixError("diff-outside-context");
  }
  return { diff: `${diff.trimEnd()}\n`, explanation: output.explanation };
}
