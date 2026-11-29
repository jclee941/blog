import { expect, onTestFinished, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { reportOutcome, reportRuns, summarizeRuns } from "../../automation/alerts";
import { settings } from "../../automation/config";
import { kstDay } from "../../automation/digest";
import { readRuns } from "../../automation/runlog";
import { fixture } from "./fixture";

const MessageSchema = z.strictObject({
  chat_id: z.string(),
  text: z.string(),
  disable_web_page_preview: z.literal(true),
  message_thread_id: z.number().optional(),
});

async function telegram(options: { files: boolean; status?: number }) {
  const root = await mkdtemp(join(tmpdir(), "blog-alerts-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const secrets = join(root, "telegram");
  await mkdir(secrets);
  if (options.files) {
    await writeFile(join(secrets, "TELEGRAM_BOT_TOKEN"), "fixture-token\n");
    await writeFile(join(secrets, "TELEGRAM_CHAT_ID"), "-100200\n");
    await writeFile(join(secrets, "TELEGRAM_THREAD_ID"), "7\n");
  }
  const messages: z.infer<typeof MessageSchema>[] = [];
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      messages.push(MessageSchema.parse(await req.json()));
      return Response.json({ ok: true }, { status: options.status ?? 200 });
    },
  });
  onTestFinished(() => void server.stop(true));
  const env = settings({
    BLOG_DATA_DIR: root,
    TELEGRAM_DIR: secrets,
    TELEGRAM_API_URL: server.url.href,
  });
  return { env, messages, paths, state: join(root, "alerts.json") };
}

test("an outage alerts once per code, stays quiet on repeats and alerts its recovery", async () => {
  const t = await telegram({ files: true });
  await reportOutcome("daily", { ok: true }, t.env);
  await reportOutcome(
    "daily",
    { ok: false, code: "http-network-or-redirect", detail: "host" },
    t.env,
  );
  await reportOutcome("daily", { ok: false, code: "http-network-or-redirect" }, t.env);
  await reportOutcome("daily", { ok: false, code: "storage-busy" }, t.env);
  await reportOutcome("digest", { ok: true }, t.env);
  expect(t.messages).toHaveLength(1);
  await reportOutcome("daily", { ok: false, code: "http-500" }, t.env);
  await reportOutcome("daily", { ok: true }, t.env);
  expect(t.messages.map((m) => [m.chat_id, m.message_thread_id])).toEqual([
    ["-100200", 7],
    ["-100200", 7],
    ["-100200", 7],
  ]);
  expect(
    t.messages.map((m) => ["http-network-or-redirect", "http-500"].find((c) => m.text.includes(c))),
  ).toEqual(["http-network-or-redirect", "http-500", "http-500"]);
  expect(t.messages[0]?.text).toContain("host");
  expect(new Set(t.paths)).toEqual(new Set(["/botfixture-token/sendMessage"]));
  expect(await Bun.file(t.state).json()).toEqual({});
});

test("a send Telegram refuses is not remembered, so the next run alerts again", async () => {
  const t = await telegram({ files: true, status: 500 });
  const failure = { ok: false, code: "http-network-or-redirect" } as const;
  const send = () =>
    reportOutcome("daily", failure, t.env).then(
      () => null,
      (e: unknown) => e,
    );
  expect([await send(), await send()]).toMatchObject([{ code: "http-500" }, { code: "http-500" }]);
  expect(t.messages).toHaveLength(2);
  expect(existsSync(t.state)).toBe(false);
});

function cli(command: string, env: object) {
  return Bun.spawn([process.execPath, "automation/cli.ts", command], {
    env: {
      ...process.env,
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)])),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
}

test("a daily run leaves a record that the runs command and the evening summary count", async () => {
  const t = await telegram({ files: true });
  const f = await fixture();
  const env = {
    ...f.env,
    TELEGRAM_DIR: t.env.TELEGRAM_DIR,
    TELEGRAM_API_URL: t.env.TELEGRAM_API_URL,
  };
  f.state.model = "rate";
  expect(await cli("daily", env).exited).toBe(1);
  f.state.model = "valid";
  expect(await cli("daily", env).exited).toBe(0);
  const runs = readRuns(f.env.BLOG_DATA_DIR);
  expect(runs.map((run) => [run.status, run.code, run.post])).toEqual([
    ["failed", "http-429", undefined],
    ["succeeded", undefined, f.wp.posts[0]?.id],
  ]);
  expect(runs[1]?.events.map((event) => [event.call, event.outcome])).toContainEqual([
    "article.md:draft",
    "ok",
  ]);
  const today = kstDay(runs[0]?.at ?? "");
  const child = Bun.spawn([process.execPath, "automation/cli.ts", "runs", today], {
    env: { ...process.env, BLOG_DATA_DIR: f.env.BLOG_DATA_DIR },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = z
    .object({ result: z.string() })
    .parse(JSON.parse(await new Response(child.stdout).text()));
  const summary = summarizeRuns(runs, today);
  expect(JSON.parse(printed.result)).toEqual(summary);
  expect(summary).toMatchObject({
    runs: 2,
    succeeded: 1,
    failed: 1,
    failures: { "http-429": 1 },
  });
  // The failed run alerted; the summary is one more message.
  const before = t.messages.length;
  await reportRuns(today, { ...t.env, BLOG_DATA_DIR: f.env.BLOG_DATA_DIR });
  await reportRuns("2000-01-01", { ...t.env, BLOG_DATA_DIR: f.env.BLOG_DATA_DIR });
  expect(t.messages).toHaveLength(before + 1);
});

test("a post written by a fallback because the gateway refused LLM_MODEL alerts once with the served ids", async () => {
  const t = await telegram({ files: true });
  const f = await fixture();
  f.state.unknownModels = [f.env.LLM_MODEL];
  f.state.servedModels = ["fixture-renamed", "fixture-fallback"];
  const env = {
    ...f.env,
    LLM_FALLBACK_MODEL: "fixture-fallback",
    TELEGRAM_DIR: t.env.TELEGRAM_DIR,
    TELEGRAM_API_URL: t.env.TELEGRAM_API_URL,
  };
  expect(await cli("daily", env).exited).toBe(0);
  // A replay of the succeeded key asks no model, so it neither repeats nor clears the alert.
  expect(await cli("daily", env).exited).toBe(0);
  expect(f.wp.posts).toHaveLength(1);
  expect(t.messages).toHaveLength(1);
  expect(t.messages[0]?.text).toContain("primary-model-http-400");
  expect(t.messages[0]?.text).toContain("fixture-renamed");
  // The next period's article needs a source revision no approved article has used.
  f.state.unknownModels = [];
  f.state.revision = "second";
  f.state.slug = "cron-concurrency-second";
  expect(await cli("daily", { ...env, PUBLISH_PERIOD: "hour" }).exited).toBe(0);
  expect(t.messages).toHaveLength(2);
  expect(await Bun.file(join(f.env.BLOG_DATA_DIR, "alerts.json")).json()).toEqual({});
});

test("without the Telegram Secret files nothing is sent or stored", async () => {
  const t = await telegram({ files: false });
  await reportOutcome("daily", { ok: false, code: "http-network-or-redirect" }, t.env);
  expect(t.messages).toHaveLength(0);
  expect(existsSync(t.state)).toBe(false);
});
