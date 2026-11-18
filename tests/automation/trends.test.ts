import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { run } from "../../automation/worker";
import { dailyKey, fixture, swallow } from "./fixture";

type FeedTrend = { readonly keyword: string; readonly traffic: string; readonly news: string[] };

const article = (topic: string) =>
  `<html><body><nav><p>메뉴</p></nav><article><h1>${topic}</h1>${`<p>${topic}에 관한 기사 본문 문단입니다. 관련 내용과 배경을 설명합니다.</p>`.repeat(8)}</article></body></html>`;

// Highest traffic first: denied by the shipped deny-list, denied by the model, only one usable
// news page, then the two trends with enough sources.
const TRENDS: readonly FeedTrend[] = [
  { keyword: "대통령 선거 토론", traffic: "5,000+", news: ["e1", "e2"] },
  { keyword: "인기 드라마", traffic: "2K+", news: ["d1", "d2"] },
  { keyword: "신형 스마트폰", traffic: "1000+", news: ["s1", "s2", "s3"] },
  { keyword: "가을 단풍 명소", traffic: "500+", news: ["a1", "a2"] },
  { keyword: "프로농구 개막", traffic: "200+", news: ["b1", "b2"] },
];

async function trendsFixture() {
  const f = await fixture();
  const url = (path: string) => `${f.server.url}news/${path}`;
  f.state.feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0"><channel><title>Daily Search Trends</title>
${TRENDS.map(
  (t) => `<item><title>${t.keyword}</title><ht:approx_traffic>${t.traffic}</ht:approx_traffic>
${t.news.map((n) => `<ht:news_item><ht:news_item_title>${t.keyword} 소식 ${n}</ht:news_item_title><ht:news_item_snippet/><ht:news_item_url>${url(n)}</ht:news_item_url><ht:news_item_source>뉴스</ht:news_item_source></ht:news_item>`).join("")}</item>`,
).join("\n")}
</channel></rss>`;
  f.state.news = Object.fromEntries(
    TRENDS.flatMap((t) => t.news.map((n) => [n, article(t.keyword)])),
  );
  f.state.news["s2"] = 404;
  f.state.news["s3"] = "<html><body><p>짧은 안내</p></body></html>";
  f.state.modelDeny = ["인기 드라마"];
  return { ...f, env: { ...f.env, TOPIC_MODE: "trends" as const }, url };
}

const references = (content: string | undefined) =>
  [...((content ?? "").split("<h2>참고 자료</h2>")[1]?.matchAll(/href="([^"]+)"/g) ?? [])].map(
    (m) => m[1],
  );

test("trends daily posts the top safe, sourced trend in its classified category with news references", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  const category = f.wp.categories.find((c) => c.slug === "life");
  expect(category?.name).toBe("생활·문화");
  expect(
    f.wp.posts.map((p) => ({ categories: p.categories, references: references(p.content) })),
  ).toEqual([{ categories: [category?.id ?? -1], references: [f.url("a1"), f.url("a2")] }]);
});

test("a source the model leaves out as an unrelated story is not cited or referenced", async () => {
  const f = await trendsFixture();
  f.state.dropSources = 1;
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("a1")]]);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [stored] = store.content.listApproved();
  expect(stored?.sources.map((s) => s.url)).toEqual([f.url("a1")]);
  expect(stored?.evidence.map((e) => e.sourceId)).toEqual(stored?.sources.map((s) => s.sourceId));
});

test("refresh reclassifies an existing trend post into the generated topic category", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  const legacy = { id: 77, slug: "trends", name: "트렌드" };
  f.wp.categories.push(legacy);
  const post = f.wp.posts[0];
  if (!post) throw new Error("fixture post missing");
  post.categories = [legacy.id];
  f.state.trendCategory = "tech";
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [stored] = store.content.listApproved();
  if (!stored) throw new Error("fixture article missing");
  await run({ command: "refresh", articleId: stored.id, key: "recategorize" }, f.env);
  expect(f.wp.posts.map((p) => p.categories)).toEqual([
    [f.wp.categories.find((c) => c.slug === "tech")?.id ?? -1],
  ]);
  expect(f.wp.categories).toContainEqual(legacy);
});

test("a trend generation outside the topic category allow-list is rejected", async () => {
  const f = await trendsFixture();
  f.state.trendCategory = "automation";
  await run({ command: "daily" }, f.env).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())?.error).toBe("invalid-external-data");
  expect(f.wp.posts).toEqual([]);
});

test("a trend whose article stays short after expansion is rejected and the next trend is posted", async () => {
  const f = await trendsFixture();
  f.state.shortTrends = ["가을 단풍 명소"];
  f.state.expandedRepeats = 20;
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: 300 });
  expect({
    references: f.wp.posts.map((p) => references(p.content)),
    generations: f.state.generationCount,
    expansions: f.state.expansions,
  }).toEqual({ references: [[f.url("b1"), f.url("b2")]], generations: 4, expansions: 2 });
});

test("missing intro and section links are repaired before the trend post publishes", async () => {
  const f = await trendsFixture();
  f.state.missingSectionLinks = true;
  f.state.dropSources = 1;
  f.state.model = "linkified";
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("a1")]]);
  const body = f.wp.posts[0]?.content?.split("<h2>참고 자료</h2>")[0] ?? "";
  expect([...body.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([
    f.url("a1"),
    f.url("a1"),
    f.url("a1"),
  ]);
  expect(f.state.generationCount).toBe(2);
});

test("a trend still missing links after repair is rejected and the next trend publishes", async () => {
  const f = await trendsFixture();
  f.state.missingSectionLinks = true;
  f.state.unlinkedTrends = ["가을 단풍 명소"];
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("b1"), f.url("b2")]]);
  expect(f.state.generationCount).toBe(4);
});

test("a retried trends daily reuses its chosen trend and posts once", async () => {
  const f = await trendsFixture();
  f.wp.loseNextCreateResponse = true;
  await run({ command: "daily" }, f.env).catch(swallow);
  f.state.feed = f.state.feed.replace("가을 단풍 명소", "다른 주제");
  const postId = await run({ command: "daily" }, f.env);
  expect(await run({ command: "daily" }, f.env)).toBe(postId);
  expect({
    posts: f.wp.posts.map((p) => [String(p.id), references(p.content)]),
    classifications: f.state.classifyCount,
    generations: f.state.generationCount,
  }).toEqual({
    posts: [[postId, [f.url("a1"), f.url("a2")]]],
    classifications: 1,
    generations: 1,
  });
});

test("the next day's trends daily skips the trend already covered", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date(Date.now() + 86_400_000));
  f.state.slug = "pro-basketball-season";
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([
    [f.url("a1"), f.url("a2")],
    [f.url("b1"), f.url("b2")],
  ]);
});

test("permanent source failures without two fetchable pages give a replayable no-op", async () => {
  const f = await trendsFixture();
  f.state.news["a2"] = 404;
  f.state.news["b1"] = 403;
  const result = await run({ command: "daily" }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [
      { keyword: "신형 스마트폰", code: "source-without-article-text" },
      { keyword: "가을 단풍 명소", code: "http-404" },
      { keyword: "프로농구 개막", code: "http-403" },
    ],
  });
  expect(await run({ command: "daily" }, f.env)).toBe(result);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect({
    job: store.jobs.get(dailyKey())?.status,
    generations: f.state.generationCount,
    posts: f.wp.posts.length,
  }).toEqual({ job: "succeeded", generations: 0, posts: 0 });
});

test("hourly runs skip covered topics and succeed without a post when eligible trends run out", async () => {
  const f = await trendsFixture();
  const env = { ...f.env, PUBLISH_PERIOD: "hour" as const };
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-17T05:10:00Z"));
  await run({ command: "daily" }, env);
  setSystemTime(new Date("2026-11-17T06:10:00Z"));
  f.state.slug = "pro-basketball-hourly";
  await run({ command: "daily" }, env);
  setSystemTime(new Date("2026-11-17T07:10:00Z"));
  const result = await run({ command: "daily" }, env);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [{ keyword: "신형 스마트폰", code: "source-without-article-text" }],
  });
  expect(store.jobs.get("daily:2026-11-17T07")).toMatchObject({
    status: "succeeded",
    result,
    error: null,
  });
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([
    [f.url("a1"), f.url("a2")],
    [f.url("b1"), f.url("b2")],
  ]);
});

test("a new trend that reuses already published source revisions is skipped cleanly", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  f.state.feed = f.state.feed.replaceAll("가을 단풍 명소", "가을 여행 안내");
  f.state.news["b1"] = 404;
  const result = await run({ command: "daily", key: "shared-news", forceNew: true }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [
      { keyword: "신형 스마트폰", code: "source-without-article-text" },
      { keyword: "가을 여행 안내", code: "no-new-source-revisions" },
      { keyword: "프로농구 개막", code: "http-404" },
    ],
  });
  expect({ posts: f.wp.posts.length, generations: f.state.generationCount }).toEqual({
    posts: 1,
    generations: 1,
  });
});

test("an operator key with --force-new writes a new trend post after today's post exists", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  f.state.slug = "pro-basketball-season";
  await run({ command: "daily", key: "operator-first-run", forceNew: true }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([
    [f.url("a1"), f.url("a2")],
    [f.url("b1"), f.url("b2")],
  ]);
});

test("a second daily run on the same day writes no second post, with or without an operator key", async () => {
  const f = await trendsFixture();
  const postId = await run({ command: "daily" }, f.env);
  f.state.slug = "pro-basketball-season";
  expect(await run({ command: "daily" }, f.env)).toBe(postId);
  const operator = await run({ command: "daily", key: "operator-no-force" }, f.env).catch(
    (error: unknown) => error,
  );
  expect(operator).toMatchObject({ code: "daily-limit-reached" });
  expect({ posts: f.wp.posts.length, generations: f.state.generationCount }).toEqual({
    posts: 1,
    generations: 1,
  });
});

test("a publisher that may not create the topic category fails as forbidden, not as bad credentials", async () => {
  const f = await trendsFixture();
  f.wp.forbidCategoryCreate = true;
  await run({ command: "daily" }, f.env).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "failed",
    error: "wordpress-forbidden",
  });
  expect(f.wp.posts).toEqual([]);
});
