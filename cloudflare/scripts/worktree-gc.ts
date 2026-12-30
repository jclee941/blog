#!/usr/bin/env bun
/**
 * Safe garbage collector for merged/settled Git worktrees and their local branches.
 *
 * Defaults to `--dry-run` (strictly read-only); pass `--apply` to remove eligible
 * worktrees, delete their local branches, and run `git worktree prune`.
 *
 * Mirrors `youtube/scripts/worktree_gc.py` safety invariants:
 * - Protects main, current CWD, repo root, locked, dirty, active-process, open-PR,
 *   and harness worktrees (unless opted in via `--include-harness-dirs` or
 *   `--reclaim-settled-harness`).
 * - Matches GitHub squash and Update-branch merges via `commits[].oid` + `headRefOid`
 *   (fail-closed on `gh` errors or malformed JSON).
 * - Re-verifies active process CWDs, HEAD SHA, and clean status right before removal
 *   to prevent TOCTOU races.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

export const SCHEMA_VERSION = "worktree_gc_v1" as const;
export const DEFAULT_BASE_REF = "origin/main";
export const DEFAULT_MIN_AGE_HOURS = 24.0;
export const DEFAULT_HARNESS_MIN_AGE_HOURS = 1.0;
export const DEFAULT_PROTECTED_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);

const UNBORN_HEAD = "0".repeat(40);
const DEFAULT_CMD_TIMEOUT_MS = 30_000;
const HARNESS_PATH_SEQUENCES: readonly (readonly string[])[] = [
  [".t3", "worktrees"],
  ["antigravity-acp", "worktrees"],
  [".gemini", "antigravity", "worktrees"],
];

export interface CommandResult {
  readonly returncode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (argv: readonly string[], cwd: string) => CommandResult;
export type ActiveProcessCwdDetector = () => readonly string[];

export interface WorktreeRecord {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly isDetached: boolean;
  readonly isBare: boolean;
  readonly isLocked: boolean;
  readonly lockedReason: string | null;
  readonly isPrunable: boolean;
  readonly prunableReason: string | null;
  readonly isMain: boolean;
}

export interface GhPrInfo {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly headRefName: string | null;
  readonly headRefOid: string | null;
  readonly baseRefName: string | null;
  readonly mergedAt: string | null;
  readonly commitOids: readonly string[];
}

export interface WorktreeDecision {
  readonly path: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly is_main: boolean;
  readonly is_detached: boolean;
  readonly has_node_modules: boolean;
  readonly age_hours: number | null;
  readonly action: "eligible" | "removed" | "skip" | "error";
  readonly reason: string;
  readonly merge_method: string | null;
  readonly pr_number: number | null;
  readonly pr_url: string | null;
  readonly branch_deleted: boolean;
  readonly detail: string | null;
}

export interface GcConfig {
  readonly repo: string;
  readonly baseRef: string;
  readonly apply: boolean;
  readonly checkGh: boolean;
  readonly ghRepo: string | null;
  readonly minAgeHours: number;
  readonly includeEmptyDiff: boolean;
  readonly includeHarnessDirs: boolean;
  readonly reclaimSettledHarness: boolean;
  readonly harnessMinAgeHours: number;
  readonly includeDetached: boolean;
  readonly mergedPrOnly: boolean;
  readonly protectedBranches: ReadonlySet<string>;
  readonly fetch: boolean;
}

export interface GcReport {
  readonly schema_version: typeof SCHEMA_VERSION;
  readonly mode: "apply" | "dry_run";
  readonly repo_root: string;
  readonly base_ref: string;
  readonly check_gh: boolean;
  readonly min_age_hours: number;
  readonly include_empty_diff: boolean;
  readonly include_harness_dirs: boolean;
  readonly reclaim_settled_harness: boolean;
  readonly harness_min_age_hours: number;
  readonly merged_pr_only: boolean;
  readonly total_worktrees: number;
  readonly eligible_count: number;
  readonly removed_count: number;
  readonly skipped_count: number;
  readonly error_count: number;
  readonly gh_error_count: number;
  readonly prunable_count: number;
  readonly pruned: boolean;
  readonly eligible_node_modules_count: number;
  readonly freed_node_modules_count: number;
  readonly reclaimed_paths: readonly string[];
  readonly deleted_branches: readonly string[];
  readonly items: readonly WorktreeDecision[];
  readonly errors: readonly string[];
}

export class WorktreeGcError extends Error {
  override readonly name = "WorktreeGcError";
}

export function defaultCommandRunner(argv: readonly string[], cwd: string): CommandResult {
  const [cmd, ...args] = argv;
  if (!cmd) return { returncode: 127, stdout: "", stderr: "empty command" };
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: DEFAULT_CMD_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    const code = "code" in result.error && result.error.code === "ETIMEDOUT" ? 124 : 127;
    return {
      returncode: code,
      stdout: result.stdout ?? "",
      stderr: result.error.message,
    };
  }
  return {
    returncode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(realpathSync(current), ...tail);
      } catch {
        // continue walking up to deepest existing ancestor
      }
    }
  }
}

export function isSameOrInside(candidateChild: string, candidateParent: string): boolean {
  const child = canonicalizePath(candidateChild);
  const parent = canonicalizePath(candidateParent);
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isHarnessWorktree(wtPath: string): boolean {
  const parts = path.resolve(wtPath).split(path.sep).filter(Boolean);
  for (const seq of HARNESS_PATH_SEQUENCES) {
    for (let i = 0; i <= parts.length - seq.length; i++) {
      let match = true;
      for (let j = 0; j < seq.length; j++) {
        if (parts[i + j] !== seq[j]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
  }
  for (let i = 0; i <= parts.length - 3; i++) {
    if (parts[i] === ".t3-users" && parts[i + 2] === "worktrees") {
      return true;
    }
  }
  return false;
}

export function defaultActiveProcessCwds(procRoot = "/proc"): readonly string[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const selfPid = String(process.pid);
  const seen = new Set<string>();
  const cwds: string[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name) || name === selfPid) continue;
    const cwdLink = path.join(procRoot, name, "cwd");
    let target: string;
    try {
      target = readlinkSync(cwdLink);
    } catch {
      continue;
    }
    if (!target || !path.isAbsolute(target) || seen.has(target)) continue;
    if (target.endsWith(" (deleted)")) {
      try {
        if (statSync(cwdLink).nlink === 0) continue;
      } catch {
        continue;
      }
    }
    seen.add(target);
    try {
      cwds.push(realpathSync(target));
    } catch {
      // vanished process or broken symlink
    }
  }
  return cwds;
}

function findActiveProcessCwd(wtPath: string, activeCwds: readonly string[]): string | null {
  for (const procCwd of activeCwds) {
    if (isSameOrInside(procCwd, wtPath)) return procCwd;
  }
  return null;
}

export function parseWorktreePorcelain(
  stdout: string,
  mainWorktreePath: string | null = null,
): readonly WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  let blockLines: string[] = [];

  const flush = (): void => {
    if (blockLines.length === 0) return;
    let rawPath: string | null = null;
    let head: string | null = null;
    let branch: string | null = null;
    let isDetached = false;
    let isBare = false;
    let isLocked = false;
    let lockedReason: string | null = null;
    let isPrunable = false;
    let prunableReason: string | null = null;

    for (const line of blockLines) {
      if (line.startsWith("worktree ")) {
        rawPath = line.slice("worktree ".length);
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim() || null;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        isDetached = true;
      } else if (line === "bare") {
        isBare = true;
      } else if (line === "locked") {
        isLocked = true;
      } else if (line.startsWith("locked ")) {
        isLocked = true;
        lockedReason = line.slice("locked ".length).trim() || null;
      } else if (line === "prunable") {
        isPrunable = true;
      } else if (line.startsWith("prunable ")) {
        isPrunable = true;
        prunableReason = line.slice("prunable ".length).trim() || null;
      }
    }

    if (rawPath !== null) {
      const wtPath = path.resolve(rawPath);
      const isFirst = records.length === 0;
      const matchesMain =
        mainWorktreePath !== null &&
        canonicalizePath(wtPath) === canonicalizePath(mainWorktreePath);
      records.push({
        path: wtPath,
        head,
        branch,
        isDetached,
        isBare,
        isLocked,
        lockedReason,
        isPrunable,
        prunableReason,
        isMain: isFirst || matchesMain,
      });
    }
    blockLines = [];
  };

  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (rawLine.trim() === "") flush();
    else blockLines.push(rawLine);
  }
  flush();
  return records;
}

function resolveWorktreeGitdir(wtPath: string): string | null {
  const dotGit = path.join(wtPath, ".git");
  try {
    if (!statSync(dotGit).isFile()) return null;
    const content = readFileSync(dotGit, "utf8").trim();
    if (!content.startsWith("gitdir:")) return null;
    const rawTarget = content.slice("gitdir:".length).trim();
    if (!rawTarget) return null;
    return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(wtPath, rawTarget);
  } catch {
    return null;
  }
}

/**
 * Compute hours since most recent worktree mutation.
 * Excludes the `gitdir` directory itself because read-only Git commands create/unlink
 * `index.lock` inside `.git/worktrees/<name>/`, refreshing directory mtime falsely.
 */
