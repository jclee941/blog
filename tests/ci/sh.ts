import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const root = join(import.meta.dir, "../..");

export type Result = { readonly code: number; readonly out: string; readonly err: string };
type Options = { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> };

// The only module that starts processes or reads the host environment (lint
// blog/hermetic-test-process). A child gets the host's tool path and scratch directory and nothing
// else: HOME with its .gitconfig hooks, TF_*, KUBECONFIG, proxies and the .env that bun test loads
// stay behind, so no result depends on the machine. A test passes anything more through opts.env.
const HOST = ["PATH", "TMPDIR"] as const;

function hermetic(home: string): Record<string, string> {
  const host = HOST.flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return {
    ...Object.fromEntries(host),
    HOME: home,
    // bun test and the pods run in UTC; a child would otherwise take the machine's zone.
    TZ: "UTC",
    // No global or system git config (core.hooksPath, signing, fsmonitor). The identity sits at
    // command scope, below `git -c`, so a script's own user.name still names its commits.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "blog-test",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "blog-test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Starts a process in a hermetic env with a throwaway HOME, removed once the process exits. */
export function spawn(cmd: readonly string[], opts: Options = {}) {
  const home = mkdtempSync(join(tmpdir(), "blog-home-"));
  try {
    const proc = Bun.spawn([...cmd], {
      cwd: opts.cwd ?? root,
      env: { ...hermetic(home), ...opts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    void proc.exited.finally(() => rmSync(home, { recursive: true, force: true }));
    return proc;
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}

export async function sh(cmd: readonly string[], opts: Options = {}): Promise<Result> {
  const proc = spawn(cmd, opts);
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

/** sh() for a caller that must stay synchronous, such as a manifest rendered at module load. */
export function shSync(cmd: readonly string[], opts: Options = {}): Result {
  const home = mkdtempSync(join(tmpdir(), "blog-home-"));
  try {
    const proc = Bun.spawnSync([...cmd], {
      cwd: opts.cwd ?? root,
      env: { ...hermetic(home), ...opts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Runs a command that must succeed (test setup); throws with its stderr otherwise. */
export async function must(cmd: readonly string[], opts: Options = {}): Promise<string> {
  const r = await sh(cmd, opts);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out.trim();
}

/** The user's cache directory (XDG) for downloads worth keeping across runs and throwaway HOMEs. */
export function userCache(name: string): string {
  return join(process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), name);
}
