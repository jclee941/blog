import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { bodyLength } from "../../automation/length";
import { run } from "../../automation/worker";
import { dailyKey, fixture, swallow } from "./fixture";

/** One trend whose news pages all yield article text: `news` sources reach the model. */
async function trendWithSources(news: number) {
  const f = await fixture();
  const pages = Array.from({ length: news }, (_, i) => `n${i + 1}`);
  f.state.feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:ht="https://trends.google.com/trending/rss" version="2.0"><channel><title>Daily Search Trends</title>
<item><title>가을 단풍 명소</title><ht:approx_traffic>500+</ht:approx_traffic>${pages.map((n) => `<ht:news_item><ht:news_item_title>가을 단풍 명소 소식 ${n}</ht:news_item_title><ht:news_item_snippet/><ht:news_item_url>${f.server.url}news/${n}</ht:news_item_url><ht:news_item_source>뉴스</ht:news_item_source></ht:news_item>`).join("")}</item>
</channel></rss>`;
  f.state.news = Object.fromEntries(
    pages.map((n) => [
      n,
      `<html><body><article><h1>단풍</h1>${"<p>가을 단풍 명소에 관한 기사 본문 문단입니다. 관련 내용과 배경을 설명합니다.</p>".repeat(8)}</article></body></html>`,
    ]),
  );
  f.state.citeOne = true;
  return { ...f, env: { ...f.env, TOPIC_MODE: "trends" as const } };
}

const referenceCount = (content: string | undefined) =>
  [...((content ?? "").split("<h2>참고 자료</h2>")[1] ?? "").matchAll(/<li>/g)].length;

// 18 Korean characters per repeat, so one repeat is far below 300 and twenty clear it.
const LONG = 20;
const MIN = 300;

test("a short article is expanded once and the fuller version is published", async () => {
  const f = await fixture();
  f.state.expandedRepeats = LONG;
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: MIN });
  expect({
    posts: f.wp.posts.length,
    generations: f.state.generationCount,
    expansions: f.state.expansions,
  }).toEqual({ posts: 1, generations: 2, expansions: 1 });
});

test("an expansion the primary model leaves short is expanded once more by the first fallback model", async () => {
  const f = await fixture();
  f.state.expandedRepeats = LONG;
  f.state.shortModels = [f.env.LLM_MODEL];
  await run(
    { command: "daily" },
    { ...f.env, MIN_ARTICLE_CHARS: MIN, LLM_FALLBACK_MODEL: ["fixture-second", "fixture-third"] },
  );
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect({
    posts: f.wp.posts.length,
    expansions: f.state.expansions,
    models: f.state.models,
    published: store.content.listApproved().map((a) => a.generation.model),
  }).toEqual({
    posts: 1,
    expansions: 2,
    models: [f.env.LLM_MODEL, f.env.LLM_MODEL, "fixture-second"],
    published: ["fixture-second"],
  });
});

test("an article that is long enough is published without an expansion request", async () => {
  const f = await fixture();
  f.state.repeats = LONG;
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: MIN });
  expect({ posts: f.wp.posts.length, expansions: f.state.expansions }).toEqual({
    posts: 1,
    expansions: 0,
  });
});

test("sources mode: an article still short after expansion fails retryably and posts nothing", async () => {
  const f = await fixture();
  f.state.expandedRepeats = 2;
  await run({ command: "daily" }, { ...f.env, MIN_ARTICLE_CHARS: MIN }).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect({
    job: store.jobs.get(dailyKey()),
    posts: f.wp.posts.length,
    generations: f.state.generationCount,
  }).toMatchObject({
    job: { status: "retryable", error: "article-too-short" },
    posts: 0,
    generations: 2,
  });
});

test("body length ignores the sources list, URLs, link targets, code and markup", () => {
  const prose = "가".repeat(100);
  const url = `https://example.com/${"x".repeat(500)}`;
  expect([
    bodyLength(prose),
    bodyLength(`## 제목\n\n${prose}`),
    bodyLength(`[${"나".repeat(10)}](${url})`),
    bodyLength(`${prose} ${url}`),
    bodyLength(`${prose}\n\n## 참고 자료\n- [${"다".repeat(500)}](${url})`),
    bodyLength(`\`\`\`bash\nbun run build\n\`\`\`\n${prose}`),
  ]).toEqual([100, 102, 10, 100, 100, 100]);
});

test("an article citing one of three sources is asked once to use them all, and that version is published", async () => {
  const f = await trendWithSources(3);
  await run({ command: "daily" }, f.env);
  expect({
    broadenings: f.state.broadenings,
    generations: f.state.generationCount,
    references: f.wp.posts.map((p) => referenceCount(p.content)),
  }).toEqual({ broadenings: 1, generations: 2, references: [3] });
});

test.each([
  ["an unusable", "invalid"],
  ["a single-source", "one"],
] as const)(
  "%s reply to the request for more sources keeps and publishes the first draft",
  async (_label, reply) => {
    const f = await trendWithSources(3);
    f.state.broadened = reply;
    await run({ command: "daily" }, f.env);
    expect({
      broadenings: f.state.broadenings,
      references: f.wp.posts.map((p) => referenceCount(p.content)),
    }).toEqual({ broadenings: 1, references: [1] });
  },
);

test("an article citing one of two supplied sources is published without asking for more", async () => {
  const f = await trendWithSources(2);
  await run({ command: "daily" }, f.env);
  expect({
    broadenings: f.state.broadenings,
    references: f.wp.posts.map((p) => referenceCount(p.content)),
  }).toEqual({ broadenings: 0, references: [1] });
});