export function worktreeAgeHours(wtPath: string, nowMs: number): number | null {
  const candidates = [wtPath, path.join(wtPath, ".git")];
  const gitdir = resolveWorktreeGitdir(wtPath);
  if (gitdir !== null) {
    candidates.push(
      path.join(gitdir, "HEAD"),
      path.join(gitdir, "index"),
      path.join(gitdir, "logs", "HEAD"),
    );
  }
  let newestMs: number | null = null;
  for (const candidate of candidates) {
    try {
      const mtimeMs = statSync(candidate).mtimeMs;
      if (newestMs === null || mtimeMs > newestMs) {
        newestMs = mtimeMs;
      }
    } catch {
      // ignore absent metadata files
    }
  }
  if (newestMs === null) return null;
  return Math.round(Math.max(0, (nowMs - newestMs) / 3_600_000) * 1000) / 1000;
}

function shortBaseBranchName(baseRef: string): string {
  const ref = baseRef.trim();
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/remotes/")) {
    const rest = ref.slice("refs/remotes/".length);
    const slash = rest.indexOf("/");
    return slash >= 0 ? rest.slice(slash + 1) : rest;
  }
  const slash = ref.indexOf("/");
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

function effectiveProtectedBranches(
  baseRef: string,
  configured: ReadonlySet<string>,
): ReadonlySet<string> {
  const out = new Set<string>([...DEFAULT_PROTECTED_BRANCHES, ...configured]);
  const shortBase = shortBaseBranchName(baseRef);
  if (shortBase) out.add(shortBase);
  return out;
}

