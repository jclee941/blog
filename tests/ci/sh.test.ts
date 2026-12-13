import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { must } from "./sh";

const ResultSchema = z.strictObject({ code: z.number(), out: z.string(), err: z.string() });

let tmp = "";
let machine: Record<string, string> = {};
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "blog-hostile-"));
  // A developer machine at its worst: global hooks that refuse every commit and push and replace a
  // repository's own hooks, named both by GIT_CONFIG_GLOBAL and ~/.gitconfig, and a .env that bun
  // loads into the parent as bun test does.
  const hooks = join(tmp, "hooks");
  mkdirSync(hooks);
  for (const hook of ["pre-commit", "prepare-commit-msg", "commit-msg", "pre-push"]) {
    writeFileSync(join(hooks, hook), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  const home = join(tmp, "home");
  mkdirSync(home);
  const config = `[core]\n\thooksPath = ${hooks}\n`;
  writeFileSync(join(tmp, "gitconfig"), config);
  writeFileSync(join(home, ".gitconfig"), config);
  writeFileSync(
    join(tmp, ".env"),
    [
      `GIT_DIR=${join(tmp, "elsewhere")}`,
      `KUBECONFIG=${join(tmp, "kubeconfig")}`,
      "TF_VAR_hostname=other.jclee.me",
      "https_proxy=http://127.0.0.1:9",
      "",
    ].join("\n"),
  );
  machine = { HOME: home, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig"), TMPDIR: tmpdir() };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** sh(cmd) in cwd, called by a parent process that carries the hostile machine's environment. */
async function hostile(cwd: string, ...cmd: string[]) {
  const relay = [process.execPath, join(import.meta.dir, "sh-relay.ts"), cwd, ...cmd];
  return ResultSchema.parse(JSON.parse(await must(relay, { cwd: tmp, env: machine })));
}

test("git in a fixture repository runs without the developer's config and hooks", async () => {
  const origin = join(tmp, "origin.git");
  const work = join(tmp, "work");
  const git = async (cwd: string, ...args: string[]) => {
    const r = await hostile(cwd, "git", ...args);
    expect(r.code, r.err).toBe(0);
    return r.out;
  };
  await git(tmp, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  await git(tmp, "clone", "--quiet", origin, work);
  writeFileSync(join(work, "file"), "x\n");
  await git(work, "add", "file");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  // The repository's own hook decides: a global core.hooksPath would hide it and accept the push.
  writeFileSync(join(origin, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "refused");
  expect((await hostile(work, "git", "push", "--quiet", "origin", "HEAD:main")).code).toBe(1);
  // Only the repository's config and the helper's own settings (identity) are in effect.
  const origins = (await git(work, "config", "--list", "--show-origin"))
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[0]);
  expect(new Set(origins)).toEqual(new Set(["file:.git/config", "command line:"]));
  expect(await git(work, "log", "-1", "--format=%an <%ae>")).toBe(
    "blog-test <blog-test@example.invalid>\n",
  );
});

test("a spawned process sees only PATH, TMPDIR and the fixed settings", async () => {
  const r = await hostile(tmp, "env");
  const env = new Map(
    r.out
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  expect([...env.keys()].toSorted()).toEqual([
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_KEY_1",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_VALUE_1",
    "GIT_TERMINAL_PROMPT",
    "HOME",
    "PATH",
    "TMPDIR",
    "TZ",
  ]);
  expect(env.get("GIT_CONFIG_GLOBAL")).toBe("/dev/null");
  expect(env.get("TMPDIR")).toBe(machine["TMPDIR"]);
  // A fresh HOME, removed once the process exits.
  const home = env.get("HOME") ?? "";
  expect(home).not.toBe(machine["HOME"]);
  expect(home.startsWith(join(tmpdir(), "blog-home-"))).toBe(true);
  expect(existsSync(home)).toBe(false);
});
