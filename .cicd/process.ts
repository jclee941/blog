export type Captured = Readonly<{ out: string; code: number }>;

/** Run a child with piped output (stderr is drained and withheld) and a process deadline. */
export async function capture(
  args: readonly string[],
  options: Readonly<{
    timeout: number;
    stdin?: string;
    env?: Readonly<Record<string, string | undefined>>;
  }>,
): Promise<Captured> {
  const child = Bun.spawn([...args], {
    env: options.env ?? process.env,
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeout,
  });
  if (options.stdin !== undefined && child.stdin) {
    await child.stdin.write(options.stdin);
    await child.stdin.end();
  }
  const [out, , code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, code };
}
