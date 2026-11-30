import { join } from "node:path";
import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import type { Settings } from "../../automation/config";
import { collectFeeds } from "../../automation/feeds";
import { officialFirst, practicalFirst } from "../../automation/trends";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

const HOUR = 3600000;
const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;
const GOOGLE_HEADLINE = "새로운 우주 관측 장비 공개";

const rss = (items: readonly { title: string; url: string; hoursAgo: number }[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title>${items
    .map(
      (i) =>
        `<item><title><![CDATA[${i.title}]]></title><link>${i.url}</link><pubDate>${new Date(Date.now() - i.hoursAgo * HOUR).toUTCString()}</pubDate></item>`,
    )
    .join("")}</channel></rss>`;

async function feedFixture(titles: { a: string; b: string }) {
  const f = await fixture();
  const base = f.server.url.toString();
  f.state.feed = "<rss><channel><title>Trends</title></channel></rss>";
  for (const id of ["a", "b", "g1", "g2"]) f.state.news[id] = PAGE;
  for (const id of ["g1", "g2"]) f.google.publishers[id] = `${base}news/${id}`;
  f.google.feed = `<rss><channel><item><title>${GOOGLE_HEADLINE}</title><description><![CDATA[<ol>${[
    "g1",
    "g2",
  ]
    .map(
      (id, index) =>
        `<li><a href="${base}rss/articles/${id}?oc=5">${GOOGLE_HEADLINE} ${id}</a> <font>언론사 ${index}</font></li>`,
    )
    .join("")}</ol>]]></description></item></channel></rss>`;
  f.state.news["feed-a.xml"] = rss([{ title: titles.a, url: `${base}news/a`, hoursAgo: 1 }]);
  f.state.news["feed-b.xml"] = rss([{ title: titles.b, url: `${base}news/b`, hoursAgo: 2 }]);
  const list = join(f.root, "feeds.json");
  await Bun.write(
    list,
    JSON.stringify({
      feeds: [
        { url: `${base}news/feed-a.xml`, outlet: "가신문", category: "tech" },
        { url: `${base}news/feed-b.xml`, outlet: "나일보", category: "tech" },
      ],
    }),
  );
  const env: Settings = {
    ...f.env,
    FEED_CONFIG_PATH: list,
    TOPIC_MODE: "trends",
    GOOGLE_NEWS_FALLBACK: true,
  };
  await collectFeeds(env, AbortSignal.timeout(10000));
  return { ...f, env, base };
}

function approvedSources(root: string) {
  using store = new BlogStore({ root });
  return store.content.listApproved().map((a) => a.sources.map((s) => s.url));
}

const STORY = { a: "새 관측 위성 발사 성공", b: "관측 위성 발사 성공적 마무리" };

/** A Trends feed in traffic order; each trend links two fetchable news pages <keyword-index>-1/-2. */
function trends(f: Awaited<ReturnType<typeof feedFixture>>, keywords: readonly string[]) {
  f.state.feed = `<?xml version="1.0" encoding="UTF-8"?><rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0"><channel><title>Trends</title>${keywords
    .map((keyword, index) => {
      const links = [1, 2].map((n) => {
        f.state.news[`t${index}-${n}`] = PAGE;
        return `<ht:news_item><ht:news_item_title>${keyword} 소식 ${n}</ht:news_item_title><ht:news_item_url>${f.base}news/t${index}-${n}</ht:news_item_url></ht:news_item>`;
      });
      return `<item><title>${keyword}</title><ht:approx_traffic>${(keywords.length - index) * 1000}+</ht:approx_traffic>${links.join("")}</item>`;
    })
    .join("")}</channel></rss>`;
}

test("a news-of-the-moment trend still goes before a feed cluster of the same kind", async () => {
  const f = await feedFixture(STORY);
  trends(f, ["인기 가수 콘서트"]);
  await run({ command: "daily" }, f.env);
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    [`${f.base}news/t0-1`, `${f.base}news/t0-2`],
  ]);
});

test("a lasting feed cluster goes before a news-of-the-moment trend", async () => {
  const f = await feedFixture(STORY);
  trends(f, ["인기 가수 콘서트"]);
  f.state.modelLasting = [STORY.a];
  await run({ command: "daily" }, f.env);
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([[`${f.base}news/a`, `${f.base}news/b`]]);
});

test("among trends a lasting one goes before higher-traffic news of the moment", async () => {
  const f = await feedFixture(STORY);
  trends(f, ["인기 가수 콘서트", "청년 월세 지원 신청"]);
  f.state.modelLasting = ["청년 월세 지원 신청"];
  await run({ command: "daily" }, { ...f.env, FEED_TOPICS: false });
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    [`${f.base}news/t1-1`, `${f.base}news/t1-2`],
  ]);
});

test("without an eligible trend a two-outlet feed cluster is posted before Google News", async () => {
  const f = await feedFixture(STORY);
  await run({ command: "daily" }, f.env);
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([[`${f.base}news/a`, `${f.base}news/b`]]);
  expect({ posts: f.wp.posts.length, sections: f.google.sections }).toEqual({
    posts: 1,
    sections: [],
  });
});

test("FEED_TOPICS=false goes straight from Trends to Google News", async () => {
  const f = await feedFixture(STORY);
  await run({ command: "daily" }, { ...f.env, FEED_TOPICS: false });
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([[`${f.base}news/g1`, `${f.base}news/g2`]]);
  expect(f.google.sections).toHaveLength(6);
});

test("a feed cluster that retells a recently approved article is skipped before classifying", async () => {
  // The source-list article is titled "자동화 실행 first" and tagged "크론"; the feed headline
  // shares two story words with it without being covered by keyword.
  const f = await feedFixture({ a: "자동화 실행 크론 점검 강화", b: "크론 자동화 실행 점검 결과" });
  await run({ command: "daily" }, { ...f.env, TOPIC_MODE: "sources" });
  expect(f.wp.posts).toHaveLength(1);
  const classified = f.state.classifyCount;
  const result = await run(
    { command: "daily", key: "feed-retell", forceNew: true },
    { ...f.env, GOOGLE_NEWS_FALLBACK: false },
  );
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect({ posts: f.wp.posts.length, classified: f.state.classifyCount }).toEqual({
    posts: 1,
    classified,
  });
});

test("feed clusters that carry an official press release go first, the rest in their given order", () => {
  const cluster = (keyword: string, ...outlets: string[]) => ({
    keyword,
    news: outlets.map((outlet) => ({ outlet })),
  });
  const clusters = [
    cluster("a", "가신문", "나일보"),
    cluster("b", "나일보", "보건복지부"),
    cluster("c", "가신문", "다방송"),
    cluster("d", "보건복지부", "가신문"),
  ];
  expect(officialFirst(clusters, new Set(["보건복지부"])).map((c) => c.keyword)).toEqual([
    "b",
    "d",
    "a",
    "c",
  ]);
});

test("feed clusters with a practical headline are screened first, each half in its given order", () => {
  const keywords = [
    "총선 개표 결과 발표",
    "해상 충돌 사고 수색",
    "내년 공시가 오르면 보유세 얼마",
    "감독 교체 발표",
    "외국인 전용 교통카드 출시",
  ];
  expect(practicalFirst(keywords.map((keyword) => ({ keyword }))).map((c) => c.keyword)).toEqual([
    "내년 공시가 오르면 보유세 얼마",
    "외국인 전용 교통카드 출시",
    "총선 개표 결과 발표",
    "해상 충돌 사고 수색",
    "감독 교체 발표",
  ]);
});
