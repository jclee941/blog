import { expect, spyOn, test } from "bun:test";
import { run } from "../../automation/worker";
import { dailyId, fixture, swallow } from "./fixture";

test("publication uploads two compact illustrations and places the disclosed body image after the first section", async () => {
  const f = await fixture();
  f.state.imageBase64 = await new Bun.Image(Buffer.from(f.state.imageBase64, "base64"))
    .resize(2048, 1024)
    .png()
    .toBase64();
  f.state.markdown = `## 첫 섹션\n첫 설명 [출처](${f.server.url}source)\n\n### 세부 내용\n자세한 설명 [출처](${f.server.url}source)\n\n## 다음 섹션\n다음 설명 [출처](${f.server.url}source)`;
  await run({ command: "daily" }, f.env);
  const [featured, body] = f.wp.media;
  const post = f.wp.posts[0];
  expect(f.wp.media).toHaveLength(2);
  expect(post?.featured_media).toBe(featured?.id);
  expect(post?.content).toContain(
    `</p>\n<figure class="wp-block-image"><img src="${body?.source_url}"`,
  );
  expect(post?.content).toContain(
    `<figcaption>AI로 생성한 이미지</figcaption></figure>\n<h2>다음 섹션</h2>`,
  );
  expect(f.wp.media.map((m) => [m.alt_text, m.file.type])).toEqual([
    ["자동화 실행 first 주제를 추상적으로 표현한 일러스트", "image/webp"],
    ["자동화 실행 first 주제를 추상적으로 표현한 일러스트", "image/webp"],
  ]);
  for (const media of f.wp.media) {
    const metadata = await new Bun.Image(await media.file.arrayBuffer()).metadata();
    expect([metadata.width, metadata.height]).toEqual([1600, 800]);
  }
});

test("a post with four sections gets a figure before each of sections two to four", async () => {
  const f = await fixture();
  const src = `[출처](${f.server.url}source)`;
  f.state.markdown = ["하나", "둘", "셋", "넷"]
    .map((t) => `## ${t}\n${t} 설명 ${src}`)
    .join("\n\n");
  await run({ command: "daily" }, f.env);
  const [featured, ...body] = f.wp.media;
  const post = f.wp.posts[0];
  expect({ media: f.wp.media.length, images: f.state.imageCount }).toEqual({ media: 4, images: 4 });
  expect(post?.featured_media).toBe(featured?.id);
  const figure = (url: string | undefined) => `<figure class="wp-block-image"><img src="${url}"`;
  for (const [i, title] of ["둘", "셋", "넷"].entries()) {
    const at = post?.content.indexOf(figure(body[i]?.source_url)) ?? -1;
    expect(at, title).toBeGreaterThan(-1);
    expect(post?.content.indexOf(`<h2>${title}</h2>`), title).toBeGreaterThan(at);
  }
  expect(post?.content.match(/<figure /g)?.length).toBe(3);
});

test.each(["generation", "upload"] as const)(
  "image %s failure publishes text and records a distinct warning",
  async (stage) => {
    const f = await fixture();
    f.state.image = stage === "generation" ? "rate" : "valid";
    f.wp.failMediaUpload = stage === "upload";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run({ command: "daily" }, f.env);
      expect(f.wp.posts.map((p) => p.status)).toEqual(["publish"]);
      expect(f.wp.posts[0]?.featured_media).toBeUndefined();
      expect(f.wp.posts[0]?.content).not.toContain("<figure");
      expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          status: "warning",
          code: `article-image-${stage}-failed`,
          articleId: dailyId(),
          role: "featured",
          cause: stage === "generation" ? "http-429" : "http-500",
        },
      ]);
    } finally {
      warning.mockRestore();
    }
  },
);

test("a failed later body figure keeps the featured image and the figures before it", async () => {
  const f = await fixture();
  const src = `[출처](${f.server.url}source)`;
  f.state.markdown = ["하나", "둘", "셋", "넷"]
    .map((t) => `## ${t}\n${t} 설명 ${src}`)
    .join("\n\n");
  f.state.imagesBeforeFailure = 2;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await run({ command: "daily" }, f.env);
    const [featured, body] = f.wp.media;
    const post = f.wp.posts[0];
    expect(f.wp.media).toHaveLength(2);
    expect(post?.featured_media).toBe(featured?.id);
    expect(post?.content).toContain(
      `<figure class="wp-block-image"><img src="${body?.source_url}"`,
    );
    expect(post?.content.indexOf("<h2>둘</h2>")).toBeGreaterThan(
      post?.content.indexOf("<figure ") ?? Infinity,
    );
    expect(post?.content.match(/<figure /g)?.length).toBe(1);
    expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        status: "warning",
        code: "article-image-generation-failed",
        articleId: dailyId(),
        role: "body-2",
        cause: "http-429",
      },
    ]);
  } finally {
    warning.mockRestore();
  }
});

test("replay, refresh and retry of a lost post response reuse uploaded attachments", async () => {
  const f = await fixture();
  f.wp.loseNextCreateResponse = true;
  await run({ command: "daily" }, f.env).catch(swallow);
  const id = await run({ command: "daily" }, f.env);
  expect(await run({ command: "daily" }, f.env)).toBe(id);
  f.state.revision = "second";
  await run({ command: "refresh", articleId: dailyId(), key: "images-refresh" }, f.env);
  expect({
    posts: f.wp.posts.length,
    media: f.wp.media.length,
    images: f.state.imageCount,
  }).toEqual({
    posts: 1,
    media: 2,
    images: 2,
  });
});

test("a lost upload response is recovered by attachment slug on refresh", async () => {
  const f = await fixture();
  f.wp.loseNextMediaResponse = true;
  await run({ command: "daily" }, f.env);
  await run({ command: "refresh", articleId: dailyId(), key: "recover-media" }, f.env);
  expect({ media: f.wp.media.length, images: f.state.imageCount }).toEqual({
    media: 2,
    images: 2,
  });
  expect(f.wp.posts[0]?.featured_media).toBe(f.wp.media[0]?.id);
});
