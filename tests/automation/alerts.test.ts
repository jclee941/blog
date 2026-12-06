import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { reportOutcome, reportRuns, summarizeRuns } from "../../automation/alerts";
import { kstDay } from "../../automation/digest";
import { readRuns } from "../../automation/runlog";
import { fixture } from "./fixture";
import { slack } from "./slack-fixture";

test("an outage alerts once per code, stays quiet on repeats and alerts its recovery", async () => {
  const s = await slack({ files: true });
  await reportOutcome("daily", { ok: true }, s.env);
  await reportOutcome(
    "daily",
    { ok: false, code: "http-network-or-redirect", detail: "host <a&b>" },
    s.env,
  );
  await reportOutcome("daily", { ok: false, code: "http-network-or-redirect" }, s.env);
  await reportOutcome("daily", { ok: false, code: "storage-busy" }, s.env);
  await reportOutcome("digest", { ok: true }, s.env);
  expect(s.messages).toHaveLength(1);
  await reportOutcome("daily", { ok: false, code: "http-500" }, s.env);
  await reportOutcome("daily", { ok: true }, s.env);
  expect(s.messages.map((m) => [m.channel, m.thread_ts])).toEqual([
    ["C0123456789", "1700000000.000100"],
    ["C0123456789", "1700000000.000100"],
    ["C0123456789", "1700000000.000100"],
  ]);
  expect(s.authorizations).toEqual([
    "Bearer fixture-token",
    "Bearer fixture-token",
    "Bearer fixture-token",
  ]);
  expect(
    s.messages.map((m) => ["http-network-or-redirect", "http-500"].find((c) => m.text.includes(c))),
  ).toEqual(["http-network-or-redirect", "http-500", "http-500"]);
  const first = s.messages[0]?.text.split("\n") ?? [];
  expect(first[0]).toContain("정기 발행 실패");
  expect(first).toContain("원인  http-network-or-redirect");
  expect(first).toContain("host &lt;a&amp;b&gt;");
  expect(first.some((line) => line.startsWith("발생  "))).toBe(true);
  expect(s.messages[2]?.text).toContain("이전 오류  http-500");
  expect(new Set(s.paths)).toEqual(new Set(["/api/chat.postMessage"]));
  expect(await Bun.file(s.dailyState).json()).toBeNull();
});

test("overlapping daily and digest outages each report their own recovery once", async () => {
  const s = await slack({ files: true });
  const commands = ["daily", "digest"];
  await Promise.all(commands.map((name) => reportOutcome(name, { ok: false, code: name }, s.env)));
  for (let i = 0; i < 2; i++) {
    await Promise.all(commands.map((name) => reportOutcome(name, { ok: true }, s.env)));
  }
  expect(s.messages).toHaveLength(4);
  expect(
    s.messages
      .slice(2)
      .map(({ text }) => text.split("\n").at(-1) ?? "")
      .toSorted((a, b) => a.localeCompare(b)),
  ).toEqual(["이전 오류  daily", "이전 오류  digest"]);
});

test("outages from the shared legacy state recover once across command transitions", async () => {
  const s = await slack({ files: true });
  const prior = { code: "http-500", since: "2026-12-01 09:00 KST" };
  await Bun.write(
    join(s.env.BLOG_DATA_DIR, "alerts.json"),
    JSON.stringify({ daily: prior, digest: prior }),
  );
  await reportOutcome("daily", { ok: false, code: prior.code }, s.env);
  await reportOutcome("daily", { ok: true }, s.env);
  await reportOutcome("daily", { ok: true }, s.env);
  await reportOutcome("digest", { ok: true }, s.env);
  expect(s.messages).toHaveLength(2);
  expect(s.messages[0]?.text).toContain("정기 발행 복구");
  expect(s.messages[1]?.text).toContain("하루 정리 복구");
  expect(s.messages.every(({ text }) => text.includes(prior.since))).toBe(true);
});

test("a send Slack refuses is not remembered, so the next run alerts again", async () => {
  const s = await slack({ files: true, status: 500 });
  const failure = { ok: false, code: "http-network-or-redirect" } as const;
  const send = () =>
    reportOutcome("daily", failure, s.env).then(
      () => null,
      (e: unknown) => e,
    );
  expect([await send(), await send()]).toMatchObject([{ code: "http-500" }, { code: "http-500" }]);
  expect(s.messages).toHaveLength(2);
  expect(existsSync(s.dailyState)).toBe(false);
});

test("an HTTP 200 ok:false Slack reply throws slack-unconfirmed and does not record state", async () => {
  const s = await slack({ files: true, ok: false, error: "not_in_channel" });
  const error = await reportOutcome("daily", { ok: false, code: "http-500" }, s.env).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "slack-unconfirmed", transient: true });
  expect(s.messages).toHaveLength(1);
  expect(existsSync(s.dailyState)).toBe(false);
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
  const s = await slack({ files: true });
  const f = await fixture();
  f.state.imagesBeforeFailure = 1;
  const env = {
    ...f.env,
    SLACK_DIR: s.env.SLACK_DIR,
    SLACK_API_URL: s.env.SLACK_API_URL,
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
    imageFailures: [{ role: "body", stage: "generation", cause: "http-429", count: 1 }],
  });
  const saved = await Bun.file(join(f.env.BLOG_DATA_DIR, "runs.jsonl")).text();
  expect(saved).not.toContain('"articleId"');
  // The failed run alerted; the summary is one more message.
  const before = s.messages.length;
  await reportRuns(today, { ...s.env, BLOG_DATA_DIR: f.env.BLOG_DATA_DIR });
  await reportRuns("2000-01-01", { ...s.env, BLOG_DATA_DIR: f.env.BLOG_DATA_DIR });
  expect(s.messages).toHaveLength(before + 1);
  const message = s.messages.at(-1)?.text.split("\n") ?? [];
  expect(message).toContain("성공 1회 · 건너뜀 0회 · 실패 1회");
  expect(message).toContain("• http-429  1회");
  expect(message).toContain("이미지 실패 1건");
  expect(message).toContain("• 본문 이미지 1 생성 실패 1건 · HTTP 429");
});

