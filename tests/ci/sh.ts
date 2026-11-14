import { join } from "node:path";

export const root = join(import.meta.dir, "../..");

export type Result = { readonly code: number; readonly out: string; readonly err: string };

export async function sh(
  cmd: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<Result> {
  const proc = Bun.spawn([...cmd], {
    cwd: opts.cwd ?? root,
    env: { ...process.env, ...opts.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

/** Runs a command that must succeed (test setup); throws with its stderr otherwise. */
export async function must(
  cmd: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<string> {
  const r = await sh(cmd, opts);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out.trim();
}
