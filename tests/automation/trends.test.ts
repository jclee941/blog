import { expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { join } from "node:path";
import { collectFeeds } from "../../automation/feeds";
import { runEvents } from "../../automation/runlog";
import { retellsStory } from "../../automation/trends";
import { run } from "../../automation/worker";
import { dailyJob, fixture, swallow } from "./fixture";

type FeedTrend = { readonly keyword: string; readonly traffic: string; readonly news: string[] };

const article = (topic: string) =>
  `<html><body><nav><p>메뉴</p></nav><article><h1>${topic}</h1>${`<p>${topic}에 관한 기사 본문 문단입니다. 관련 내용과 배경을 설명합니다.</p>`.repeat(8)}</article></body></html>`;

// Highest traffic first: denied by the model, only one usable news page, then the two trends
// with enough sources.
const TRENDS: readonly FeedTrend[] = [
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
  expect(runEvents()).toContainEqual({ status: "pick", keyword: "가을 단풍 명소" });
});

test("runEvents keeps only the latest run events across consecutive in-process runs", async () => {
  const first = await trendsFixture();
  await run({ command: "daily" }, first.env);
  expect(runEvents().filter((event) => event.status === "pick")).toEqual([
    { status: "pick", keyword: "가을 단풍 명소" },
  ]);

  const second = await trendsFixture();
  second.state.modelDeny.push("가을 단풍 명소");
  await run({ command: "daily" }, second.env);
  expect(runEvents().filter((event) => event.status === "pick")).toEqual([
    { status: "pick", keyword: "프로농구 개막" },
  ]);
});

test.each([
  ["2027년 아이돌봄 광역센터 야간돌봄 지원", true],
  ["2026년 아이돌봄 광역센터 야간돌봄 지원", false],
  ["2027년 아이돌봄 교통비 지원 신청 안내", false],
])("policy coverage checks this official release before writing: %s", async (title, matches) => {
  const f = await trendsFixture();
  const policy = "2027년 아이돌봄 광역센터 야간돌봄 지원";
  f.state.feed = f.state.feed.replaceAll("가을 단풍 명소", policy);
  f.state.news["a1"] = article(policy);
  f.state.news["a2"] = article(policy);
  f.state.news["ministry"] = article(title);
  f.state.news["official-rss"] =
    `<rss><channel><item><title>${title}</title><link>${f.url("ministry")}</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`;
  const path = join(f.root, "policy-feeds.json");
  await Bun.write(
    path,
    JSON.stringify({
      feeds: [
        { url: f.url("official-rss"), category: "society", outlet: "담당 부처", official: true },
      ],
    }),
  );
  const env = { ...f.env, FEED_TOPICS: true, FEED_CONFIG_PATH: path };
  await collectFeeds(env, AbortSignal.timeout(10000));
  await run({ command: "daily" }, env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([
    [...(matches ? [f.url("ministry")] : []), f.url("a1"), f.url("a2")],
  ]);
});

test("classifier replies with decision and reason fields still deny and allow topics", async () => {
  const f = await trendsFixture();
  f.state.decisionReplies = true;
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("a1"), f.url("a2")]]);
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
  const legacy = f.wp.categories.find((c) => c.slug === "trends");
  if (!legacy) throw new Error("fixture trends category missing");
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
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  await run({ command: "daily" }, f.env).catch(swallow);
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
    expect.objectContaining({ code: "candidate-rejected", cause: "invalid-model-output" }),
  );
  expect(f.wp.posts).toEqual([]);
});

test("an article reply that is not JSON rejects that trend and the next one is posted", async () => {
  const f = await trendsFixture();
  f.state.proseTrends = ["가을 단풍 명소"];
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("b1"), f.url("b2")]]);
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
    expect.objectContaining({ keyword: "가을 단풍 명소", cause: "invalid-model-output" }),
  );
});

test("an article reply cut off while the model reasons rejects that trend and the next one is posted", async () => {
  const f = await trendsFixture();
  f.state.truncatedTrends = ["가을 단풍 명소"];
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts.map((p) => references(p.content))).toEqual([[f.url("b1"), f.url("b2")]]);
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
    expect.objectContaining({ keyword: "가을 단풍 명소", cause: "model-output-truncated" }),
  );
});

