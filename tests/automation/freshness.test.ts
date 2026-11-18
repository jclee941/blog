import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

const NOW = "2026-11-17T09:30:00.000Z";
const FRESH = "2026-11-16T10:00:00+09:00";
const NORMALIZED = "2026-11-16T01:00:00.000Z";
const page = (metadata: string) =>
  `<html><head>${metadata}</head><body><article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article></body></html>`;

async function newsFixture(metadata: string) {
  const f = await fixture();
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date(NOW));
  f.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel>${[
    ["가을 단풍", "1000", "a"],
    ["프로농구 개막", "500", "b"],
  ]
    .map(
      ([keyword, traffic, prefix]) =>
        `<item><title>${keyword}</title><ht:approx_traffic>${traffic}+</ht:approx_traffic>${[1, 2].map((i) => `<ht:news_item><ht:news_item_title>${keyword} 소식</ht:news_item_title><ht:news_item_url>${f.server.url}news/${prefix}${i}</ht:news_item_url></ht:news_item>`).join("")}</item>`,
    )
    .join("")}</channel></rss>`;
  f.state.news = { a1: page(metadata), a2: page(""), b1: page(""), b2: page("") };
  return { ...f, env: { ...f.env, TOPIC_MODE: "trends" as const } };
}

test.each([
  [72, "2026-11-14T18:29:00+09:00", "b"],
  [24, FRESH, "b"],
  [72, "2026-11-14T18:30:00+09:00", "a"],
] as const)(
  "news selection honors the %s hour publication cutoff (%s)",
  async (hours, date, chosen) => {
    const f = await newsFixture(`<meta property="article:published_time" content="${date}">`);
    await run({ command: "daily" }, hours === 72 ? f.env : { ...f.env, NEWS_MAX_AGE_HOURS: hours });
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
      `${f.server.url}news/${chosen}1`,
      `${f.server.url}news/${chosen}2`,
    ]);
    expect(f.wp.posts).toHaveLength(1);
  },
);

test("generation receives the current date and time in Seoul across the UTC date boundary", async () => {
  const f = await newsFixture("");
  setSystemTime(new Date("2026-11-17T23:30:00.000Z"));
  await run({ command: "daily" }, f.env);
  expect(f.state.today).toBe("2026-11-18 08:30 KST");
});

test("a stale citation discovered during validation allows the next candidate to publish", async () => {
  const f = await newsFixture(`<meta property="article:published_time" content="${FRESH}">`);
  await run({ command: "daily" }, { ...f.env, SOURCE_MAX_AGE_HOURS: 24 });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(f.state.generationCount).toBe(2);
  expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
    `${f.server.url}news/b1`,
    `${f.server.url}news/b2`,
  ]);
});

test.each([
  [`<meta property="article:published_time" content="${FRESH}">`, NORMALIZED],
  [`<meta name="pubdate" content="${FRESH}">`, NORMALIZED],
  [`<meta itemprop="datePublished" content="${FRESH}">`, NORMALIZED],
  [`<script type="application/ld+json">{"datePublished":"${FRESH}"}</script>`, NORMALIZED],
  [
    `<meta name="pubdate" content="invalid"><script type="application/ld+json">{"datePublished":"${FRESH}"}</script>`,
    NORMALIZED,
  ],
  ['<meta property="article:published_time" content="2026-11-16T10:00:00">', NORMALIZED],
  ['<meta name="pubdate" content="2026-11-16 10:00">', NORMALIZED],
  ['<meta property="article:published_time" content="2026-11-17T23:00:00+09:00">', null],
  ["", null],
  ['<meta property="article:published_time" content="invalid">', null],
] as const)(
  "fresh or undated news remains eligible and stores its publication time: %s",
  async (metadata, publishedAt) => {
    const f = await newsFixture(metadata);
    await run({ command: "daily" }, f.env);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    const sources = store.content.listApproved().flatMap((a) => a.sources);
    expect(sources.map((s) => [s.url, store.content.getSource(s.sourceId)?.publishedAt])).toEqual([
      [`${f.server.url}news/a1`, publishedAt],
      [`${f.server.url}news/a2`, null],
    ]);
    expect(f.wp.posts).toHaveLength(1);
  },
);