test("a recovered image retry publishes normally and sends a clean evening digest", async () => {
  const f = await fixture();
  const s = await slack({ files: true });
  const env = {
    ...f.env,
    SLACK_DIR: s.env.SLACK_DIR,
    SLACK_API_URL: s.env.SLACK_API_URL,
  };
  f.state.imageTransientOnce = true;
  expect(await cli("daily", env).exited).toBe(0);
  expect(f.wp.media).toHaveLength(2);
  expect(s.messages).toHaveLength(0);
  expect(await cli("digest", env).exited).toBe(0);
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]?.text).toContain("성공 1회");
  expect(s.messages[0]?.text).not.toContain("이미지 실패");
});

test("old image warnings retain their stage and cause when the role was never stored", async () => {
  const s = await slack({ files: true });
  const day = "2026-11-30";
  const run = {
    at: day + "T02:00:00Z",
    command: "daily",
    status: "succeeded",
    ms: 10,
    events: [{ status: "warning", code: "article-image-upload-failed", cause: "http-503" }],
  };
  await Bun.write(
    join(s.env.BLOG_DATA_DIR, "runs.jsonl"),
    JSON.stringify(run) + "\n" + JSON.stringify(run),
  );
  await reportRuns(day, s.env);
  expect(s.messages[0]?.text).toContain("이미지 실패 2건");
  expect(s.messages[0]?.text).toContain("• 이미지(위치 미상) 업로드 실패 2건 · HTTP 503");
});

test("an image warning in a failed publish attempt does not mark the successful retry", async () => {
  const f = await fixture();
  f.wp.failMediaUpload = true;
  f.wp.loseNextCreateResponse = true;
  expect(await cli("daily", f.env).exited).toBe(1);
  f.wp.failMediaUpload = false;
  expect(await cli("daily", f.env).exited).toBe(0);
  expect(f.wp.media).toHaveLength(2);
  const runs = readRuns(f.env.BLOG_DATA_DIR);
  expect(runs[0]?.events).toContainEqual({
    status: "warning",
    code: "article-image-upload-failed",
    role: "featured",
    cause: "http-500",
  });
  expect(summarizeRuns(runs, kstDay(runs[0]?.at ?? ""))).toMatchObject({
    failed: 1,
    succeeded: 1,
    imageFailures: [],
  });
});

test("a post written by a fallback because the gateway refused LLM_MODEL alerts once with the served ids", async () => {
  const s = await slack({ files: true });
  const f = await fixture();
  f.state.unknownModels = [f.env.LLM_MODEL];
  f.state.servedModels = ["fixture-renamed", "fixture-fallback"];
  const env = {
    ...f.env,
    LLM_FALLBACK_MODEL: "fixture-fallback",
    SLACK_DIR: s.env.SLACK_DIR,
    SLACK_API_URL: s.env.SLACK_API_URL,
  };
  expect(await cli("daily", env).exited).toBe(0);
  // A replay of the succeeded key asks no model, so it neither repeats nor clears the alert.
  expect(await cli("daily", env).exited).toBe(0);
  expect(f.wp.posts).toHaveLength(1);
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]?.text).toContain("primary-model-http-400");
  expect(s.messages[0]?.text).toContain("fixture-renamed");
  // The next period's article needs a source revision no approved article has used.
  f.state.unknownModels = [];
  f.state.revision = "second";
  f.state.slug = "cron-concurrency-second";
  expect(await cli("daily", { ...env, PUBLISH_PERIOD: "hour" }).exited).toBe(0);
  expect(s.messages).toHaveLength(2);
  expect(await Bun.file(join(f.env.BLOG_DATA_DIR, "alerts-daily-model.json")).json()).toBeNull();
});

test("without the Slack Secret files nothing is sent or stored", async () => {
  const s = await slack({ files: false });
  await reportOutcome("daily", { ok: false, code: "http-network-or-redirect" }, s.env);
  expect(s.messages).toHaveLength(0);
  expect(existsSync(s.dailyState)).toBe(false);
});

test("without SLACK_THREAD_TS thread_ts is omitted and Korean, emoji, and special chars are escaped", async () => {
  const s = await slack({ files: true, thread: false });
  await reportOutcome(
    "daily",
    { ok: false, code: "http-502", detail: "한글 🚨 <script>&테스트>" },
    s.env,
  );
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toEqual({
    channel: "C0123456789",
    text: expect.stringContaining("한글 🚨 &lt;script&gt;&amp;테스트&gt;"),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  });
  expect("thread_ts" in (s.messages[0] ?? {})).toBe(false);
});
