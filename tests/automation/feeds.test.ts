import { Database } from "bun:sqlite";
import { join } from "node:path";
import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { BlogStore } from "../../src/core";
import type { Settings } from "../../automation/config";
import { collectFeeds, feedClusters, FeedListSchema } from "../../automation/feeds";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

const HOUR = 3600000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

type Item = { title: string; url: string; at: Date; summary?: string };
const rss = (items: Item[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>A</title>${items
    .map(
      (i) =>
        `<item><title><![CDATA[${i.title}]]></title><link>${i.url}</link><pubDate>${i.at.toUTCString()}</pubDate><description><![CDATA[${i.summary ?? "<p>요약 &amp; 본문</p>"}]]></description></item>`,
    )
    .join("")}</channel></rss>`;
const atom = (items: Item[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>B</title>${items
    .map(
      (i) =>
        `<entry><title type="html">${i.title}</title><link rel="alternate" href="${i.url}"/><updated>${i.at.toISOString()}</updated><summary>${i.summary ?? "요약"}</summary></entry>`,
    )
    .join("")}</feed>`;

/** 정책브리핑 policy news as data.go.kr answers: Korean local time, a tracked link, HTML in CDATA. */
const policyNews = (items: { id: number; title: string; at: Date }[], resultCode = "0") =>
  `<?xml version="1.0" encoding="UTF-8"?><response><header><resultCode>${resultCode}</resultCode></header><body>${items
    .map(({ id, title, at }) => {
      const korean = new Date(at.getTime() + 9 * HOUR).toISOString();
      const stamp = `${korean.slice(5, 7)}/${korean.slice(8, 10)}/${korean.slice(0, 4)} ${korean.slice(11, 19)}`;
      return `<NewsItem><NewsItemId>${id}</NewsItemId><ApproveDate>${stamp}</ApproveDate><Title><![CDATA[${title}]]></Title><SubTitle1><![CDATA[첫 줄<br>둘째 줄]]></SubTitle1><DataContents><![CDATA[<p>본문</p>]]></DataContents><OriginalUrl>https://www.korea.kr/news/policyNewsView.do?newsId=${id}&amp;call_from=openData</OriginalUrl></NewsItem>`;
    })
    .join("")}</body></response>`;

async function feeds(
  outlets: { id: string; outlet: string; official?: boolean; service?: "policy-news" }[],
) {
  const f = await fixture();
  const path = join(f.root, "feeds.json");
  await Bun.write(
    path,
    JSON.stringify({
      feeds: outlets.map(({ id, outlet, official, service }) => ({
        url: `${f.server.url}news/${id}`,
        outlet,
        category: "society",
        ...(official ? { official } : {}),
        ...(service ? { service } : {}),
      })),
    }),
  );
  const env: Settings = { ...f.env, FEED_CONFIG_PATH: path };
  const rows = () => {
    using db = new Database(join(env.BLOG_DATA_DIR, "feeds.sqlite"), { readonly: true });
    return db
      .query<{ url: string; outlet: string; title: string; summary: string }, []>(
        "SELECT url, outlet, title, summary FROM feed_items ORDER BY url",
      )
      .all();
  };
  return { ...f, env, rows };
}

test("RSS and Atom items are stored once across runs; old and future items are skipped", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "b.xml", outlet: "나일보" },
  ]);
  f.state.news["a.xml"] = rss([
    { title: "<b>첫</b> 기사", url: "https://a.example/1", at: ago(1) },
    { title: "오래된 기사", url: "https://a.example/old", at: ago(200) },
    { title: "미래 기사", url: "https://a.example/future", at: ago(-1) },
  ]);
  f.state.news["b.xml"] = atom([
    { title: "둘 &amp;amp; 셋", url: "https://b.example/1", at: ago(2) },
  ]);
  const first = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(first).toEqual({ feeds: 2, ok: 2, inserted: 2, pruned: 0, failed: [], stale: [] });
  expect(f.rows()).toEqual([
    { url: "https://a.example/1", outlet: "가신문", title: "첫 기사", summary: "요약 & 본문" },
    { url: "https://b.example/1", outlet: "나일보", title: "둘 & 셋", summary: "요약" },
  ]);
  const second = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(second).toEqual({ feeds: 2, ok: 2, inserted: 0, pruned: 0, failed: [], stale: [] });
  expect(f.rows()).toHaveLength(2);
});

test("an RSS item dated with dc:date instead of pubDate is stored", async () => {
  const f = await feeds([{ id: "a.xml", outlet: "가신문" }]);
  f.state.news["a.xml"] =
    `<?xml version="1.0" encoding="UTF-8"?><rss xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0"><channel><title>A</title><item><title>더블린 코어 기사</title><link>https://a.example/dc</link><dc:date>${ago(1).toISOString()}</dc:date></item></channel></rss>`;
  expect(await collectFeeds(f.env, AbortSignal.timeout(10000))).toMatchObject({ inserted: 1 });
  expect(f.rows().map((row) => row.url)).toEqual(["https://a.example/dc"]);
});

