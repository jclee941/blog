import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { run } from "../../automation/worker";
import { settings } from "../../automation/config";
import { fixture } from "./fixture";

const HEADLINE = "새로운 우주 관측 장비 공개";
const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;

async function newsFixture() {
  const f = await fixture();
  f.state.feed = "<rss><channel><title>Trends</title></channel></rss>";
  for (const id of ["a", "b", "c"]) {
    f.google.publishers[id] = `${f.server.url}news/${id}`;
    f.state.news[id] = PAGE;
  }
  f.google.feed = clusterFeed(f.server.url.toString(), [
    { headline: HEADLINE, ids: ["a", "b", "c"] },
  ]);
  return { ...f, env: { ...f.env, TOPIC_MODE: "trends" as const, GOOGLE_NEWS_FALLBACK: true } };
}

function clusterFeed(
  base: string,
  stories: readonly { readonly headline: string; readonly ids: readonly string[] }[],
) {
  return `<rss><channel>${stories
    .map(
      ({ headline, ids }) =>
        `<item><title>${headline}</title><description><![CDATA[<ol>${ids
          .map(
            (id, index) =>
              `<li><a href="${base}rss/articles/${id}?oc=5">${headline} 소식 ${id}</a> <font>언론사 ${index}</font></li>`,
          )
          .join("")}</ol>]]></description></item>`,
    )
    .join("")}</channel></rss>`;
}

function approvedSources(root: string) {
  using store = new BlogStore({ root });
  return store.content.listApproved().map((a) => a.sources.map((s) => s.url));
}

test("exhausted Trends publishes a Google News cluster using decoded publisher sources", async () => {
  const f = await newsFixture();
  await run({ command: "daily" }, f.env);
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    ["a", "b", "c"].map((id) => `${f.server.url}news/${id}`),
  ]);
  expect(f.wp.posts).toHaveLength(1);
  const calls = f.state.generationCount;
  await run({ command: "daily" }, f.env);
  expect(f.state.generationCount).toBe(calls);
});

test.each(["http", "signature", "payload"] as const)(
  "a %s decode failure drops only that cluster link",
  async (failure) => {
    const f = await newsFixture();
    switch (failure) {
      case "http":
        f.google.publishers["a"] = 503;
        break;
      case "signature":
        f.google.articlePages["a"] = "<html>no signature</html>";
        break;
      case "payload":
        f.google.malformed = ["a"];
        break;
      default:
        throw new Error(`unexpected failure mode ${String(failure satisfies never)}`);
    }
    await run({ command: "daily" }, f.env);
    expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
      ["b", "c"].map((id) => `${f.server.url}news/${id}`),
    ]);
    expect(f.wp.posts).toHaveLength(1);
  },
);

test("a covered fallback story is skipped without decoding or posting again", async () => {
  const f = await newsFixture();
  await run({ command: "daily" }, f.env);
  f.google.decodes = [];
  const result = await run({ command: "daily", key: "covered", forceNew: true }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect({ posts: f.wp.posts.length, decodes: f.google.decodes }).toEqual({
    posts: 1,
    decodes: [],
  });
});

test("disabled fallback preserves the skipped result and makes no Google requests", async () => {
  const f = await newsFixture();
  const result = await run(
    { command: "daily" },
    {
      ...f.env,
      GOOGLE_NEWS_FALLBACK: settings({ GOOGLE_NEWS_FALLBACK: "false" }).GOOGLE_NEWS_FALLBACK,
    },
  );
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect({ posts: f.wp.posts, sections: f.google.sections }).toEqual({ posts: [], sections: [] });
});

test("Google News fallback defaults to enabled at the environment boundary", () => {
  expect(settings({}).GOOGLE_NEWS_FALLBACK).toBe(true);
});

test("a cluster with one distinct outlet is skipped before decoding", async () => {
  const f = await newsFixture();
  f.google.feed = f.google.feed
    .replaceAll("언론사 1", "언론사 0")
    .replaceAll("언론사 2", "언론사 0");
  const result = await run({ command: "daily" }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect({ posts: f.wp.posts, decodes: f.google.articles }).toEqual({ posts: [], decodes: [] });
});

test("a fallback cluster decodes and fetches at most five outlet links", async () => {
  const f = await newsFixture();
  for (const id of ["d", "e", "f"]) {
    f.google.publishers[id] = `${f.server.url}news/${id}`;
    f.state.news[id] = PAGE;
  }
  f.google.feed = clusterFeed(f.server.url.toString(), [
    { headline: HEADLINE, ids: ["a", "b", "c", "d", "e", "f"] },
  ]);
  await run({ command: "daily" }, f.env);
  expect(f.google.articles).toEqual(["a", "b", "c", "d", "e"]);
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    ["a", "b", "c", "d", "e"].map((id) => `${f.server.url}news/${id}`),
  ]);
});