function discoverMainWorktree(repo: string, gitRunner: CommandRunner): string | null {
  const res = gitRunner(["git", "rev-parse", "--git-common-dir"], repo);
  if (res.returncode !== 0 || !res.stdout.trim()) return null;
  const raw = res.stdout.trim();
  const common = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repo, raw);
  return path.basename(common) === ".git" ? path.dirname(common) : null;
}

function isAncestor(
  repo: string,
  ancestorRef: string,
  descendantRef: string,
  gitRunner: CommandRunner,
): { readonly ok: boolean | null; readonly err: string | null } {
  const res = gitRunner(["git", "merge-base", "--is-ancestor", ancestorRef, descendantRef], repo);
  if (res.returncode === 0) return { ok: true, err: null };
  if (res.returncode === 1) return { ok: false, err: null };
  return {
    ok: null,
    err: res.stderr.trim() || `git merge-base exited with ${res.returncode}`,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function queryBranchPrs(
  repo: string,
  branch: string,
  state: "open" | "merged",
  ghRepo: string | null,
  ghRunner: CommandRunner,
): { readonly prs: readonly GhPrInfo[] | null; readonly err: string | null } {
  const jsonFields =
    state === "merged"
      ? "number,url,state,headRefName,headRefOid,baseRefName,mergedAt,commits"
      : "number,url,state,headRefName,headRefOid,baseRefName,mergedAt";
  const cmd = [
    "gh",
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    state,
    "--limit",
    "10",
    "--json",
    jsonFields,
  ];
  if (ghRepo) cmd.push("--repo", ghRepo);
  const res = ghRunner(cmd, repo);
  if (res.returncode !== 0) {
    return {
      prs: null,
      err: res.stderr.trim() || `gh pr list (${state}) exited with ${res.returncode}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout || "[]");
  } catch (error) {
    return {
      prs: null,
      err: `invalid gh JSON output: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { prs: null, err: "unexpected gh JSON type: expected array" };
  }

  const expectedState = state.toUpperCase();
  const matched: GhPrInfo[] = [];
  for (const rawItem of parsed as readonly unknown[]) {
    if (!isPlainRecord(rawItem)) {
      return { prs: null, err: "unexpected non-object item in gh PR list" };
    }
    const headName = rawItem["headRefName"];
    if (headName !== undefined && headName !== null && headName !== branch) {
      continue;
    }
    const rawState = rawItem["state"];
    if (rawState !== undefined && rawState !== null && typeof rawState !== "string") {
      return { prs: null, err: "unexpected non-string state in gh PR list" };
    }
    const itemState = (rawState && rawState.trim() ? rawState : expectedState).toUpperCase();
    if (itemState !== expectedState) continue;

    const rawNumber = rawItem["number"];
    if (typeof rawNumber !== "number" || !Number.isInteger(rawNumber)) {
      return { prs: null, err: "missing integer PR number in gh PR list" };
    }

    const commitOids: string[] = [];
    const rawCommits = rawItem["commits"];
    if (rawCommits !== undefined && rawCommits !== null) {
      if (!Array.isArray(rawCommits)) {
        return { prs: null, err: "unexpected non-list commits in gh PR list" };
      }
      for (const rawCommit of rawCommits as readonly unknown[]) {
        if (!isPlainRecord(rawCommit)) {
          return { prs: null, err: "unexpected non-object commit entry in gh PR list" };
        }
        const oid = rawCommit["oid"];
        if (oid !== undefined && oid !== null && typeof oid !== "string") {
          return { prs: null, err: "unexpected non-string commit oid in gh PR list" };
        }
        if (typeof oid === "string" && oid.trim()) {
          commitOids.push(oid.trim());
        }
      }
    }

    const rawUrl = rawItem["url"];
    const rawOid = rawItem["headRefOid"];
    const rawBase = rawItem["baseRefName"];
    const rawMergedAt = rawItem["mergedAt"];
    matched.push({
      number: rawNumber,
      url: typeof rawUrl === "string" ? rawUrl : "",
      state: itemState,
      headRefName: typeof headName === "string" ? headName : null,
      headRefOid: typeof rawOid === "string" && rawOid.trim() ? rawOid.trim() : null,
      baseRefName: typeof rawBase === "string" && rawBase.trim() ? rawBase.trim() : null,
      mergedAt: typeof rawMergedAt === "string" ? rawMergedAt : null,
      commitOids: [...new Set(commitOids)],
    });
  }
  return { prs: matched, err: null };
}

function findMatchingMergedPr(
  repo: string,
  wtHead: string,
  mergedPrs: readonly GhPrInfo[],
  expectedBaseBranch: string,
  gitRunner: CommandRunner,
  allowAncestorFallback: boolean,
): {
  readonly pr: GhPrInfo | null;
  readonly skipReason: string | null;
  readonly skipDetail: string | null;
} {
  if (mergedPrs.length === 0) return { pr: null, skipReason: null, skipDetail: null };

  const baseMatched = mergedPrs.filter(
    (pr) => pr.baseRefName !== null && pr.baseRefName === expectedBaseBranch,
  );
  if (baseMatched.length === 0) {
    const latest = mergedPrs[0];
    const actualBase = latest?.baseRefName ?? "<missing>";
    return {
      pr: null,
      skipReason: "merged_into_other_base",
      skipDetail: `merged PR #${latest?.number ?? "?"} targets '${actualBase}', expected '${expectedBaseBranch}'`,
    };
  }

  let sawVerifiableOid = false;
  for (const pr of baseMatched) {
    if (pr.headRefOid === null && pr.commitOids.length === 0) continue;
    sawVerifiableOid = true;
    if (pr.headRefOid === wtHead || pr.commitOids.includes(wtHead)) {
      return { pr, skipReason: null, skipDetail: null };
    }
    if (allowAncestorFallback && pr.headRefOid !== null) {
      const anc = isAncestor(repo, wtHead, pr.headRefOid, gitRunner);
      if (anc.err === null && anc.ok === true) {
        return { pr, skipReason: null, skipDetail: null };
      }
    }
  }

  const latestBase = baseMatched[0];
  if (!sawVerifiableOid) {
    return {
      pr: null,
      skipReason: "merged_pr_missing_head_oid",
      skipDetail: `merged PR #${latestBase?.number ?? "?"} omitted headRefOid and commits`,
    };
  }
  const refHint = latestBase?.headRefOid ?? latestBase?.commitOids.at(-1) ?? "";
  return {
    pr: null,
    skipReason: "branch_diverged_from_merged_pr",
    skipDetail: `local HEAD ${wtHead.slice(0, 12)} diverged from merged PR #${latestBase?.number ?? "?"} (${refHint.slice(0, 12)})`,
  };
}

function reverifyBeforeRemove(
  decision: WorktreeDecision,
  gitRunner: CommandRunner,
  activeProcessCwds: ActiveProcessCwdDetector,
): { readonly reason: string; readonly detail: string } | null {
  const liveCwd = findActiveProcessCwd(decision.path, activeProcessCwds());
  if (liveCwd !== null) {
    return {
      reason: "active_process_during_scan",
      detail: `live process entered worktree during scan (cwd=${liveCwd})`,
    };
  }
  const headRes = gitRunner(["git", "rev-parse", "HEAD"], decision.path);
  if (headRes.returncode !== 0) {
    return {
      reason: "head_check_failed",
      detail: headRes.stderr.trim() || `git rev-parse HEAD exited with ${headRes.returncode}`,
    };
  }
  const currentHead = headRes.stdout.trim();
  if (currentHead !== decision.head) {
    return {
      reason: "head_changed_during_scan",
      detail: `HEAD changed from ${(decision.head ?? "").slice(0, 12)} to ${currentHead.slice(0, 12)}`,
    };
  }
  const statusRes = gitRunner(
    ["git", "--no-optional-locks", "status", "--porcelain"],
    decision.path,
  );
  if (statusRes.returncode !== 0) {
    return {
      reason: "status_check_failed",
      detail: statusRes.stderr.trim() || `git status exited with ${statusRes.returncode}`,
    };
  }
  if (statusRes.stdout.trim() !== "") {
    return {
      reason: "became_dirty_during_scan",
      detail: "worktree became dirty during scan",
    };
  }
  return null;
}

function hasNodeModules(wtPath: string): boolean {
  return (
    existsSync(path.join(wtPath, "node_modules")) ||
    existsSync(path.join(wtPath, "cloudflare", "node_modules"))
  );
}

function evaluateWorktree(
  wt: WorktreeRecord,
  params: {
    readonly config: GcConfig;
    readonly gitCwd: string;
    readonly cwdResolved: string;
    readonly protectedRepoRoot: string | null;
    readonly activeCwds: readonly string[];
    readonly protectedBranches: ReadonlySet<string>;
    readonly expectedBaseBranch: string;
    readonly nowMs: number;
    readonly gitRunner: CommandRunner;
    readonly ghRunner: CommandRunner;
  },
): WorktreeDecision {
  const { config, gitCwd, gitRunner, ghRunner } = params;
  const exists = existsSync(wt.path);
  const nodeModules = exists && hasNodeModules(wt.path);
  const ageHours = exists ? worktreeAgeHours(wt.path, params.nowMs) : null;

  const skip = (
    reason: string,
    extra: {
      readonly prNumber?: number | null;
      readonly prUrl?: string | null;
      readonly detail?: string | null;
    } = {},
  ): WorktreeDecision => ({
    path: wt.path,
    branch: wt.branch,
    head: wt.head,
    is_main: wt.isMain,
    is_detached: wt.isDetached,
    has_node_modules: nodeModules,
    age_hours: ageHours,
    action: "skip",
    reason,
    merge_method: null,
    pr_number: extra.prNumber ?? null,
    pr_url: extra.prUrl ?? null,
    branch_deleted: false,
    detail: extra.detail ?? null,
  });

  if (wt.isMain) return skip("main_worktree");
  if (isSameOrInside(params.cwdResolved, wt.path)) return skip("current_worktree");
  if (params.protectedRepoRoot !== null && isSameOrInside(params.protectedRepoRoot, wt.path)) {
    return skip("repo_root_worktree");
  }
  if (wt.isBare) return skip("bare_worktree");
  if (wt.isLocked) return skip("locked_worktree", { detail: wt.lockedReason });
  if (wt.isPrunable || !exists) {
    return skip("missing_or_prunable", { detail: wt.prunableReason });
  }
  const liveCwd = findActiveProcessCwd(wt.path, params.activeCwds);
  if (liveCwd !== null) {
    return skip("active_process", { detail: `live process cwd=${liveCwd}` });
  }
  const isHarness = isHarnessWorktree(wt.path);
  if (isHarness && !config.includeHarnessDirs && !config.reclaimSettledHarness) {
    return skip("harness_worktree");
  }
  if (wt.branch !== null && params.protectedBranches.has(wt.branch)) {
    return skip("protected_branch");
  }
  if (wt.isDetached && !config.includeDetached) return skip("detached_worktree");
  if (config.mergedPrOnly && (wt.isDetached || wt.branch === null)) {
    return skip("no_branch_for_merged_pr");
  }
  if (!wt.head || wt.head === UNBORN_HEAD) return skip("unborn_head");

  const effectiveMinAgeHours =
    isHarness && config.reclaimSettledHarness ? config.harnessMinAgeHours : config.minAgeHours;
  if (effectiveMinAgeHours > 0) {
    if (ageHours === null) {
      return skip("age_check_failed", { detail: "unable to stat worktree metadata" });
    }
    if (ageHours < effectiveMinAgeHours) {
      const ageLabel =
        isHarness && config.reclaimSettledHarness ? "harness_min_age_hours" : "min_age_hours";
      return skip("too_recent", {
        detail: `age ${ageHours.toFixed(2)}h < ${ageLabel} ${effectiveMinAgeHours.toFixed(2)}h`,
      });
    }
  }

  const statusRes = gitRunner(["git", "--no-optional-locks", "status", "--porcelain"], wt.path);
  if (statusRes.returncode !== 0) {
    return skip("status_check_failed", {
      detail: statusRes.stderr.trim() || `git status exited with ${statusRes.returncode}`,
    });
  }
  if (statusRes.stdout.trim() !== "") return skip("dirty_worktree");

  if (config.checkGh && wt.branch !== null) {
    const openRes = queryBranchPrs(gitCwd, wt.branch, "open", config.ghRepo, ghRunner);
    if (openRes.err !== null || openRes.prs === null) {
      return skip("gh_check_failed", { detail: openRes.err });
    }
    const firstOpen = openRes.prs[0];
    if (firstOpen) {
      return skip("open_pr", { prNumber: firstOpen.number, prUrl: firstOpen.url || null });
    }
  }

  const anc = isAncestor(gitCwd, wt.head, config.baseRef, gitRunner);
  if (anc.err !== null) return skip("merge_check_failed", { detail: anc.err });
  if (!config.mergedPrOnly && anc.ok === true) {
    return {
      path: wt.path,
      branch: wt.branch,
      head: wt.head,
      is_main: wt.isMain,
      is_detached: wt.isDetached,
      has_node_modules: nodeModules,
      age_hours: ageHours,
      action: "eligible",
      reason: "merged",
      merge_method: "ancestor_of_base",
      pr_number: null,
      pr_url: null,
      branch_deleted: false,
      detail: null,
    };
  }

  if (config.checkGh && wt.branch !== null) {
    const mergedRes = queryBranchPrs(gitCwd, wt.branch, "merged", config.ghRepo, ghRunner);
    if (mergedRes.err !== null || mergedRes.prs === null) {
      return skip("gh_check_failed", { detail: mergedRes.err });
    }
    if (mergedRes.prs.length > 0) {
      const matched = findMatchingMergedPr(
        gitCwd,
        wt.head,
        mergedRes.prs,
        params.expectedBaseBranch,
        gitRunner,
        !(config.mergedPrOnly && anc.ok === true),
      );
      if (matched.pr !== null) {
        return {
          path: wt.path,
          branch: wt.branch,
          head: wt.head,
          is_main: wt.isMain,
          is_detached: wt.isDetached,
          has_node_modules: nodeModules,
          age_hours: ageHours,
          action: "eligible",
          reason: "merged",
          merge_method: "merged_pr",
          pr_number: matched.pr.number,
          pr_url: matched.pr.url || null,
          branch_deleted: false,
          detail: null,
        };
      }
      return skip(matched.skipReason ?? "branch_diverged_from_merged_pr", {
        detail: matched.skipDetail,
      });
    }
    if (config.mergedPrOnly) return skip("no_merged_pr");
  }

  const allowEmptyDiff = config.includeEmptyDiff || (isHarness && config.reclaimSettledHarness);
  if (allowEmptyDiff) {
    const diffRes = gitRunner(["git", "diff", "--quiet", `${config.baseRef}...${wt.head}`], gitCwd);
    if (diffRes.returncode === 0) {
      return {
        path: wt.path,
        branch: wt.branch,
        head: wt.head,
        is_main: wt.isMain,
        is_detached: wt.isDetached,
        has_node_modules: nodeModules,
        age_hours: ageHours,
        action: "eligible",
        reason: "merged",
        merge_method: "empty_diff",
        pr_number: null,
        pr_url: null,
        branch_deleted: false,
        detail: null,
      };
    }
    if (diffRes.returncode !== 1) {
      return skip("merge_check_failed", {
        detail: diffRes.stderr.trim() || `git diff exited with ${diffRes.returncode}`,
      });
    }
  }

  return skip("not_merged");
}

export interface RunWorktreeGcDeps {
  readonly gitRunner?: CommandRunner;
  readonly ghRunner?: CommandRunner;
  readonly activeProcessCwds?: ActiveProcessCwdDetector;
  readonly cwd?: string;
  readonly nowMs?: number;
}

export function runWorktreeGc(config: GcConfig, deps: RunWorktreeGcDeps = {}): GcReport {
  if (!Number.isFinite(config.minAgeHours) || config.minAgeHours < 0) {
    throw new WorktreeGcError(`minAgeHours must be finite and >= 0, got ${config.minAgeHours}`);
  }
  if (!Number.isFinite(config.harnessMinAgeHours) || config.harnessMinAgeHours < 0) {
    throw new WorktreeGcError(
      `harnessMinAgeHours must be finite and >= 0, got ${config.harnessMinAgeHours}`,
    );
  }
  if (config.mergedPrOnly && !config.checkGh) {
    throw new WorktreeGcError("mergedPrOnly requires checkGh=true");
  }
  if (config.mergedPrOnly && config.includeEmptyDiff) {
    throw new WorktreeGcError("mergedPrOnly cannot be combined with includeEmptyDiff=true");
  }
  if (config.mergedPrOnly && config.reclaimSettledHarness) {
    throw new WorktreeGcError("mergedPrOnly cannot be combined with reclaimSettledHarness=true");
  }

  const gitRunner = deps.gitRunner ?? defaultCommandRunner;
  const ghRunner = deps.ghRunner ?? defaultCommandRunner;
  const activeProcessCwds = deps.activeProcessCwds ?? defaultActiveProcessCwds;
  const repoRoot = canonicalizePath(config.repo);
  const cwdResolved = canonicalizePath(deps.cwd ?? process.cwd());
  const nowMs = deps.nowMs ?? Date.now();

  const mainPath = discoverMainWorktree(repoRoot, gitRunner);
  const gitCwd = mainPath ?? repoRoot;
  const protectedRepoRoot = repoRoot;

  if (config.fetch) {
    const ref = config.baseRef.trim();
    let fetchCmd: string[];
    if (ref.startsWith("refs/remotes/")) {
      const rest = ref.slice("refs/remotes/".length);
      const slash = rest.indexOf("/");
      fetchCmd =
        slash > 0
          ? ["git", "fetch", rest.slice(0, slash), rest.slice(slash + 1)]
          : ["git", "fetch", "origin"];
    } else if (ref.startsWith("refs/heads/")) {
      fetchCmd = ["git", "fetch", "origin", ref.slice("refs/heads/".length)];
    } else {
      const slash = ref.indexOf("/");
      fetchCmd =
        slash > 0
          ? ["git", "fetch", ref.slice(0, slash), ref.slice(slash + 1)]
          : ["git", "fetch", "origin"];
    }
    const fetchRes = gitRunner(fetchCmd, gitCwd);
    if (fetchRes.returncode !== 0) {
      throw new WorktreeGcError(
        `git fetch failed: ${fetchRes.stderr.trim() || fetchRes.returncode}`,
      );
    }
  }

  const verifyRes = gitRunner(
    ["git", "rev-parse", "--verify", `${config.baseRef}^{commit}`],
    gitCwd,
  );
  if (verifyRes.returncode !== 0) {
    throw new WorktreeGcError(
      `base ref '${config.baseRef}' not found: ${verifyRes.stderr.trim() || verifyRes.returncode}`,
    );
  }

  const listRes = gitRunner(["git", "worktree", "list", "--porcelain"], gitCwd);
  if (listRes.returncode !== 0) {
    throw new WorktreeGcError(
      `git worktree list failed: ${listRes.stderr.trim() || listRes.returncode}`,
    );
  }

  const records = parseWorktreePorcelain(listRes.stdout, mainPath);
  const protectedBranches = effectiveProtectedBranches(config.baseRef, config.protectedBranches);
  const expectedBaseBranch = shortBaseBranchName(config.baseRef);
  const scanActiveCwds = activeProcessCwds();

  const evaluated = records.map((wt) =>
    evaluateWorktree(wt, {
      config,
      gitCwd,
      cwdResolved,
      protectedRepoRoot,
      activeCwds: scanActiveCwds,
      protectedBranches,
      expectedBaseBranch,
      nowMs,
      gitRunner,
      ghRunner,
    }),
  );

  const finalItems: WorktreeDecision[] = [];
  const errors: string[] = [];
  const reclaimedPaths: string[] = [];
  const deletedBranches: string[] = [];
  const removedPaths = new Set<string>();
  let pruned = false;

  if (config.apply) {
    for (const decision of evaluated) {
      if (decision.action !== "eligible") {
        finalItems.push(decision);
        continue;
      }

      const toctou = reverifyBeforeRemove(decision, gitRunner, activeProcessCwds);
      if (toctou !== null) {
        finalItems.push({
          ...decision,
          action: "skip",
          reason: toctou.reason,
          detail: toctou.detail,
        });
        continue;
      }

      const rmRes = gitRunner(["git", "worktree", "remove", "--", decision.path], gitCwd);
      if (rmRes.returncode !== 0) {
        const errMsg = `failed to remove worktree ${decision.path}: ${rmRes.stderr.trim() || `exit ${rmRes.returncode}`}`;
        errors.push(errMsg);
        finalItems.push({
          ...decision,
          action: "error",
          reason: "remove_failed",
          detail: errMsg,
        });
        continue;
      }

      removedPaths.add(decision.path);
      reclaimedPaths.push(decision.path);
      let branchDeleted = false;
      let branchDetail = decision.detail;

      if (decision.branch !== null && !protectedBranches.has(decision.branch)) {
        const checkedOutElsewhere = records.some(
          (wt) =>
            !removedPaths.has(wt.path) &&
            wt.path !== decision.path &&
            wt.branch === decision.branch,
        );
        if (!checkedOutElsewhere) {
          const brRes = gitRunner(["git", "branch", "-D", "--", decision.branch], gitCwd);
          if (brRes.returncode === 0) {
            branchDeleted = true;
            deletedBranches.push(decision.branch);
          } else {
            const brErr = `removed worktree ${decision.path} but failed to delete branch ${decision.branch}: ${brRes.stderr.trim() || `exit ${brRes.returncode}`}`;
            errors.push(brErr);
            branchDetail = brErr;
          }
        }
      }

      finalItems.push({
        ...decision,
        action: "removed",
        branch_deleted: branchDeleted,
        detail: branchDetail,
      });
    }

    const pruneRes = gitRunner(["git", "worktree", "prune"], gitCwd);
    if (pruneRes.returncode === 0) {
      pruned = true;
    } else {
      errors.push(`git worktree prune failed: ${pruneRes.stderr.trim() || pruneRes.returncode}`);
    }
  } else {
    finalItems.push(...evaluated);
  }

  return {
    schema_version: SCHEMA_VERSION,
    mode: config.apply ? "apply" : "dry_run",
    repo_root: repoRoot,
    base_ref: config.baseRef,
    check_gh: config.checkGh,
    min_age_hours: config.minAgeHours,
    include_empty_diff: config.includeEmptyDiff,
    include_harness_dirs: config.includeHarnessDirs,
    reclaim_settled_harness: config.reclaimSettledHarness,
    harness_min_age_hours: config.harnessMinAgeHours,
    merged_pr_only: config.mergedPrOnly,
    total_worktrees: finalItems.length,
    eligible_count: evaluated.filter((item) => item.action === "eligible").length,
    removed_count: finalItems.filter((item) => item.action === "removed").length,
    skipped_count: finalItems.filter((item) => item.action === "skip").length,
    error_count: errors.length,
    gh_error_count: finalItems.filter((item) => item.reason === "gh_check_failed").length,
    prunable_count: finalItems.filter((item) => item.reason === "missing_or_prunable").length,
    pruned,
    eligible_node_modules_count: evaluated.filter(
      (item) => item.action === "eligible" && item.has_node_modules,
    ).length,
    freed_node_modules_count: finalItems.filter(
      (item) => item.action === "removed" && item.has_node_modules,
    ).length,
    reclaimed_paths: reclaimedPaths,
    deleted_branches: deletedBranches,
    items: finalItems,
    errors,
  };
}

export function formatHumanReport(report: GcReport): string {
  const lines = [
    `worktree-gc (${report.mode}) repo=${report.repo_root} base=${report.base_ref}`,
    `total=${report.total_worktrees} eligible=${report.eligible_count} removed=${report.removed_count} skipped=${report.skipped_count} prunable=${report.prunable_count} errors=${report.error_count} gh_errors=${report.gh_error_count}`,
    `node_modules: eligible=${report.eligible_node_modules_count} freed=${report.freed_node_modules_count} branches_deleted=${report.deleted_branches.length} pruned=${report.pruned}`,
  ];

  const activeItems = report.items.filter(
    (item) => item.action === "eligible" || item.action === "removed" || item.action === "error",
  );
  if (activeItems.length > 0) {
    lines.push("", "Targets:");
    for (const item of activeItems) {
      const branchLabel = item.branch ?? "(detached)";
      const method = item.merge_method ?? item.reason;
      const prSuffix = item.pr_number !== null ? ` PR#${item.pr_number}` : "";
      const nmSuffix = item.has_node_modules ? " [node_modules]" : "";
      const delSuffix = item.branch_deleted ? " (branch deleted)" : "";
      lines.push(
        `  - [${item.action}] ${item.path} | ${branchLabel} | ${method}${prSuffix}${nmSuffix}${delSuffix}`,
      );
    }
  }

  const skipCounts = new Map<string, number>();
  for (const item of report.items) {
    if (item.action === "skip") {
      skipCounts.set(item.reason, (skipCounts.get(item.reason) ?? 0) + 1);
    }
  }
  if (skipCounts.size > 0) {
    const summary = [...skipCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, count]) => `${reason}=${count}`)
      .join(", ");
    lines.push("", `Skipped breakdown: ${summary}`);
  }

  if (report.errors.length > 0) {
    lines.push("", "Errors:");
    for (const err of report.errors) lines.push(`  - ${err}`);
  }

  return lines.join("\n");
}

export interface ParsedCliArgs {
  readonly config: GcConfig;
  readonly json: boolean;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let repo = ".";
  let baseRef = DEFAULT_BASE_REF;
  let apply = false;
  let dryRun = false;
  let checkGh = true;
  let ghRepo: string | null = null;
  let minAgeHours = DEFAULT_MIN_AGE_HOURS;
  let includeEmptyDiff = false;
  let includeHarnessDirs = false;
  let reclaimSettledHarness = false;
  let harnessMinAgeHours = DEFAULT_HARNESS_MIN_AGE_HOURS;
  let includeDetached = true;
  let mergedPrOnly = false;
  let fetch = false;
  let json = false;
  const protectedBranches = new Set<string>(DEFAULT_PROTECTED_BRANCHES);

  const nextValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new WorktreeGcError(`missing value for ${flag}`);
    return value;
  };

  const parseNonEmptyNumber = (raw: string, flag: string): number => {
    const trimmed = raw.trim();
    if (!trimmed) throw new WorktreeGcError(`missing numeric value for ${flag}`);
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) throw new WorktreeGcError(`invalid numeric value for ${flag}`);
    return parsed;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--check-gh") {
      checkGh = true;
    } else if (arg === "--no-check-gh") {
      checkGh = false;
    } else if (arg === "--include-empty-diff") {
      includeEmptyDiff = true;
    } else if (arg === "--include-harness-dirs") {
      includeHarnessDirs = true;
    } else if (arg === "--reclaim-settled-harness") {
      reclaimSettledHarness = true;
    } else if (arg === "--include-detached") {
      includeDetached = true;
    } else if (arg === "--no-include-detached") {
      includeDetached = false;
    } else if (arg === "--merged-pr-only") {
      mergedPrOnly = true;
    } else if (arg === "--fetch") {
      fetch = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--repo") {
      repo = nextValue(i, arg);
      i++;
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--base-ref") {
      baseRef = nextValue(i, arg);
      i++;
    } else if (arg.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--gh-repo") {
      ghRepo = nextValue(i, arg);
      i++;
    } else if (arg.startsWith("--gh-repo=")) {
      ghRepo = arg.slice("--gh-repo=".length);
    } else if (arg === "--min-age-hours") {
      minAgeHours = parseNonEmptyNumber(nextValue(i, arg), arg);
      i++;
    } else if (arg.startsWith("--min-age-hours=")) {
      minAgeHours = parseNonEmptyNumber(arg.slice("--min-age-hours=".length), "--min-age-hours");
    } else if (arg === "--harness-min-age-hours") {
      harnessMinAgeHours = parseNonEmptyNumber(nextValue(i, arg), arg);
      i++;
    } else if (arg.startsWith("--harness-min-age-hours=")) {
      harnessMinAgeHours = parseNonEmptyNumber(
        arg.slice("--harness-min-age-hours=".length),
        "--harness-min-age-hours",
      );
    } else if (arg === "--protected-branch") {
      protectedBranches.add(nextValue(i, arg));
      i++;
    } else if (arg.startsWith("--protected-branch=")) {
      protectedBranches.add(arg.slice("--protected-branch=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run cloudflare/scripts/worktree-gc.ts [--dry-run|--apply] [--repo PATH] " +
          "[--base-ref origin/main] [--check-gh|--no-check-gh] [--gh-repo OWNER/REPO] " +
          "[--min-age-hours 24] [--include-empty-diff] [--include-harness-dirs] " +
          "[--reclaim-settled-harness] [--harness-min-age-hours 1] [--merged-pr-only] " +
          "[--protected-branch NAME] [--fetch] [--json]",
      );
      process.exit(0);
    } else {
      throw new WorktreeGcError(`unknown option: ${arg}`);
    }
  }

  if (dryRun && apply) {
    throw new WorktreeGcError("--dry-run and --apply are mutually exclusive");
  }

  return {
    config: {
      repo,
      baseRef,
      apply,
      checkGh,
      ghRepo,
      minAgeHours,
      includeEmptyDiff,
      includeHarnessDirs,
      reclaimSettledHarness,
      harnessMinAgeHours,
      includeDetached,
      mergedPrOnly,
      protectedBranches,
      fetch,
    },
    json,
  };
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`error: ${message}`);
    return 2;
  }

  try {
    const report = runWorktreeGc(parsed.config);
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatHumanReport(report));
    }
    return report.error_count > 0 ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      console.log(JSON.stringify({ schema_version: SCHEMA_VERSION, error: message }, null, 2));
    } else {
      console.error(`error: ${message}`);
    }
    return 1;
  }
}

if (import.meta.main) {
  process.exit(main());
}