test("rows older than the retention window are pruned", async () => {
  const f = await feeds([{ id: "a.xml", outlet: "가신문" }]);
  f.state.news["a.xml"] = rss([
    { title: "새 기사", url: "https://a.example/new", at: ago(1) },
    { title: "하루 반 지난 기사", url: "https://a.example/old", at: ago(36) },
  ]);
  const kept = await collectFeeds(
    { ...f.env, FEED_RETENTION_HOURS: 48 },
    AbortSignal.timeout(10000),
  );
  expect(kept).toMatchObject({ inserted: 2, pruned: 0 });
  const pruned = await collectFeeds(
    { ...f.env, FEED_RETENTION_HOURS: 24 },
    AbortSignal.timeout(10000),
  );
  expect(pruned).toMatchObject({ inserted: 0, pruned: 1 });
  expect(f.rows().map((r) => r.url)).toEqual(["https://a.example/new"]);
});

test("a failing feed is recorded while the others are stored; all failing is retryable", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "missing.xml", outlet: "나일보" },
    { id: "broken.xml", outlet: "다매일" },
  ]);
  f.state.news["a.xml"] = rss([{ title: "첫 기사", url: "https://a.example/1", at: ago(1) }]);
  f.state.news["broken.xml"] = "<html><body>not a feed</body></html>";
  const result = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(result).toEqual({
    feeds: 3,
    ok: 1,
    inserted: 1,
    pruned: 0,
    failed: [
      { outlet: "나일보", code: "http-404" },
      { outlet: "다매일", code: "invalid-external-data" },
    ],
    stale: [],
  });
  f.state.news["a.xml"] = 503;
  const error = await collectFeeds(f.env, AbortSignal.timeout(10000)).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "feeds-unavailable", transient: true });
});

test("clusters need the same story from two outlets", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "b.xml", outlet: "나일보" },
  ]);
  f.state.news["a.xml"] = rss([
    { title: "삼성전자 반도체 투자 확대 발표", url: "https://a.example/chip", at: ago(3) },
    { title: "한파 주의보 전국 확대", url: "https://a.example/cold-1", at: ago(2) },
    { title: "한파 주의보 내일까지", url: "https://a.example/cold-2", at: ago(1) },
  ]);
  f.state.news["b.xml"] = atom([
    { title: "삼성전자, 반도체 투자 늘린다", url: "https://b.example/chip", at: ago(2.5) },
  ]);
  expect(feedClusters(f.env)).toEqual([]);
  await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(feedClusters(f.env)).toEqual([
    {
      kind: "feeds",
      keyword: "삼성전자, 반도체 투자 늘린다",
      traffic: null,
      news: [
        { url: "https://b.example/chip", title: "삼성전자, 반도체 투자 늘린다", outlet: "나일보" },
        {
          url: "https://a.example/chip",
          title: "삼성전자 반도체 투자 확대 발표",
          outlet: "가신문",
        },
      ],
    },
  ]);
  expect(feedClusters({ ...f.env, FEED_WINDOW_HOURS: 1 })).toEqual([]);
});

test("a headline joins only a cluster whose lead it matches, so unrelated stories never chain", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "b.xml", outlet: "나일보" },
    { id: "c.xml", outlet: "다매일" },
  ]);
  f.state.news["a.xml"] = rss([
    { title: "삼성전자 반도체 투자 확대", url: "https://a.example/chip", at: ago(1) },
  ]);
  // Shares two words with the lead and two others with the next headline: a bridge, not a story.
  f.state.news["b.xml"] = rss([
    { title: "반도체 투자 열풍 엔비디아 주가", url: "https://b.example/bridge", at: ago(2) },
  ]);
  f.state.news["c.xml"] = rss([
    { title: "엔비디아 주가 미국 증시 하락", url: "https://c.example/stocks", at: ago(3) },
  ]);
  await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(feedClusters(f.env).map((c) => c.news.map((n) => n.url))).toEqual([
    ["https://a.example/chip", "https://b.example/bridge"],
  ]);
});