test("rejected Trends output exhausts into the fallback generation path", async () => {
  const f = await newsFixture();
  const keyword = "가을 단풍 명소";
  f.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel><item><title>${keyword}</title><ht:approx_traffic>1000+</ht:approx_traffic>${["a", "b"].map((id) => `<ht:news_item><ht:news_item_title>${keyword}</ht:news_item_title><ht:news_item_url>${f.server.url}news/${id}</ht:news_item_url></ht:news_item>`).join("")}</item></channel></rss>`;
  f.state.shortTrends = [keyword];
  f.state.expandedRepeats = 20;
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: 300 });
  expect(approvedSources(f.env.BLOG_DATA_DIR)).toEqual([
    ["a", "b", "c"].map((id) => `${f.server.url}news/${id}`),
  ]);
  expect(f.wp.posts).toHaveLength(1);
});

test("fallback article rejection is included in the skipped result", async () => {
  const f = await newsFixture();
  f.state.shortTrends = [HEADLINE];
  const result = await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: 300 });
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [{ keyword: HEADLINE, code: "article-too-short" }],
  });
  expect(f.wp.posts).toEqual([]);
});

test("deny list and safety classification run before any fallback decoding", async () => {
  const f = await newsFixture();
  const denied = "인기 드라마 신규 공개";
  f.google.feed = clusterFeed(f.server.url.toString(), [
    { headline: "대통령 선거 토론", ids: ["denied1", "denied2"] },
    { headline: denied, ids: ["unsafe1", "unsafe2"] },
    { headline: HEADLINE, ids: ["a", "b"] },
  ]);
  f.state.modelDeny = [denied];
  await run({ command: "daily" }, f.env);
  expect({ posts: f.wp.posts.length, decodes: f.google.decodes }).toEqual({
    posts: 1,
    decodes: ["a", "b"],
  });
});

test("a renamed fallback cluster cannot reuse previously cited source revisions", async () => {
  const f = await newsFixture();
  await run({ command: "daily" }, f.env);
  const renamed = "새 연구 장비 발표";
  f.google.feed = clusterFeed(f.server.url.toString(), [
    { headline: renamed, ids: ["a", "b", "c"] },
  ]);
  const result = await run({ command: "daily", key: "same-sources", forceNew: true }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [{ keyword: renamed, code: "no-new-source-revisions" }],
  });
  expect(f.wp.posts).toHaveLength(1);
});

test("fallback attempts at most six distinct clusters once per run", async () => {
  const f = await newsFixture();
  const headlines = Array.from({ length: 7 }, (_, i) => `새 관측 장비 발표 ${i}`);
  f.google.feed = clusterFeed(
    f.server.url.toString(),
    headlines.map((headline) => ({ headline, ids: ["a", "b"] })),
  );
  f.state.shortTrends = headlines;
  const result = await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: 300 });
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: headlines.slice(0, 6).map((keyword) => ({ keyword, code: "article-too-short" })),
  });
  expect(f.google.decodes).toHaveLength(12);
  expect(f.google.sections).toHaveLength(6);
  expect(f.state.classifyCount).toBe(1);
});
