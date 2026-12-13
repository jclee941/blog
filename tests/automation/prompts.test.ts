import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ArticleSchema, BlogStore, digest } from "../../src/core";
import { PROMPTS, promptVersion, readPrompt } from "../../automation/model";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

// A prompt version is derived from the prompt's bytes: a hand-kept map once recorded one version for
// two different article prompts, and left the safety and image prompts without any.
const dir = join(import.meta.dir, "../../prompts");
const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;

test("every prompt file is read with a version derived from its own bytes", async () => {
  expect(readdirSync(dir).toSorted()).toEqual([...PROMPTS].toSorted());
  for (const name of PROMPTS) {
    const bytes = readFileSync(join(dir, name));
    expect(await readPrompt(name)).toEqual({
      text: bytes.toString("utf8"),
      version: `${name.replace(/\.md$/, "")}-${digest(bytes).slice(0, 12)}`,
    });
    expect(promptVersion(name, Buffer.concat([bytes, Buffer.from("\n")]))).not.toBe(
      promptVersion(name, bytes),
    );
  }
});

async function written(mode: "sources" | "trends") {
  const f = await fixture();
  const keyword = "새로운 우주 관측 장비";
  f.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel><item><title>${keyword}</title><ht:approx_traffic>1000+</ht:approx_traffic>${[
    1, 2,
  ]
    .map(
      (i) =>
        `<ht:news_item><ht:news_item_title>${keyword}</ht:news_item_title><ht:news_item_url>${f.server.url}news/a${i}</ht:news_item_url></ht:news_item>`,
    )
    .join("")}</item></channel></rss>`;
  f.state.news = { a1: PAGE, a2: PAGE };
  await run({ command: "daily" }, { ...f.env, TOPIC_MODE: mode });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [article, ...more] = store.content.listApproved();
  expect(more).toEqual([]);
  return { article, post: f.wp.posts[0] };
}

test.each([
  ["sources", "article.md"],
  ["trends", "trend-article.md"],
] as const)("an article written in %s mode records the version of %s", async (mode, name) => {
  const { article, post } = await written(mode);
  const { version } = await readPrompt(name);
  expect(article?.generation.promptVersion).toBe(version);
  expect(post?.content).toBeDefined();
  expect(post?.content).not.toContain(version);
});

// Approved articles stored before versions were derived keep their hand-written ones.
test.each(["article-v7", "trend-article-v16", "trend-article-0123456789ab"])(
  "a stored article with prompt version %s parses",
  (version) => {
    const hash = "a".repeat(64);
    const at = "2026-11-19T00:00:00.000Z";
    const article = ArticleSchema.parse({
      id: "daily-2026-11-19-07",
      slug: "stored-article",
      title: "저장된 글",
      description: "저장된 글의 설명입니다.",
      category: "economy",
      tags: ["저장"],
      language: "ko",
      publishedAt: at,
      updatedAt: at,
      markdown: "본문",
      sources: [
        {
          sourceId: hash,
          url: "https://example.com/a",
          title: "출처",
          fetchedAt: at,
          contentHash: hash,
        },
      ],
      evidence: [{ sourceId: hash, quote: "본문" }],
      generation: { model: "m", promptVersion: version, generatedAt: at },
    });
    expect(article.generation.promptVersion).toBe(version);
  },
);
