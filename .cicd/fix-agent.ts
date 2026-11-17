import {
  FixError,
  buildContext,
  candidate,
  contextPaths,
  existingPR,
  parseFix,
} from "./fix-context";
import type { Candidate, Comment, FailureIssue } from "./fix-context";

export type AgentIO = Readonly<{
  openIssues: () => Promise<readonly FailureIssue[]>;
  comments: (issue: number) => Promise<readonly Comment[]>;
  comment: (issue: number, body: string) => Promise<number>;
  updateComment: (id: number, body: string) => Promise<void>;
  openPRs: () => Promise<readonly Readonly<{ html_url: string; body: string | null }>[]>;
  gitLog: () => Promise<string>;
  read: (path: string) => Promise<string>;
  model: (context: string) => Promise<string>;
  branch: (name: string) => Promise<void>;
  apply: (diff: string) => Promise<void>;
  check: () => Promise<void>;
  commit: (message: string) => Promise<void>;
  push: (branch: string) => Promise<void>;
  draftPR: (input: Readonly<{ branch: string; title: string; body: string }>) => Promise<string>;
  removeBranch: (branch: string) => Promise<void>;
}>;

export async function run(io: AgentIO): Promise<void> {
  const issues = await io.openIssues();
  for (const issue of issues.toSorted((a, b) => a.number - b.number)) {
    if (!candidate(issue, [])) continue;
    const target = candidate(issue, await io.comments(issue.number));
    if (!target) continue;
    await attempt(target, io);
    return; // At most one eligible occurrence per workflow run.
  }
}

export async function attempt(target: Candidate, io: AgentIO): Promise<void> {
  // Durable before any agent work: a failed or interrupted run cannot retry this occurrence.
  const comment = await io.comment(target.issue.number, `${target.marker}\nFix attempt started.`);
  let stage = "dedupe";
  let pushed = false;
  const branch = `fix/auto-${target.fingerprint.replace(/[^a-zA-Z0-9-]/g, "-").toLowerCase()}-${target.issue.number}`;
  try {
    const pr = existingPR(target.fingerprint, await io.openPRs());
    if (pr) {
      await io.updateComment(comment, `${target.marker}\nAn open fix PR already exists: ${pr}`);
      return;
    }
    stage = "context";
    const paths = contextPaths(target.fingerprint);
    const files = await Promise.all(
      paths.map(async (path) => ({ path, content: await io.read(path) })),
    );
    const context = buildContext({ issue: target.issue.body ?? "", log: await io.gitLog(), files });
    stage = "model";
    const fix = parseFix(await io.model(context), paths);
    stage = "apply";
    await io.branch(branch);
    await io.apply(fix.diff);
    stage = "check";
    await io.check();
    stage = "commit";
    await io.commit(`fix: ${target.fingerprint} (issue #${target.issue.number})`);
    stage = "push";
    await io.push(branch);
    pushed = true;
    stage = "pull-request";
    const url = await io.draftPR({
      branch,
      title: `Fix ${target.fingerprint}`,
      body: `${fix.explanation}\n\nFixes #${target.issue.number}\n\n<!-- fix-for: ${target.fingerprint} -->`,
    });
    stage = "report";
    await io.updateComment(
      comment,
      `${target.marker}\nDraft fix PR: ${url}\nChecks passed. Human review required.`,
    );
  } catch (error) {
    // Request/command bodies can contain credentials; report only our stable codes or error class.
    const reason =
      error instanceof FixError
        ? error.reason
        : error instanceof SyntaxError
          ? "invalid-json"
          : "operation-failed";
    let cleanup = "";
    if (pushed && stage === "pull-request") {
      try {
        await io.removeBranch(branch);
      } catch (cleanupError) {
        if (!(cleanupError instanceof Error)) throw cleanupError;
        cleanup = " Remote branch cleanup failed; operator cleanup is required.";
      }
    }
    await io.updateComment(
      comment,
      `${target.marker}\nFix attempt failed at ${stage}: ${reason}.${cleanup}`,
    );
  }
}
