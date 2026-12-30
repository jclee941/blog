import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  canonicalizePath,
  DEFAULT_BASE_REF,
  DEFAULT_HARNESS_MIN_AGE_HOURS,
  DEFAULT_MIN_AGE_HOURS,
  DEFAULT_PROTECTED_BRANCHES,
  isHarnessWorktree,
  parseCliArgs,
  parseWorktreePorcelain,
  runWorktreeGc,
  SCHEMA_VERSION,
  worktreeAgeHours,
  WorktreeGcError,
} from "../scripts/worktree-gc";
import type { CommandResult, CommandRunner, GcConfig } from "../scripts/worktree-gc";

function baseConfig(overrides: Partial<GcConfig> = {}): GcConfig {
  return {
    repo: "/repo",
    baseRef: DEFAULT_BASE_REF,
    apply: false,
    checkGh: true,
    ghRepo: null,
    minAgeHours: 0,
    includeEmptyDiff: false,
    includeHarnessDirs: false,
    reclaimSettledHarness: false,
    harnessMinAgeHours: DEFAULT_HARNESS_MIN_AGE_HOURS,
    includeDetached: true,
    mergedPrOnly: false,
    protectedBranches: DEFAULT_PROTECTED_BRANCHES,
    fetch: false,
    ...overrides,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeWorktreeDir(root: string, rel: string, ageHours = 48): string {
  const dir = path.join(root, rel);
  mkdirSync(dir, { recursive: true });
  const pastSec = Math.floor((Date.now() - ageHours * 3_600_000) / 1000);
  utimesSync(dir, pastSec, pastSec);
  return dir;
}

describe("worktree-gc.ts helpers & CLI validation", () => {
  test("isHarnessWorktree detects all agent harness worktree layouts", () => {
    expect(isHarnessWorktree("/home/jclee/.t3/worktrees/blog/t3-abc")).toBe(true);
    expect(isHarnessWorktree("/home/jclee/.t3-users/user1/worktrees/blog/t3-abc")).toBe(true);
    expect(isHarnessWorktree("/home/jclee/antigravity-acp/worktrees/blog/wt-1")).toBe(true);
    expect(isHarnessWorktree("/home/jclee/.gemini/antigravity/worktrees/blog/wt-1")).toBe(true);
    expect(isHarnessWorktree("/home/jclee/dev/blog")).toBe(false);
    expect(isHarnessWorktree("/var/tmp/agent-wt.1")).toBe(false);
  });

  test("parseWorktreePorcelain parses main, branch, detached, locked, and prunable entries", () => {
    const output = [
      "worktree /repo",
      "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "branch refs/heads/main",
      "",
      "worktree /tmp/wt-feature",
      "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "branch refs/heads/feat/test",
      "",
      "worktree /tmp/wt-locked",
      "HEAD cccccccccccccccccccccccccccccccccccccccc",
      "detached",
      "locked in-use",
      "",
    ].join("\n");

    const parsed = parseWorktreePorcelain(output, "/repo");
    expect(parsed.length).toBe(3);
    expect(parsed[0]?.isMain).toBe(true);
    expect(parsed[0]?.branch).toBe("main");
    expect(parsed[1]?.isMain).toBe(false);
    expect(parsed[1]?.branch).toBe("feat/test");
    expect(parsed[2]?.isDetached).toBe(true);
    expect(parsed[2]?.isLocked).toBe(true);
    expect(parsed[2]?.lockedReason).toBe("in-use");
  });

  test("parseCliArgs and runWorktreeGc reject invalid flag combinations", () => {
    expect(() => parseCliArgs(["--dry-run", "--apply"])).toThrow(WorktreeGcError);
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(WorktreeGcError);
    expect(() => parseCliArgs(["--min-age-hours="])).toThrow(WorktreeGcError);
    expect(() => parseCliArgs(["--harness-min-age-hours="])).toThrow(WorktreeGcError);

    expect(() => runWorktreeGc(baseConfig({ mergedPrOnly: true, checkGh: false }))).toThrow(
      WorktreeGcError,
    );
    expect(() => runWorktreeGc(baseConfig({ mergedPrOnly: true, includeEmptyDiff: true }))).toThrow(
      WorktreeGcError,
    );
    expect(() =>
      runWorktreeGc(baseConfig({ mergedPrOnly: true, reclaimSettledHarness: true })),
    ).toThrow(WorktreeGcError);
    expect(() => runWorktreeGc(baseConfig({ minAgeHours: -1 }))).toThrow(WorktreeGcError);
    expect(() => runWorktreeGc(baseConfig({ harnessMinAgeHours: Number.NaN }))).toThrow(
      WorktreeGcError,
    );
  });
});

describe("worktree-gc.ts safety invariants & merge matching", () => {
  test("matches Update-branch squash merges via commits[].oid and blocks 0-commit reused branches under --merged-pr-only", () => {
    const tmp = makeTempDir("wtgc-squash-");
    try {
      const mainDir = makeFakeWorktreeDir(tmp, "repo");
      const wtSquash = makeFakeWorktreeDir(tmp, ".t3/worktrees/blog/t3-squash", 2);
      const wtZeroCommit = makeFakeWorktreeDir(tmp, ".t3/worktrees/blog/t3-zero", 2);
      const headSquash = "1111111111111111111111111111111111111111";
      const headZero = "2222222222222222222222222222222222222222";
      const serverUpdatedHead = "3333333333333333333333333333333333333333";

      const porcelain = [
        `worktree ${mainDir}`,
        `HEAD ${headZero}`,
        "branch refs/heads/main",
        "",
        `worktree ${wtSquash}`,
        `HEAD ${headSquash}`,
        "branch refs/heads/feat/squash-merged",
        "",
        `worktree ${wtZeroCommit}`,
        `HEAD ${headZero}`,
        "branch refs/heads/feat/reused-branch",
        "",
      ].join("\n");

      const gitRunner: CommandRunner = (argv): CommandResult => {
        const joined = argv.join(" ");
        if (joined === "git rev-parse --git-common-dir") {
          return { returncode: 0, stdout: `${mainDir}/.git\n`, stderr: "" };
        }
        if (joined.startsWith("git rev-parse --verify ")) {
          return { returncode: 0, stdout: `${headZero}\n`, stderr: "" };
        }
        if (joined === "git worktree list --porcelain") {
          return { returncode: 0, stdout: porcelain, stderr: "" };
        }
        if (joined === "git --no-optional-locks status --porcelain") {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        if (joined === `git merge-base --is-ancestor ${headSquash} origin/main`) {
          return { returncode: 1, stdout: "", stderr: "" };
        }
        if (joined === `git merge-base --is-ancestor ${headZero} origin/main`) {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        if (joined === `git merge-base --is-ancestor ${headZero} ${serverUpdatedHead}`) {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        return { returncode: 0, stdout: "", stderr: "" };
      };

      const ghRunner: CommandRunner = (argv): CommandResult => {
        const headIdx = argv.indexOf("--head");
        const stateIdx = argv.indexOf("--state");
        const branch = headIdx >= 0 ? argv[headIdx + 1] : "";
        const state = stateIdx >= 0 ? argv[stateIdx + 1] : "";
        if (state === "open") return { returncode: 0, stdout: "[]", stderr: "" };
        if (branch === "feat/squash-merged") {
          return {
            returncode: 0,
            stdout: JSON.stringify([
              {
                number: 214,
                url: "https://github.com/jclee941/blog/pull/214",
                state: "MERGED",
                headRefName: "feat/squash-merged",
                headRefOid: serverUpdatedHead,
                baseRefName: "main",
                mergedAt: "2026-12-29T23:24:12Z",
                commits: [{ oid: headSquash }, { oid: serverUpdatedHead }],
              },
            ]),
            stderr: "",
          };
        }
        // Reused branch had an old merged PR whose headRefOid descends from current origin/main
        return {
          returncode: 0,
          stdout: JSON.stringify([
            {
              number: 200,
              url: "https://github.com/jclee941/blog/pull/200",
              state: "MERGED",
              headRefName: "feat/reused-branch",
              headRefOid: serverUpdatedHead,
              baseRefName: "main",
              mergedAt: "2026-12-20T00:00:00Z",
              commits: [{ oid: "4444444444444444444444444444444444444444" }],
            },
          ]),
          stderr: "",
        };
      };

      const report = runWorktreeGc(
        baseConfig({
          repo: mainDir,
          includeHarnessDirs: true,
          mergedPrOnly: true,
          minAgeHours: 0.5,
        }),
        {
          gitRunner,
          ghRunner,
          activeProcessCwds: () => [],
          cwd: "/outside",
        },
      );

      expect(report.schema_version).toBe(SCHEMA_VERSION);
      expect(report.eligible_count).toBe(1);
      const squashDecision = report.items.find((i) => i.branch === "feat/squash-merged");
      expect(squashDecision?.action).toBe("eligible");
      expect(squashDecision?.merge_method).toBe("merged_pr");
      expect(squashDecision?.pr_number).toBe(214);

      const zeroDecision = report.items.find((i) => i.branch === "feat/reused-branch");
      expect(zeroDecision?.action).toBe("skip");
      expect(zeroDecision?.reason).toBe("branch_diverged_from_merged_pr");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("--reclaim-settled-harness reclaims old empty-diff harness worktrees while protecting non-harness minAgeHours and active CWDs", () => {
    const tmp = makeTempDir("wtgc-harness-");
    try {
      const mainDir = makeFakeWorktreeDir(tmp, "repo", 48);
      const wtOldHarness = makeFakeWorktreeDir(tmp, ".t3/worktrees/blog/t3-old", 2);
      const wtFreshHarness = makeFakeWorktreeDir(tmp, ".t3/worktrees/blog/t3-fresh", 0.2);
      const wtActiveHarness = makeFakeWorktreeDir(tmp, ".t3/worktrees/blog/t3-active", 3);
      const wtRecentManual = makeFakeWorktreeDir(tmp, "manual-wt", 2);
      mkdirSync(path.join(wtOldHarness, "node_modules"), { recursive: true });
      const pastSec = Math.floor((Date.now() - 2 * 3_600_000) / 1000);
      utimesSync(wtOldHarness, pastSec, pastSec);

      const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const porcelain = [
        `worktree ${mainDir}`,
        `HEAD ${sha}`,
        "branch refs/heads/main",
        "",
        `worktree ${wtOldHarness}`,
        `HEAD ${sha}`,
        "branch refs/heads/chore/old-noop",
        "",
        `worktree ${wtFreshHarness}`,
        `HEAD ${sha}`,
        "branch refs/heads/chore/fresh-noop",
        "",
        `worktree ${wtActiveHarness}`,
        `HEAD ${sha}`,
        "branch refs/heads/chore/active-noop",
        "",
        `worktree ${wtRecentManual}`,
        `HEAD ${sha}`,
        "branch refs/heads/chore/manual-recent",
        "",
      ].join("\n");

      const gitRunner: CommandRunner = (argv): CommandResult => {
        const joined = argv.join(" ");
        if (joined === "git rev-parse --git-common-dir") {
          return { returncode: 0, stdout: `${mainDir}/.git\n`, stderr: "" };
        }
        if (joined.startsWith("git rev-parse --verify ")) {
          return { returncode: 0, stdout: `${sha}\n`, stderr: "" };
        }
        if (joined === "git worktree list --porcelain") {
          return { returncode: 0, stdout: porcelain, stderr: "" };
        }
        if (joined === "git --no-optional-locks status --porcelain") {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        if (joined.startsWith("git merge-base --is-ancestor ")) {
          return { returncode: 1, stdout: "", stderr: "" };
        }
        if (joined.startsWith("git diff --quiet ")) {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        return { returncode: 0, stdout: "", stderr: "" };
      };

      const ghRunner: CommandRunner = (): CommandResult => ({
        returncode: 0,
        stdout: "[]",
        stderr: "",
      });

      const report = runWorktreeGc(
        baseConfig({
          repo: mainDir,
          minAgeHours: DEFAULT_MIN_AGE_HOURS,
          reclaimSettledHarness: true,
          harnessMinAgeHours: 1.0,
        }),
        {
          gitRunner,
          ghRunner,
          activeProcessCwds: () => [path.join(wtActiveHarness, "cloudflare")],
          cwd: "/outside",
        },
      );

      expect(report.eligible_count).toBe(1);
      expect(report.eligible_node_modules_count).toBe(1);
      expect(report.items.find((i) => i.path === wtOldHarness)?.action).toBe("eligible");
      expect(report.items.find((i) => i.path === wtOldHarness)?.merge_method).toBe("empty_diff");
      expect(report.items.find((i) => i.path === wtFreshHarness)?.reason).toBe("too_recent");
      expect(report.items.find((i) => i.path === wtActiveHarness)?.reason).toBe("active_process");
      expect(report.items.find((i) => i.path === wtRecentManual)?.reason).toBe("too_recent");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("TOCTOU re-check aborts removal if worktree becomes dirty before --apply remove", () => {
    const tmp = makeTempDir("wtgc-toctou-");
    try {
      const mainDir = makeFakeWorktreeDir(tmp, "repo");
      const wtDir = makeFakeWorktreeDir(tmp, "wt-1", 48);
      const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      let statusCalls = 0;
      let removeCalled = false;

      const porcelain = [
        `worktree ${mainDir}`,
        `HEAD ${sha}`,
        "branch refs/heads/main",
        "",
        `worktree ${wtDir}`,
        `HEAD ${sha}`,
        "branch refs/heads/feat/clean-then-dirty",
        "",
      ].join("\n");

      const gitRunner: CommandRunner = (argv): CommandResult => {
        const joined = argv.join(" ");
        if (joined === "git rev-parse --git-common-dir") {
          return { returncode: 0, stdout: `${mainDir}/.git\n`, stderr: "" };
        }
        if (joined.startsWith("git rev-parse --verify ")) {
          return { returncode: 0, stdout: `${sha}\n`, stderr: "" };
        }
        if (joined === "git rev-parse HEAD") {
          return { returncode: 0, stdout: `${sha}\n`, stderr: "" };
        }
        if (joined === "git worktree list --porcelain") {
          return { returncode: 0, stdout: porcelain, stderr: "" };
        }
        if (joined === "git --no-optional-locks status --porcelain") {
          statusCalls++;
          return {
            returncode: 0,
            stdout: statusCalls === 1 ? "" : " M dirty.ts\n",
            stderr: "",
          };
        }
        if (joined.startsWith("git merge-base --is-ancestor ")) {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        if (joined.startsWith("git worktree remove ")) {
          removeCalled = true;
          return { returncode: 0, stdout: "", stderr: "" };
        }
        return { returncode: 0, stdout: "", stderr: "" };
      };

      const report = runWorktreeGc(baseConfig({ repo: mainDir, apply: true, checkGh: false }), {
        gitRunner,
        ghRunner: gitRunner,
        activeProcessCwds: () => [],
        cwd: "/outside",
      });

      expect(removeCalled).toBe(false);
      expect(report.removed_count).toBe(0);
      expect(report.items.find((i) => i.path === wtDir)?.reason).toBe("became_dirty_during_scan");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real temporary Git repo end-to-end dry-run and apply removes merged worktree and branch", () => {
    const tmp = makeTempDir("wtgc-e2e-");
    try {
      const repoDir = path.join(tmp, "repo");
      const wtDir = path.join(tmp, "wt-merged");
      mkdirSync(repoDir, { recursive: true });
      const runGit = (args: readonly string[], cwd = repoDir) => {
        const res = spawnSync("git", args, { cwd, encoding: "utf8" });
        if (res.status !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        }
        return res.stdout.trim();
      };

      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test"]);
      writeFileSync(path.join(repoDir, "README.md"), "hello\n");
      runGit(["add", "README.md"]);
      runGit(["commit", "-m", "init"]);
      const head = runGit(["rev-parse", "HEAD"]);
      runGit(["update-ref", "refs/remotes/origin/main", head]);
      runGit(["worktree", "add", "-b", "feat/e2e-merged", wtDir, "main"]);

      const dryReport = runWorktreeGc(
        baseConfig({
          repo: repoDir,
          apply: false,
          checkGh: false,
          minAgeHours: 0,
        }),
        { activeProcessCwds: () => [], cwd: tmp },
      );
      expect(dryReport.eligible_count).toBe(1);
      expect(dryReport.removed_count).toBe(0);

      const applyReport = runWorktreeGc(
        baseConfig({
          repo: repoDir,
          apply: true,
          checkGh: false,
          minAgeHours: 0,
        }),
        { activeProcessCwds: () => [], cwd: tmp },
      );
      expect(applyReport.removed_count).toBe(1);
      expect(applyReport.deleted_branches).toEqual(["feat/e2e-merged"]);
      expect(applyReport.pruned).toBe(true);
      expect(applyReport.error_count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("symlink canonicalization protects active_process and current_worktree, fails closed on gh errors, and ignores gitdir dir mtime", () => {
    const tmp = makeTempDir("wtgc-edge-");
    try {
      const realBase = path.join(tmp, "real");
      const linkBase = path.join(tmp, "link");
      mkdirSync(realBase, { recursive: true });
      symlinkSync(realBase, linkBase);

      const mainDir = makeFakeWorktreeDir(realBase, "repo", 48);
      const wtViaLink = path.join(linkBase, "wt-sym");
      const wtReal = makeFakeWorktreeDir(realBase, "wt-sym", 48);
      const wtOpenPr = makeFakeWorktreeDir(realBase, "wt-open-pr", 48);
      const wtGhErr = makeFakeWorktreeDir(realBase, "wt-gh-err", 48);
      const wtOtherBase = makeFakeWorktreeDir(realBase, "wt-other-base", 48);

      // Verify worktreeAgeHours ignores fresh gitdir dir mtime when HEAD/index/logs are old
      const gitdir = path.join(mainDir, ".git", "worktrees", "wt-sym");
      mkdirSync(path.join(gitdir, "logs"), { recursive: true });
      const oldSec = Math.floor((Date.now() - 10 * 3_600_000) / 1000);
      writeFileSync(path.join(wtReal, ".git"), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/feat/sym\n");
      writeFileSync(path.join(gitdir, "index"), "");
      writeFileSync(path.join(gitdir, "logs", "HEAD"), "");
      for (const f of [
        wtReal,
        path.join(wtReal, ".git"),
        path.join(gitdir, "HEAD"),
        path.join(gitdir, "index"),
        path.join(gitdir, "logs", "HEAD"),
      ]) {
        utimesSync(f, oldSec, oldSec);
      }
      // Touch gitdir directory mtime to now (simulating git index.lock create/unlink)
      const nowSec = Math.floor(Date.now() / 1000);
      utimesSync(gitdir, nowSec, nowSec);
      const age = worktreeAgeHours(wtReal, Date.now());
      expect(age).not.toBeNull();
      expect(age ?? 0).toBeGreaterThan(9.5);

      const sha = "cccccccccccccccccccccccccccccccccccccccc";
      const porcelain = [
        `worktree ${mainDir}`,
        `HEAD ${sha}`,
        "branch refs/heads/main",
        "",
        `worktree ${wtViaLink}`,
        `HEAD ${sha}`,
        "branch refs/heads/feat/sym",
        "",
        `worktree ${wtOpenPr}`,
        `HEAD ${sha}`,
        "branch refs/heads/feat/open",
        "",
        `worktree ${wtGhErr}`,
        `HEAD ${sha}`,
        "branch refs/heads/feat/gh-bad",
        "",
        `worktree ${wtOtherBase}`,
        `HEAD ${sha}`,
        "branch refs/heads/feat/other-base",
        "",
      ].join("\n");

      const gitRunner: CommandRunner = (argv): CommandResult => {
        const joined = argv.join(" ");
        if (joined === "git rev-parse --git-common-dir") {
          return { returncode: 0, stdout: `${mainDir}/.git\n`, stderr: "" };
        }
        if (joined.startsWith("git rev-parse --verify ")) {
          return { returncode: 0, stdout: `${sha}\n`, stderr: "" };
        }
        if (joined === "git worktree list --porcelain") {
          return { returncode: 0, stdout: porcelain, stderr: "" };
        }
        if (joined === "git --no-optional-locks status --porcelain") {
          return { returncode: 0, stdout: "", stderr: "" };
        }
        if (joined.startsWith("git merge-base --is-ancestor ")) {
          return { returncode: 1, stdout: "", stderr: "" };
        }
        return { returncode: 0, stdout: "", stderr: "" };
      };

      const ghRunner: CommandRunner = (argv): CommandResult => {
        const headIdx = argv.indexOf("--head");
        const stateIdx = argv.indexOf("--state");
        const branch = headIdx >= 0 ? argv[headIdx + 1] : "";
        const state = stateIdx >= 0 ? argv[stateIdx + 1] : "";
        if (branch === "feat/open" && state === "open") {
          return {
            returncode: 0,
            stdout: JSON.stringify([
              { number: 300, url: "https://github.com/jclee941/blog/pull/300", state: "OPEN" },
            ]),
            stderr: "",
          };
        }
        if (branch === "feat/gh-bad") {
          return {
            returncode: 0,
            stdout: JSON.stringify([{ number: 301, state: "MERGED", commits: [{ oid: 12345 }] }]),
            stderr: "",
          };
        }
        if (branch === "feat/other-base" && state === "merged") {
          return {
            returncode: 0,
            stdout: JSON.stringify([
              {
                number: 302,
                state: "MERGED",
                headRefOid: sha,
                baseRefName: "release/v1",
                commits: [{ oid: sha }],
              },
            ]),
            stderr: "",
          };
        }
        return { returncode: 0, stdout: "[]", stderr: "" };
      };

      const report = runWorktreeGc(baseConfig({ repo: mainDir, checkGh: true, minAgeHours: 0 }), {
        gitRunner,
        ghRunner,
        activeProcessCwds: () => [canonicalizePath(wtReal)],
        cwd: "/outside",
      });

      expect(report.eligible_count).toBe(0);
      expect(report.items.find((i) => i.branch === "feat/sym")?.reason).toBe("active_process");
      expect(report.items.find((i) => i.branch === "feat/open")?.reason).toBe("open_pr");
      expect(report.items.find((i) => i.branch === "feat/gh-bad")?.reason).toBe("gh_check_failed");
      expect(report.items.find((i) => i.branch === "feat/other-base")?.reason).toBe(
        "merged_into_other_base",
      );
      expect(report.gh_error_count).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
