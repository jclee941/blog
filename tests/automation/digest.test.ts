import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { rememberTrend } from "../../automation/trends";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

const env = (f: Awaited<ReturnType<typeof fixture>>) => ({
  ...f.env,
  PUBLISH_PERIOD: "hour" as const,
});

/** One scheduled hourly post per UTC instant, each from a new source revision. */
async function publishAt(
  f: Awaited<ReturnType<typeof fixture>>,
  posts: readonly (readonly [string, string])[],
) {
  onTestFinished(() => setSystemTime());
  for (const [i, [instant, category]] of posts.entries()) {
    setSystemTime(new Date(instant));
    f.state.revision = `revision-${i}`;
    f.state.slug = `hourly-guide-${i}`;
    f.state.sourceCategory = category;
    await run({ command: "daily" }, env(f));
  }
}

test("the digest lists the Korean day's posts by category with links, cover and no model call", async () => {
  const f = await fixture();
  // 14:10, 15:10, 16:10 KST on 11-17, and 00:10 KST on 11-18 (still 11-17 in UTC).
  await publishAt(f, [
    ["2026-11-17T05:10:00Z", "tech"],
    ["2026-11-17T06:10:00Z", "economy"],
    ["2026-11-17T07:10:00Z", "economy"],
    ["2026-11-17T15:10:00Z", "economy"],
  ]);
  const hourly = f.wp.posts.slice();
  const generations = f.state.generationCount;
  // Search counts of the trend each post explained; the 11-18 post's larger count is another day.
  {
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    const lease = store.acquire("digest-test");
    const context = { store, lease, env: env(f), signal: new AbortController().signal };
    const articles = store.content
      .listApproved()
      .toSorted((a, b) => a.publishedAt.localeCompare(b.publishedAt));
    for (const [i, article] of articles.entries()) {
      const traffic = [200, 50, 5000, 9000][i] ?? null;
      const sources = [
        { url: `https://news.example/${i}`, title: "뉴스", format: "news" as const },
      ];
      rememberTrend(context, { keyword: `검색어 ${i}`, traffic, config: { sources } }, article.id);
    }
    store.release(lease);
  }
  setSystemTime(new Date("2026-11-17T12:30:00Z"));
  const id = await run({ command: "digest", day: "2026-11-17" }, env(f));

  const digest = f.wp.posts.find((p) => String(p.id) === id);
  const category = f.wp.categories.find((c) => c.slug === "digest");
  expect(category?.name).toBe("하루 정리");
  expect(digest).toMatchObject({
    slug: "digest-2026-11-17",
    title: "오늘의 온도 하루 정리 - 11월 17일",
    categories: [category?.id ?? -1],
    tags: [],
    featured_media: hourly[2]?.featured_media ?? -1,
  });
  const content = digest?.content ?? "";
  const link = (i: number) => `${f.server.url}${hourly[i]?.slug}/`;
  expect([...content.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1])).toEqual([
    "오늘 가장 많이 찾은 소식",
    "경제",
    "IT·과학",
  ]);
  expect([...content.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([
    link(2),
    link(0),
    link(1),
    link(1),
    link(2),
    // Root-relative: WP_BASE_URL is the in-cluster address, not the public one.
    "/category/economy/",
    link(0),
    "/category/tech/",
    "/subscribe/",
  ]);
  expect(content).toContain("경제 글 더 보기</a>");
  expect(content).toContain("실제 출처를 바탕으로 예약 작업을 설명합니다.");
  expect(f.state.generationCount).toBe(generations);

  // The digest is not an article: the hourly limit and source reuse see only real articles.
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved()).toHaveLength(4);
  expect(store.jobs.get("digest:2026-11-17")?.result).toBe(id);
});

test("a succeeded digest day replays its post id without touching WordPress again", async () => {
  const f = await fixture();
  await publishAt(f, [
    ["2026-11-17T01:10:00Z", "economy"],
    ["2026-11-17T02:10:00Z", "sports"],
    ["2026-11-17T03:10:00Z", "life"],
  ]);
  setSystemTime(new Date("2026-11-17T12:30:00Z"));
  const first = await run({ command: "digest" }, env(f));
  const posts = f.wp.posts.length;
  f.wp.authorized = false;
  expect(await run({ command: "digest" }, env(f))).toBe(first);
  expect(f.wp.posts).toHaveLength(posts);
});

test("a day with fewer than three published articles is skipped without a post", async () => {
  const f = await fixture();
  await publishAt(f, [
    ["2026-11-17T01:10:00Z", "economy"],
    ["2026-11-17T02:10:00Z", "tech"],
  ]);
  setSystemTime(new Date("2026-11-17T12:30:00Z"));
  const result = await run({ command: "digest" }, env(f));
  expect(JSON.parse(result)).toEqual({ status: "skipped", code: "too-few-articles", articles: 2 });
  expect(f.wp.posts).toHaveLength(2);
  expect(f.wp.categories.some((c) => c.slug === "digest")).toBe(false);
});
