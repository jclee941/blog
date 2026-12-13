import { join } from "node:path";
import type { Settings } from "../../automation/config";
import { root, spawn } from "../ci/sh";

/**
 * Starts the worker CLI as the CronJobs do (`bun automation/cli.ts <command>`) in the hermetic env
 * of tests/ci/sh.ts, with every fixture setting plus the test's overrides: a key the test leaves
 * out keeps the fixture's value, never the developer's shell. --no-env-file keeps a .env in the
 * working directory from adding variables no setting covers, such as a proxy.
 */
export function spawnCli(
  args: readonly string[],
  env: Settings,
  overrides: Readonly<Record<string, string>> = {},
  cwd = root,
) {
  const settings = Object.entries(env).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, String(value)] as const],
  );
  return spawn([process.execPath, "--no-env-file", join(root, "automation/cli.ts"), ...args], {
    cwd,
    env: { ...Object.fromEntries(settings), ...overrides },
  });
}