test("a trend whose article stays short after expansion is rejected and the next trend is posted", async () => {
  const f = await trendsFixture();
  f.state.shortTrends = ["가을 단풍 명소"];
  f.state.expandedRepeats = 20;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: 300 });
  expect({
    references: f.wp.posts.map((p) => references(p.content)),
    generations: f.state.generationCount,
    expansions: f.state.expansions,
  }).toEqual({ references: [[f.url("b1"), f.url("b2")]], generations: 4, expansions: 2 });
  // The rejection stays visible in the pod log although the next trend published.
  expect(
    warning.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((w) => w.code === "candidate-rejected")
      .map((w) => [w.keyword, w.cause]),
  ).toEqual([
    ["신형 스마트폰", "source-without-article-text"],
    ["가을 단풍 명소", "article-too-short"],
  ]);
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
  expect({
    job: dailyJob(f.env.BLOG_DATA_DIR)?.status,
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

test("a new trend linking a recent article's sources is covered, and after 48 h fails on reused revisions", async () => {
  const f = await trendsFixture();
  await run({ command: "daily" }, f.env);
  f.state.feed = f.state.feed.replaceAll("가을 단풍 명소", "가을 여행 안내");
  f.state.news["b1"] = 404;
  const recent = await run({ command: "daily", key: "shared-news", forceNew: true }, f.env);
  expect(JSON.parse(recent)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [
      { keyword: "신형 스마트폰", code: "source-without-article-text" },
      { keyword: "프로농구 개막", code: "http-404" },
    ],
  });
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date(Date.now() + 49 * 3_600_000));
  const result = await run({ command: "daily", key: "shared-news-later", forceNew: true }, f.env);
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

test("a missing category fails permanently with wordpress-category-missing instead of creating one", async () => {
  const f = await trendsFixture();
  f.wp.categories = f.wp.categories.filter((c) => c.slug !== "life");
  await run({ command: "daily" }, f.env).catch(swallow);
  expect(dailyJob(f.env.BLOG_DATA_DIR)).toMatchObject({
    status: "failed",
    error: "wordpress-category-missing",
  });
  expect(f.wp.posts).toEqual([]);
});

// Production posts of 2026-11-17..19 (WordPress ids in names): the later post's candidate as it was
// picked (keyword, news in feed order) against the article published before it.
const news = (...items: [string, string][]) => items.map(([title, url]) => ({ title, url }));
const posted = (title: string, tags: string[], ...urls: string[]) => ({
  title,
  tags,
  sources: urls.map((url) => ({ url })),
});
const JAVA_126 = posted(
  "Java 보안 취약점 CVE-2026-114938 공개, 인증 없이 원격 코드 실행 위험",
  ["cve 2026 114938", "Java4Shell", "OpenJDK", "사이버보안", "자바보안패치"],
  "https://blog.qualys.com/vulnerabilities-threat-research/2026/11/17/java4shell",
  "https://www.bbc.com/news/articles/cke89jevqm1vo",
);
const SPACEX_91 = posted(
  "스페이스X(SPCX) 주가 137달러대 횡보, 앤트로픽과 1205억 달러 계약 부각",
  ["spcx", "스페이스X", "앤트로픽", "나스닥", "미국주식"],
  "https://finance.yahoo.com/markets/stocks/articles/prediction-spacex-stock-could-parabolic-202002590.html",
);
const TREASURY_75 = posted(
  "미 국채 10년물 금리 5.1180% 하락, 엔비디아 실적 앞두고 안전자산 쏠림",
  ["미 국채", "엔비디아", "AI 투자", "뉴욕증시", "코스피"],
  "https://news.einfomax.co.kr/news/articleView.html?idxno=4445215",
);
const NVIDIA_103 = posted(
  '엔비디아 3분기 매출 155조 원 돌파, 이사회 "젠슨 황 복귀 없다"',
  ["AI 인프라", "반도체 실적", "엔비디아", "젠슨 황", "콜렛 크레스"],
  "https://zdnet.co.kr/view/?no=20261118090852",
);
const MILITARY_121 = posted(
  "병무청, 19일 수능일 전국 병역판정검사 중단…20일 재개",
  ["2007년생", "대학수학능력시험", "병무청", "병역판정검사", "부산울산병무청"],
  "https://www.news1.kr/diplomacy/defense-diplomacy/6357747",
);
const BRIEFING_187 = posted(
  "2027학년도 수능 출제 브리핑, 영어 1등급 비율 안정 달성 예상",
  ["2027학년도 수능", "대학수학능력시험", "수능 영어 난이도", "위급재난문자", "한국교육과정평가원"],
  "https://www.korea.kr/briefing/policyBriefingView.do?newsId=156789851",
);
const JAVA_157 = {
  kind: "google-news" as const,
  keyword: "기반 프로그램 ‘자바’도 보안 취약점 - 경향신문",
  news: news(
    ["기반 프로그램 ‘자바’도 보안 취약점", "https://www.khan.co.kr/article/202611182039015"],
    [
      "[자바 취약점 비상] 중앙부처 시스템 89%가 쓰는데… ‘자바’ 긴급 보안 패치 배포에 공공·민간 점검 비상",
      "https://www.boannews.com/news/articleView.html?idxno=147347",
    ],
  ),
};
const ANTHROPIC_94 = {
  kind: "trends" as const,
  keyword: "앤트로픽 상장",
  news: news(
    [
      '"앤트로픽 매출 2026년 71조원→2030년 676조원 예상"',
      "https://www.yna.co.kr/view/AKR20261118028500009",
    ],
    [
      "앤트로픽 공모가, 희망범위 넘을 수도…상장 흥행 조짐 - 머니투데이",
      "https://www.mt.co.kr/world/2026/11/18/2026111806252986659",
    ],
  ),
};
const NVIDIA_103_PICK = {
  kind: "google-news" as const,
  keyword: '젠슨 황 없는 엔비디아 3분기 매출 155조 원‥임시 CEO "로드맵 순조" - MBC 뉴스',
  news: news(
    [
      "'깜짝 실적' 엔비디아 \"젠슨 황 복귀 없다...사업 정상 진행 중\"",
      "https://zdnet.co.kr/view/?no=20261118090852",
    ],
    [
      "엔비디아 호실적 약발 안 먹혀…닛케이 0.28%↓[Asia오전] - 머니투데이",
      "https://www.mt.co.kr/world/2026/11/18/2026111811235176270",
    ],
  ),
};
const BRIEFING_187_PICK = {
  kind: "trends" as const,
  keyword: "한국교육과정평가원",
  news: news(
    [
      "2027학년도 대학수학능력시험 출제 방향 브리핑",
      "https://www.korea.kr/briefing/policyBriefingView.do?newsId=156789851",
    ],
    ["[연합뉴스 이 시각 헤드라인] - 10:30", "https://www.yna.co.kr/view/AKR20261119055500011"],
  ),
};
const COMMUTE_203_PICK = {
  kind: "trends" as const,
  keyword: "주식시장",
  news: news(
    [
      "수능일 증시 오전 10시 개장…정규장 4시반까지",
      "https://www.yonhapnewstv.co.kr/news/MYH20261119094205rla",
    ],
    [
      "“10시까지 출근 아니었어요?”…대기업 직장인이 수능날 지각한 까닭",
      "https://www.mk.co.kr/news/business/12213210",
    ],
  ),
};
const SHINSEGAE_PICK = {
  kind: "google-news" as const,
  keyword: "신세계 3분기 실적, 어디 하나 빠진 곳이 없네 - 한국경제",
  news: news(
    ["신세계 3분기 실적, 어디 하나 빠진 곳이 없네", "https://www.hankyung.com/article/shinsegae"],
    ["신세계 3분기 영업이익 증가", "https://www.yna.co.kr/view/shinsegae"],
  ),
};

test("a candidate re-telling a recent story under another keyword is covered; other angles of the day are not", () => {
  expect({
    javaRce: retellsStory(JAVA_157, JAVA_126),
    anthropicIpoAfterSpacexStock: retellsStory(ANTHROPIC_94, SPACEX_91),
    nvidiaEarnings: retellsStory(NVIDIA_103_PICK, TREASURY_75),
    csatBriefingAfterMilitaryExam: retellsStory(BRIEFING_187_PICK, MILITARY_121),
    csatCommuteAfterMilitaryExam: retellsStory(COMMUTE_203_PICK, MILITARY_121),
    csatCommuteAfterBriefing: retellsStory(COMMUTE_203_PICK, BRIEFING_187),
    otherEarningsSameQuarter: retellsStory(SHINSEGAE_PICK, NVIDIA_103),
  }).toEqual({
    javaRce: true,
    anthropicIpoAfterSpacexStock: false,
    nvidiaEarnings: true,
    csatBriefingAfterMilitaryExam: false,
    csatCommuteAfterMilitaryExam: false,
    csatCommuteAfterBriefing: false,
    otherEarningsSameQuarter: false,
  });
});

test("a candidate linking a page a recent article cites is covered whatever its words", () => {
  const pick = {
    kind: "trends" as const,
    keyword: "무관한 검색어",
    news: news(["전혀 다른 제목", "https://www.bbc.com/news/articles/cke89jevqm1vo"]),
  };
  expect(retellsStory(pick, JAVA_126)).toBe(true);
});

test("compound Korean noun variants of the same recent story are caught as duplicates", () => {
  const existing = posted(
    "민주당 정년연장특위 노사 합의 불발, 12월 2일 마지막 회의",
    ["노동개혁", "노사 합의", "정년연장특위"],
    "https://www.yna.co.kr/view/old-retirement",
  );
  const candidate = {
    kind: "trends" as const,
    keyword: "정년연장",
    news: news([
      "65세 정년연장 노사 입장차 지속, 연내 입법 추진",
      "https://www.mk.co.kr/news/new-retirement",
    ]),
  };
  expect(retellsStory(candidate, existing)).toBe(true);
});

test("a retirement talks recap matches the failed talks, but the phase-in explainer stays eligible", () => {
  const failedTalks = posted(
    "민주당 정년연장특위 노사 합의 불발, 12월 2일 마지막 회의",
    ["정년", "정년 연장", "국민연금", "더불어민주당", "고용노동부"],
    "https://www.hani.co.kr/arti/society/labor/1289475.html",
  );
  // The archived recap cluster and the later cluster picked for post 1145, against post 1135.
  const feed = (lead: [string, string], ...others: [string, string][]) => ({
    kind: "feeds" as const,
    keyword: lead[0],
    news: news(lead, ...others),
  });
  const recap = feed(
    [
      '정년연장 합의 불발에…노동계 "연령 소득공백 해소해야"(종합)',
      "https://www.newsis.com/view/NISX20261127_0003886463",
    ],
    [
      "與 정년연장 특위, ’65세 정년연장' 노사 합의 불발",
      "https://www.chosun.com/economy/economy_general/2026/11/27/GA4TCZJUGE3TKYJSG5QTMMRYGU/",
    ],
  );
  const phaseIn = feed(
    [
      '"2037년까지 정년 65세로"…여당, 연내 입법 결단 내리나',
      "https://www.hankyung.com/article/2026112964397",
    ],
    [
      "'65세 정년' 중재안에 노사 모두 난색…민주당, 연내 입법 결단 내리나",
      "https://www.newsis.com/view/NISX20261128_0003887289",
    ],
    [
      "'2037년 65세 정년' 입법 초읽기…청년고용·양극화 해소 과제",
      "https://www.yna.co.kr/view/AKR20261128041600530",
    ],
  );
  expect(retellsStory(recap, failedTalks)).toBe(true);
  expect(retellsStory(phaseIn, failedTalks)).toBe(false);
});

test("skips standalone news outlet keywords in Google Trends before classification", async () => {
  const f = await fixture();
  const url = (path: string) => `${f.server.url}news/${path}`;
  const items = [
    { keyword: "서울경제", traffic: "5K+", source: "뉴스", ids: ["s1", "s2"] },
    { keyword: "중앙일보", traffic: "3K+", source: "뉴스", ids: ["j1", "j2"] },
    { keyword: "지역일보", traffic: "2K+", source: "지역일보", ids: ["r1", "r2"] },
    { keyword: "주택 청약 일정", traffic: "500+", source: "연합뉴스", ids: ["h1", "h2"] },
  ];
  f.state.feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0"><channel><title>Daily Search Trends</title>
${items
  .map(
    (t) => `<item><title>${t.keyword}</title><ht:approx_traffic>${t.traffic}</ht:approx_traffic>
${t.ids.map((n) => `<ht:news_item><ht:news_item_title>${t.keyword} 소식 ${n}</ht:news_item_title><ht:news_item_snippet/><ht:news_item_url>${url(n)}</ht:news_item_url><ht:news_item_source>${t.source}</ht:news_item_source></ht:news_item>`).join("")}</item>`,
  )
  .join("\n")}
</channel></rss>`;
  f.state.news = Object.fromEntries(
    items.flatMap((t) => t.ids.map((n) => [n, article(t.keyword)])),
  );
  await run({ command: "daily" }, { ...f.env, TOPIC_MODE: "trends", TRENDS_MAX_CANDIDATES: 1 });
  expect(f.state.classifyCount).toBe(1);
  expect(runEvents()).toContainEqual({ status: "pick", keyword: "주택 청약 일정" });
});

test.each([
  ["서울경제 신년 포럼", "서울경제", false],
  ["보건복지부", "연합뉴스", true],
])("keeps non-outlet Trends keyword %s eligible", async (keyword, source, officialConfig) => {
  const f = await fixture();
  const url = (path: string) => `${f.server.url}news/${path}`;
  f.state.feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0"><channel><title>Daily Search Trends</title>
<item><title>${keyword}</title><ht:approx_traffic>1000+</ht:approx_traffic>
${["k1", "k2"]
  .map(
    (n) =>
      `<ht:news_item><ht:news_item_title>${keyword} 소식 ${n}</ht:news_item_title><ht:news_item_snippet/><ht:news_item_url>${url(n)}</ht:news_item_url><ht:news_item_source>${source}</ht:news_item_source></ht:news_item>`,
  )
  .join("")}</item>
</channel></rss>`;
  f.state.news = { k1: article(keyword), k2: article(keyword) };
  let feedConfigPath = f.env.FEED_CONFIG_PATH;
  if (officialConfig) {
    feedConfigPath = join(f.root, "official-feeds.json");
    await Bun.write(
      feedConfigPath,
      JSON.stringify({
        feeds: [
          { url: url("official-rss"), category: "society", outlet: "보건복지부", official: true },
        ],
      }),
    );
  }
  await run(
    { command: "daily" },
    { ...f.env, TOPIC_MODE: "trends", FEED_TOPICS: false, FEED_CONFIG_PATH: feedConfigPath },
  );
  expect(runEvents()).toContainEqual({ status: "pick", keyword });
});

test("refresh preserves a legacy excluded category even if the model outputs economy", async () => {
  const f = await trendsFixture();
  f.state.trendCategory = "tech";
  await run({ command: "daily" }, f.env);
  const techId = f.wp.categories.find((c) => c.slug === "tech")?.id ?? -1;
  expect(f.wp.posts.map((p) => p.categories)).toEqual([[techId]]);

  f.state.trendCategory = "economy";
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [stored] = store.content.listApproved();
  if (!stored) throw new Error("fixture article missing");
  await run(
    { command: "refresh", articleId: stored.id, key: "preserve-excluded" },
    { ...f.env, TOPIC_EXCLUDE: ["entertainment", "sports", "tech", "life"] },
  );

  expect(f.state.templateCategory).toBe("tech");
  expect(f.state.allowedCategories).toBeUndefined();
  using updatedStore = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(updatedStore.content.getArticle(stored.id)?.category).toBe("tech");
  expect(f.wp.posts.map((p) => p.categories)).toEqual([[techId]]);
});

test("creation and refresh send allowed template categories instead of excluded life", async () => {
  const f = await trendsFixture();
  const excluded = ["entertainment", "sports", "tech", "life"] as const;
  f.state.trendCategory = "society";
  await run({ command: "daily" }, { ...f.env, TOPIC_EXCLUDE: [...excluded] });
  expect(f.state.templateCategory).toBe("economy");
  expect(f.state.allowedCategories).toEqual(["economy", "society"]);

  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [stored] = store.content.listApproved();
  if (!stored) throw new Error("fixture article missing");
  expect(stored.category).toBe("society");

  await run(
    { command: "refresh", articleId: stored.id, key: "refresh-allowed" },
    { ...f.env, TOPIC_EXCLUDE: [...excluded] },
  );
  expect(f.state.templateCategory).toBe("society");
  expect(f.state.allowedCategories).toEqual(["economy", "society"]);
});