test("an outlet whose feed answers without an item of the last day is reported as stale", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "b.xml", outlet: "나일보" },
  ]);
  f.state.news["a.xml"] = rss([{ title: "새 기사", url: "https://a.example/1", at: ago(1) }]);
  f.state.news["b.xml"] = rss([{ title: "멈춘 기사", url: "https://b.example/1", at: ago(30) }]);
  const result = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(result).toMatchObject({ ok: 2, failed: [], stale: ["나일보"] });
});

test("an official feed without an item of the last day is not reported as stale", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "b.xml", outlet: "보건복지부", official: true },
  ]);
  f.state.news["a.xml"] = rss([{ title: "새 기사", url: "https://a.example/1", at: ago(1) }]);
  f.state.news["b.xml"] = rss([
    { title: "지난 주 보도자료", url: "https://b.example/1", at: ago(60) },
  ]);
  const result = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(result).toMatchObject({ ok: 2, failed: [], stale: [] });
});

test("a policy-news service is asked with the key and two Korean days; its items lose the tracking parameter", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "policy", outlet: "정책브리핑", official: true, service: "policy-news" },
  ]);
  // 01:30 on December 1 in Korea is still November 30 in UTC.
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-11-30T16:30:00Z"));
  f.state.news["a.xml"] = rss([{ title: "첫 기사", url: "https://a.example/1", at: ago(1) }]);
  f.state.news["policy"] = policyNews([{ id: 7, title: "고속도로 개통", at: ago(2) }]);
  const result = await collectFeeds(f.env, AbortSignal.timeout(10000));
  expect(result).toMatchObject({ ok: 2, inserted: 2, failed: [], stale: [] });
  expect(f.rows().find((row) => row.outlet === "정책브리핑")).toEqual({
    url: "https://www.korea.kr/news/policyNewsView.do?newsId=7",
    outlet: "정책브리핑",
    title: "고속도로 개통",
    summary: "첫 줄 둘째 줄",
  });
  const query = new URLSearchParams(f.state.newsQueries["policy"]);
  expect([query.get("serviceKey"), query.get("startDate"), query.get("endDate")]).toEqual([
    f.env.DATA_GO_KR_SERVICE_KEY ?? "",
    "20261130",
    "20261201",
  ]);
  expect(f.state.newsQueries["a.xml"]).toBe("");
});

test("a policy-news service without the key or with an error answer fails alone", async () => {
  const f = await feeds([
    { id: "a.xml", outlet: "가신문" },
    { id: "policy", outlet: "정책브리핑", official: true, service: "policy-news" },
  ]);
  f.state.news["a.xml"] = rss([{ title: "첫 기사", url: "https://a.example/1", at: ago(1) }]);
  // 98: more than three days were asked; the body is empty.
  f.state.news["policy"] = policyNews([], "98");
  expect(await collectFeeds(f.env, AbortSignal.timeout(10000))).toMatchObject({
    ok: 1,
    failed: [{ outlet: "정책브리핑", code: "invalid-external-data" }],
  });
  expect(
    await collectFeeds({ ...f.env, DATA_GO_KR_SERVICE_KEY: undefined }, AbortSignal.timeout(10000)),
  ).toMatchObject({ ok: 1, failed: [{ outlet: "정책브리핑", code: "service-key-missing" }] });
});

test("the feeds command runs while another worker holds the writer lease", async () => {
  const f = await feeds([{ id: "a.xml", outlet: "가신문" }]);
  f.state.news["a.xml"] = rss([{ title: "첫 기사", url: "https://a.example/1", at: ago(1) }]);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const lease = store.acquire("another-worker");
  const result = JSON.parse(await run({ command: "feeds" }, f.env)) as unknown;
  expect(result).toEqual({ feeds: 1, ok: 1, inserted: 1, pruned: 0, failed: [], stale: [] });
  store.release(lease);
});

test("feed lists accept https everywhere and plain http only on loopback", () => {
  const list = (url: string) => ({ feeds: [{ url, outlet: "가신문", category: "society" }] });
  expect(FeedListSchema.safeParse(list("https://www.yna.co.kr/rss/news.xml")).success).toBe(true);
  expect(FeedListSchema.safeParse(list("http://127.0.0.1:8080/feed")).success).toBe(true);
  expect(FeedListSchema.safeParse(list("http://www.yna.co.kr/rss/news.xml")).success).toBe(false);
});
