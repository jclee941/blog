import { expect, test } from "bun:test";
import { z } from "zod";
import { ArticleSchema, BlogStore } from "../../src/core";
import { renderPost } from "../../automation/render";
import { run } from "../../automation/worker";
import { dailyId, dailyKey, fixture, swallow } from "./fixture";

test("daily CLI publishes one WordPress post with mapped terms, sources and replays on rerun", async () => {
  const f = await fixture();
  const child = Bun.spawn([process.execPath, "run", "job:daily"], {
    env: {
      ...process.env,
      ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const diagnostic = await new Response(child.stderr).text();
  expect({ code: await child.exited, failed: diagnostic.includes('"status":"failed"') }).toEqual({
    code: 0,
    failed: false,
  });
  const postId = z.object({ result: z.string() }).parse(JSON.parse(output)).result;
  expect(await run({ command: "daily" }, f.env)).toBe(postId);
  expect(f.state.generationCount).toBe(1);
  expect(f.wp.posts).toHaveLength(1);
  const [post] = f.wp.posts;
  const created = f.wp.tags.find((t) => t.name === "크론");
  expect({
    id: String(post?.id),
    slug: post?.slug,
    status: post?.status,
    title: post?.title,
    excerpt: post?.excerpt,
    categories: post?.categories,
    tags: post?.tags,
    date: post?.date_gmt?.length,
  }).toEqual({
    id: postId,
    slug: "cron-concurrency-guide",
    status: "publish",
    title: "자동화 실행 first",
    excerpt: "실제 출처를 바탕으로 예약 작업을 설명합니다.",
    categories: [7],
    tags: [3, created?.id ?? -1],
    date: 19,
  });
  expect(post?.content).toContain(
    `<h2>참고 자료</h2>\n<ul>\n<li><a href="${f.server.url}source" rel="noopener noreferrer">Fixture official source</a></li>`,
  );
  expect(post?.content).toContain("<h2>실행 정책</h2>");
  for (const internal of [dailyId(), f.env.LLM_MODEL, "article-v2"]) {
    expect(post?.content).not.toContain(internal);
  }
});

test("refresh updates the same post in place and keeps its slug", async () => {
  const f = await fixture();
  const postId = await run({ command: "daily" }, f.env);
  f.state.revision = "second";
  await run({ command: "refresh", articleId: dailyId(), key: "refresh-v2" }, f.env);
  expect(f.wp.posts.map((p) => [String(p.id), p.slug, p.title])).toEqual([
    [postId, "cron-concurrency-guide", "자동화 실행 second"],
  ]);
  expect(f.wp.posts[0]?.content).toContain("second 예약 작업");
});

test("a lost create response is adopted on retry even if a validated source goes offline", async () => {
  const f = await fixture();
  f.wp.loseNextCreateResponse = true;
  const error = await run({ command: "daily" }, f.env).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "http-500" });
  f.state.source = "redirect";
  const retried = await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => String(p.id))).toEqual([retried]);
  expect(f.state.generationCount).toBe(1);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", attempt: 2 });
});

test("a slug held by another author fails the job and leaves that post untouched", async () => {
  const f = await fixture();
  f.wp.posts.push({
    id: 5,
    slug: "cron-concurrency-guide",
    author: f.writerId + 1,
    title: "사람이 쓴 글",
    excerpt: "",
    content: "original",
    status: "publish",
    categories: [],
    tags: [],
    date_gmt: null,
  });
  await run({ command: "daily" }, f.env).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "failed",
    error: "wordpress-slug-conflict",
  });
  expect(f.wp.posts.map((p) => [p.id, p.content])).toEqual([[5, "original"]]);
});

test("rejected WordPress credentials fail the job instead of reporting success", async () => {
  const f = await fixture();
  f.wp.authorized = false;
  await run({ command: "daily" }, f.env).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "failed",
    error: "wordpress-auth-failed",
  });
  expect(f.wp.posts).toEqual([]);
});

test("failed refresh with unsafe Markdown leaves the published post unchanged", async () => {
  const f = await fixture();
  await run({ command: "daily" }, f.env);
  const before = f.wp.posts[0]?.content;
  f.state.markdown = "<script>run()</script>";
  await run({ command: "refresh", articleId: dailyId(), key: "unsafe-refresh" }, f.env).catch(
    swallow,
  );
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get("unsafe-refresh")?.error).toBe("unsafe-markdown");
  expect(f.wp.posts.map((p) => p.content)).toEqual([before ?? ""]);
});

test("transient generation failure retries the same job rather than succeeding without content", async () => {
  const f = await fixture();
  f.state.model = "rate";
  await run({ command: "daily" }, f.env).catch(swallow);
  f.state.model = "valid";
  await run({ command: "daily" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({ attempt: 2, status: "succeeded" });
  expect(f.wp.posts).toHaveLength(1);
});

test("refresh retry reuses its generated draft after a transient link-check failure", async () => {
  const f = await fixture();
  await run({ command: "daily" }, f.env);
  f.state.revision = "second";
  f.state.source = "rate-after-refresh";
  await run({ command: "refresh", articleId: dailyId(), key: "refresh-retry" }, f.env).catch(
    swallow,
  );
  f.state.source = "valid";
  await run({ command: "refresh", articleId: dailyId(), key: "refresh-retry" }, f.env);
  expect(f.state.generationCount).toBe(2);
  expect(f.wp.posts.map((p) => p.title)).toEqual(["자동화 실행 second"]);
});

test("an over-long description is cut at a sentence end, else a space, within 155 characters", () => {
  const hash = "a".repeat(64);
  const article = (description: string) =>
    ArticleSchema.parse({
      id: "cut-1",
      slug: "excerpt-cut",
      title: "발췌 절단",
      description,
      category: "tech",
      tags: ["절단"],
      language: "ko",
      publishedAt: "2026-11-19T00:00:00.000Z",
      updatedAt: "2026-11-19T00:00:00.000Z",
      markdown: "본문",
      sources: [
        {
          sourceId: hash,
          url: "https://example.com/a",
          title: "출처",
          fetchedAt: "2026-11-19T00:00:00.000Z",
          contentHash: hash,
        },
      ],
      evidence: [{ sourceId: hash, quote: "본문" }],
      generation: { model: "m", promptVersion: "p", generatedAt: "2026-11-19T00:00:00.000Z" },
    });
  const sentence = `${"가".repeat(100)}했다.`;
  const bySentence = renderPost(article(`${sentence} ${"나".repeat(80)}`)).excerpt;
  expect(bySentence).toBe(sentence);
  const bySpace = renderPost(article(`${"가".repeat(100)} ${"나".repeat(80)}`)).excerpt;
  expect(bySpace).toBe("가".repeat(100));
  const short = "짧은 설명입니다.";
  expect(renderPost(article(short)).excerpt).toBe(short);
});
