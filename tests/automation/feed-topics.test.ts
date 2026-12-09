import { join } from "node:path";
import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import type { Settings } from "../../automation/config";
import { collectFeeds } from "../../automation/feeds";
import { pressReleasesFirst, screeningOrder } from "../../automation/trends";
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

test("a cluster's press releases lead its links, the outlets keep their order", () => {
  const news = ["가신문", "나일보", "보건복지부", "다방송", "라매일", "정책브리핑"].map(
    (outlet) => ({ outlet }),
  );
  expect(
    pressReleasesFirst(news, new Set(["보건복지부", "정책브리핑"])).map(({ outlet }) => outlet),
  ).toEqual(["보건복지부", "정책브리핑", "가신문", "나일보", "다방송", "라매일"]);
});

test("press-release clusters and practical headlines take turns in the screening order", () => {
  const cluster = (keyword: string, ...outlets: string[]) => ({
    keyword,
    news: outlets.map((outlet) => ({ outlet })),
  });
  const clusters = [
    cluster("총선 개표 결과 발표", "가신문", "나일보"),
    cluster("내년 공시가 오르면 보유세 얼마", "가신문", "나일보"),
    cluster("초등돌봄 신청 한 곳에서", "보건복지부", "가신문"),
    cluster("외국인 전용 교통카드 출시", "가신문", "다방송"),
    cluster("청년 월세 지원금 신청 시작", "나일보", "보건복지부"),
    cluster("감독 교체 발표", "가신문", "다방송"),
    cluster("카드포인트 상품권 전환", "정책브리핑", "나일보"),
    cluster("새 주담대 금리 공시", "가신문", "나일보"),
  ];
  expect(
    screeningOrder(clusters, new Set(["보건복지부", "정책브리핑"])).map((c) => c.keyword),
  ).toEqual([
    // A press release and a practical headline at once.
    "청년 월세 지원금 신청 시작",
    // Then a press release and a practical headline in turn.
    "초등돌봄 신청 한 곳에서",
    "내년 공시가 오르면 보유세 얼마",
    "카드포인트 상품권 전환",
    "외국인 전용 교통카드 출시",
    "새 주담대 금리 공시",
    // The rest in the given order.
    "총선 개표 결과 발표",
    "감독 교체 발표",
  ]);
});

test("promotional gift-card or VIP package headlines stay out of practical screening slots without blocking consumer reforms", () => {
  const cluster = (keyword: string, ...outlets: string[]) => ({
    keyword,
    news: outlets.map((outlet) => ({ outlet })),
  });
  const clusters = [
    cluster("신세계백화점, VIP 원데이 패스 담은 기프트카드 스페셜 패키지 출시", "가신문", "나일보"),
    cluster("백화점 명품 사은 패키지 출시", "가신문", "나일보"),
    cluster("기프트카드 환급 절차 개편", "가신문", "다방송"),
    cluster("외국인 전용 교통카드 출시", "가신문", "다방송"),
    cluster("국토부 전세자금 지원 확대", "정책브리핑", "나일보"),
  ];
  expect(screeningOrder(clusters, new Set(["정책브리핑"])).map((c) => c.keyword)).toEqual([
    "국토부 전세자금 지원 확대",
    "기프트카드 환급 절차 개편",
    "외국인 전용 교통카드 출시",
    "신세계백화점, VIP 원데이 패스 담은 기프트카드 스페셜 패키지 출시",
    "백화점 명품 사은 패키지 출시",
  ]);
});

test("a lasting economy feed cluster goes before a lasting non-economy trend when TOPIC_PRIORITY is economy", async () => {
  const f = await feedFixture(STORY);
  trends(f, ["모바일 신작 출시"]);
  f.state.modelLasting = ["모바일 신작 출시", STORY.a];
  f.state.modelCategories = { "모바일 신작 출시": "tech", [STORY.a]: "economy" };
  await run({ command: "daily" }, { ...f.env, TOPIC_PRIORITY: "economy" });
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([[`${f.base}news/a`, `${f.base}news/b`]]);
});

test("a non-lasting economy feed cluster does not jump ahead of a non-lasting non-economy trend", async () => {
  const f = await feedFixture(STORY);
  trends(f, ["모바일 신작 출시"]);
  f.state.modelCategories = { "모바일 신작 출시": "tech", [STORY.a]: "economy" };
  await run({ command: "daily" }, { ...f.env, TOPIC_PRIORITY: "economy" });
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    [`${f.base}news/t0-1`, `${f.base}news/t0-2`],
  ]);
});

test("TOPIC_REQUIRE_LASTING drops non-lasting feed clusters and skips without Google News fallback", async () => {
  const f = await feedFixture(STORY);
  const result = await run(
    { command: "daily" },
    { ...f.env, TOPIC_REQUIRE_LASTING: true, GOOGLE_NEWS_FALLBACK: false },
  );
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect(f.wp.posts).toHaveLength(0);
});

test("gadget-launch headlines do not take practical feed screening slots ahead of housing or loan topics", () => {
  const cluster = (keyword: string, ...outlets: string[]) => ({
    keyword,
    news: outlets.map((outlet) => ({ outlet })),
  });
  const clusters = [
    cluster("젠틀몬스터 AI 안경, 65만~70만원에 10일 한·미 출시", "가신문", "나일보"),
    cluster("신규 스마트폰 사전예약 개시", "가신문", "다방송"),
    cluster("자동차 리콜 시정조치 발표", "가신문", "라매일"),
    cluster("디딤돌대출 금리 조정 안내", "가신문", "나일보"),
    cluster("국토부 전세자금 지원 확대", "정책브리핑", "나일보"),
  ];
  expect(screeningOrder(clusters, new Set(["정책브리핑"])).map((c) => c.keyword)).toEqual([
    "국토부 전세자금 지원 확대",
    "디딤돌대출 금리 조정 안내",
    "젠틀몬스터 AI 안경, 65만~70만원에 10일 한·미 출시",
    "신규 스마트폰 사전예약 개시",
    "자동차 리콜 시정조치 발표",
  ]);
});
