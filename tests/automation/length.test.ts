import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { bodyLength } from "../../automation/length";
import { run } from "../../automation/worker";
import { dailyKey, fixture, swallow } from "./fixture";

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
