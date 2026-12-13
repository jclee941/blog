import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { z } from "zod";
import { BlogStore } from "../../src/core";
import { settings } from "../../automation/config";
import { run } from "../../automation/worker";
import { spawnCli } from "./cli-process";
import { fixture, REQUIRED_ENV } from "./fixture";

test("scheduled runs in different UTC hours publish distinct articles", async () => {
  const f = await fixture();
  const env = { ...f.env, PUBLISH_PERIOD: "hour" as const };
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-17T05:10:00Z"));
  const first = await run({ command: "daily" }, env);
  setSystemTime(new Date("2026-11-17T06:10:00Z"));
  f.state.revision = "second";
  f.state.slug = "second-hour-guide";
  const second = await run({ command: "daily" }, env);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(
    store.content
      .listApproved()
      .map((a) => String(a.id))
      .toSorted(),
  ).toEqual(["daily-2026-11-17-05", "daily-2026-11-17-06"]);
  expect([
    store.jobs.get("daily:2026-11-17T05")?.result,
    store.jobs.get("daily:2026-11-17T06")?.result,
  ]).toEqual([first, second]);
  expect(f.wp.posts.map((p) => String(p.id))).toEqual([first, second]);
});

test("scheduled runs in the same UTC hour replay without generation or uploads", async () => {
  const f = await fixture();
  const env = { ...f.env, PUBLISH_PERIOD: "hour" as const };
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-17T05:10:00Z"));
  const first = await run({ command: "daily" }, env);
  setSystemTime(new Date("2026-11-17T05:59:00Z"));
  f.state.model = "rate";
  expect(await run({ command: "daily" }, env)).toBe(first);
  expect({
    posts: f.wp.posts.length,
    generations: f.state.generationCount,
    media: f.wp.media.length,
  }).toEqual({ posts: 1, generations: 1, media: 2 });
});

test("day mode keeps the daily key and article identity across hours", async () => {
  const f = await fixture();
  const env = { ...f.env, PUBLISH_PERIOD: "day" as const };
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-17T05:10:00Z"));
  const first = await run({ command: "daily" }, env);
  setSystemTime(new Date("2026-11-17T06:10:00Z"));
  expect(await run({ command: "daily" }, env)).toBe(first);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(store.jobs.get("daily:2026-11-17")).toMatchObject({
    status: "succeeded",
    result: first,
    attempt: 1,
  });
  expect(store.content.listApproved().map((a) => String(a.id))).toEqual(["daily-2026-11-17"]);
  expect(f.wp.posts).toHaveLength(1);
});

test("day mode keys runs by Korean calendar day across the 07:10 KST slot and daytime retries", async () => {
  const f = await fixture();
  const env = { ...f.env, PUBLISH_PERIOD: "day" as const };
  onTestFinished(() => setSystemTime());
  // 2026-11-17 07:10 KST (UTC 22:10 on 2026-11-16): publishes daily:2026-11-17.
  setSystemTime(new Date("2026-11-16T22:10:00.000Z"));
  const first = await run({ command: "daily" }, env);
  // 2026-11-17 08:30 KST (same KST day, before 09:00 KST): replays the same run.
  setSystemTime(new Date("2026-11-16T23:30:00.000Z"));
  expect(await run({ command: "daily" }, env)).toBe(first);
  // 2026-11-17 10:00 KST (next UTC date 2026-11-17T01:00Z, still same KST day): still replays
  // and enforces the daily limit against the KST-day post.
  setSystemTime(new Date("2026-11-17T01:00:00.000Z"));
  expect(await run({ command: "daily" }, env)).toBe(first);
  const limited = await run({ command: "daily", key: "daytime-op" }, env).then(
    () => null,
    (error: unknown) => error,
  );
  expect(limited).toMatchObject({ code: "daily-limit-reached" });
  // 2026-11-18 07:10 KST (next KST day): publishes a distinct article daily-2026-11-18.
  setSystemTime(new Date("2026-11-17T22:10:00.000Z"));
  f.state.revision = "next-kst-day";
  f.state.slug = "next-kst-day-guide";
  const second = await run({ command: "daily" }, env);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(
    store.content
      .listApproved()
      .map((a) => String(a.id))
      .toSorted(),
  ).toEqual(["daily-2026-11-17", "daily-2026-11-18"]);
  expect([
    store.jobs.get("daily:2026-11-17")?.result,
    store.jobs.get("daily:2026-11-18")?.result,
  ]).toEqual([first, second]);
  expect(f.wp.posts).toHaveLength(2);
});

test("hourly operator limits reset next hour and --force-new bypasses only the period limit", async () => {
  const f = await fixture();
  const env = { ...f.env, PUBLISH_PERIOD: "hour" as const };
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-17T05:10:00Z"));
  await run({ command: "daily" }, env);
  const limited = await run({ command: "daily", key: "limited" }, env).then(
    () => null,
    (error: unknown) => error,
  );
  expect(limited).toMatchObject({ code: "daily-limit-reached" });
  f.state.revision = "forced";
  f.state.slug = "forced-hour-guide";
  await run({ command: "daily", key: "forced", forceNew: true }, env);
  setSystemTime(new Date("2026-11-17T06:10:00Z"));
  f.state.revision = "next";
  f.state.slug = "next-hour-guide";
  await run({ command: "daily", key: "next-hour" }, env);
  expect(f.wp.posts.map((p) => p.slug)).toEqual([
    "cron-concurrency-guide",
    "forced-hour-guide",
    "next-hour-guide",
  ]);
  const disabled = await run(
    { command: "daily", key: "disabled", forceNew: true },
    { ...env, MAX_NEW_ARTICLES: 0 },
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(disabled).toMatchObject({ code: "new-articles-disabled" });
});

test("unknown publication periods fail the environment boundary", () => {
  expect(() => settings({ ...REQUIRED_ENV, PUBLISH_PERIOD: "minute" })).toThrow(z.ZodError);
});

test("an empty trend feed exits the daily CLI successfully with a clear skipped result", async () => {
  const f = await fixture();
  f.state.feed = "<rss><channel><title>검색 동향</title></channel></rss>";
  const child = spawnCli(["daily"], f.env, { TOPIC_MODE: "trends", PUBLISH_PERIOD: "hour" });
  const output = await new Response(child.stdout).text();
  const diagnostic = await new Response(child.stderr).text();
  expect({ exitCode: await child.exited, diagnostic }).toEqual({ exitCode: 0, diagnostic: "" });
  const status = z
    .strictObject({
      status: z.literal("succeeded"),
      command: z.literal("daily"),
      result: z.string(),
    })
    .parse(JSON.parse(output));
  expect(JSON.parse(status.result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect(f.wp.posts).toEqual([]);
});
