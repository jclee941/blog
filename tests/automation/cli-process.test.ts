import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnCli } from "./cli-process";
import { fixture } from "./fixture";

test("a .env in the CLI's working directory never reaches the worker", async () => {
  const f = await fixture();
  // The fixture's settings already beat a .env; what one could still add is a variable no test
  // sets, such as a proxy that Bun's fetch honors even for loopback. This one fails every request.
  const proxied: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      proxied.push(req.url);
      return new Response(null, { status: 502 });
    },
  });
  onTestFinished(() => void proxy.stop(true));
  const dir = await mkdtemp(join(tmpdir(), "blog-dotenv-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await Bun.write(
    join(dir, ".env"),
    [`HTTP_PROXY=${proxy.url.href}`, `http_proxy=${proxy.url.href}`, "LLM_API_KEY=dotenv-key"].join(
      "\n",
    ),
  );
  const child = spawnCli(["daily"], f.env, {}, dir);
  expect(await child.exited).toBe(0);
  expect(proxied).toEqual([]);
  expect(f.wp.posts).toHaveLength(1);
});
