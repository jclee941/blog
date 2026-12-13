import { expect, spyOn, test } from "bun:test";
import { run } from "../../automation/worker";
import { dailyArticleId, fixture, swallow } from "./fixture";

test("publication uploads two compact illustrations and places the disclosed body image before the second section", async () => {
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
    `</p>\n<figure class="wp-block-image"><img class="wp-image-${body?.id}" src="${body?.source_url}"`,
  );
  expect(post?.content).toContain(
    `<figcaption>다음 섹션 (AI 생성 이미지)</figcaption></figure>\n<h2>다음 섹션</h2>`,
  );
  expect(f.wp.media.map((m) => [m.alt_text, m.caption, m.file.type])).toEqual([
    ["자동화 실행 first 대표 이미지 (AI 생성)", "AI로 생성한 대표 이미지", "image/webp"],
    ["다음 섹션 관련 이미지 (AI 생성)", "다음 섹션 (AI 생성 이미지)", "image/webp"],
  ]);
  expect(featured?.file instanceof File ? featured.file.name : undefined).toBe(
    "cron-concurrency-guide-featured.webp",
  );
  expect(body?.file instanceof File ? body.file.name : undefined).toBe(
    "cron-concurrency-guide-body.webp",
  );
  for (const media of f.wp.media) {
    const metadata = await new Bun.Image(await media.file.arrayBuffer()).metadata();
    expect([metadata.width, metadata.height]).toEqual([1600, 800]);
  }
});

test("a post with four sections spaces two body figures before sections two and four", async () => {
  const f = await fixture();
  const src = `[출처](${f.server.url}source)`;
  f.state.markdown = ["하나", "둘", "셋", "넷"]
    .map((t) => `## ${t}\n${t} 설명 ${src}`)
    .join("\n\n");
  await run({ command: "daily" }, f.env);
  const [featured, body1, body2] = f.wp.media;
  const post = f.wp.posts[0];
  expect({ media: f.wp.media.length, images: f.state.imageCount }).toEqual({ media: 3, images: 3 });
  expect(post?.featured_media).toBe(featured?.id);
  const figure = (media: typeof body1) =>
    `<figure class="wp-block-image"><img class="wp-image-${media?.id}" src="${media?.source_url}"`;
  const idx1 = post?.content.indexOf(figure(body1)) ?? -1;
  const idx2 = post?.content.indexOf(figure(body2)) ?? -1;
  expect(idx1).toBeGreaterThan(-1);
  expect(idx2).toBeGreaterThan(idx1);
  expect(post?.content.indexOf("<h2>둘</h2>")).toBeGreaterThan(idx1);
  expect(post?.content.indexOf("<h2>셋</h2>")).toBeLessThan(idx2);
  expect(post?.content.indexOf("<h2>넷</h2>")).toBeGreaterThan(idx2);
  expect(post?.content.match(/<figure /g)?.length).toBe(2);
});

test.each(["lookup", "generation", "upload"] as const)(
  "image %s failure publishes text and records a distinct warning",
  async (stage) => {
    const f = await fixture();
    f.state.image = stage === "generation" ? "rate" : "valid";
    f.wp.failMediaLookup = stage === "lookup";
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
          articleId: dailyArticleId(f.env.BLOG_DATA_DIR),
          role: "featured",
          cause: { lookup: "http-503", generation: "http-429", upload: "http-500" }[stage],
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
    expect(post?.content).toContain(`src="${body?.source_url}"`);
    expect(post?.content.indexOf("<h2>둘</h2>")).toBeGreaterThan(
      post?.content.indexOf("<figure ") ?? Infinity,
    );
    expect(post?.content.match(/<figure /g)?.length).toBe(1);
    expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        status: "warning",
        code: "article-image-generation-failed",
        articleId: dailyArticleId(f.env.BLOG_DATA_DIR),
        role: "body-2",
        cause: "http-429",
      },
    ]);
  } finally {
    warning.mockRestore();
  }
});

test("illustration briefs drive scene prompts, alt text and captions while malformed briefs fall back", async () => {
  const f = await fixture();
  const src = `[출처](${f.server.url}source)`;
  f.state.markdown = `## 첫째\n첫 문단 ${src}\n\n## 둘째\n둘째 문단 ${src}`;
  f.state.illustrations = [
    {
      scene: "Bright container terminal beside sunlit ocean piers at dawn, crisp editorial framing",
      alt: "아침 햇살이 비치는 무역항 컨테이너 부두 전경",
      caption: "무역항 수출 부두 전경",
    },
    {
      scene: "Invalid <script>alert(1)</script> scene",
      alt: "짧음",
      caption: "잘못된 캡션",
    },
  ];
  await run({ command: "daily" }, f.env);
  expect(f.state.imagePrompts[0]).toContain(
    "Scene to photograph: Bright container terminal beside sunlit ocean piers at dawn",
  );
  expect(f.state.imagePrompts[1]).not.toContain("Scene to photograph:");
  expect(f.wp.media.map((m) => [m.alt_text, m.caption])).toEqual([
    ["아침 햇살이 비치는 무역항 컨테이너 부두 전경", "무역항 수출 부두 전경 (AI 생성 이미지)"],
    ["둘째 관련 이미지 (AI 생성)", "둘째 (AI 생성 이미지)"],
  ]);
  expect(f.wp.posts[0]?.content).toContain("<figcaption>둘째 (AI 생성 이미지)</figcaption>");
});

test("a transient image error retries only the selected model", async () => {
  const f = await fixture();
  f.state.imageTransientOnce = true;
  await run({ command: "daily" }, f.env);
  expect(f.state.imageModels).toEqual(Array<string>(3).fill(f.env.IMAGE_MODEL));
  expect(f.wp.media).toHaveLength(2);
});

test("an unavailable image model publishes the article without attempting another model", async () => {
  const f = await fixture();
  f.state.unknownImageModels = [f.env.IMAGE_MODEL];
  await run({ command: "daily" }, f.env);
  expect(f.state.imageModels).toEqual([f.env.IMAGE_MODEL]);
  expect(f.wp.media).toHaveLength(0);
  expect(f.wp.posts.map(({ status }) => status)).toEqual(["publish"]);
});

test("an explicitly selected OpenAI-compatible image model uploads WebP", async () => {
  const f = await fixture();
  await run({ command: "daily" }, { ...f.env, IMAGE_MODEL: "gpt-image-2.6" });
  expect(f.state.imageModels).toEqual(["gpt-image-2.6", "gpt-image-2.6"]);
  expect(f.wp.media.map(({ file }) => file.type)).toEqual(["image/webp", "image/webp"]);
});

test.each([
  ["text-only", [{ text: "No image" }], "image-empty-response"],
  [
    "thought-only",
    [{ thought: true, inlineData: { mimeType: "image/png" } }],
    "image-empty-response",
  ],
  ["MIME mismatch", [{ inlineData: { mimeType: "image/jpeg" } }], "invalid-image-response"],
  ["non-image MIME", [{ inlineData: { mimeType: "text/plain" } }], "invalid-image-response"],
  [
    "malformed base64",
    [{ inlineData: { mimeType: "image/png", data: "not base64" } }],
    "invalid-image-response",
  ],
  [
    "invalid image bytes",
    [{ inlineData: { mimeType: "image/png", data: "aW52YWxpZA==" } }],
    "image-processing-failed",
  ],
] as const)(
  "a %s Gemini response publishes without media and records its cause",
  async (_case, parts, cause) => {
    const f = await fixture();
    f.state.geminiImageParts = parts.map((part) =>
      "inlineData" in part
        ? { ...part, inlineData: { data: f.state.imageBase64, ...part.inlineData } }
        : part,
    );
    const warning = spyOn(console, "warn");
    try {
      await run({ command: "daily" }, f.env);
      expect(f.state.imageModels).toEqual([f.env.IMAGE_MODEL]);
      expect(f.wp.posts.map(({ status }) => status)).toEqual(["publish"]);
      expect(f.wp.media).toHaveLength(0);
      expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          status: "warning",
          code: "article-image-generation-failed",
          articleId: dailyArticleId(f.env.BLOG_DATA_DIR),
          role: "featured",
          cause,
        },
      ]);
    } finally {
      warning.mockRestore();
    }
  },
);

test("replay, refresh and retry of a lost post response reuse uploaded attachments", async () => {
  const f = await fixture();
  f.wp.loseNextCreateResponse = true;
  await run({ command: "daily" }, f.env).catch(swallow);
  const id = await run({ command: "daily" }, f.env);
  expect(await run({ command: "daily" }, f.env)).toBe(id);
  f.state.revision = "second";
  await run(
    { command: "refresh", articleId: dailyArticleId(f.env.BLOG_DATA_DIR), key: "images-refresh" },
    f.env,
  );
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
  await run(
    { command: "refresh", articleId: dailyArticleId(f.env.BLOG_DATA_DIR), key: "recover-media" },
    f.env,
  );
  expect({ media: f.wp.media.length, images: f.state.imageCount }).toEqual({
    media: 2,
    images: 2,
  });
  expect(f.wp.posts[0]?.featured_media).toBe(f.wp.media[0]?.id);
});

test.each(["refresh", "adopt"] as const)(
  "a media lookup outage leaves the published figures intact until %s can retry",
  async (mode) => {
    const f = await fixture();
    const daily = { command: "daily" } as const;
    f.wp.loseNextCreateResponse = mode === "adopt";
    if (mode === "adopt") {
      expect(await run(daily, f.env).catch((error: unknown) => error)).toMatchObject({
        code: "http-500",
      });
    } else {
      await run(daily, f.env);
    }
    const post = f.wp.posts[0];
    const content = post?.content;
    expect(content).toContain("<figure");
    f.state.revision = "second";
    const update =
      mode === "adopt"
        ? daily
        : ({
            command: "refresh",
            articleId: dailyArticleId(f.env.BLOG_DATA_DIR),
            key: "lookup-retry",
          } as const);
    f.wp.failMediaLookup = true;
    expect(await run(update, f.env).catch((error: unknown) => error)).toMatchObject({
      code: "http-503",
      transient: true,
    });
    expect(post?.content).toBe(content);
    f.wp.failMediaLookup = false;
    expect(await run(update, f.env)).toBe(String(post?.id));
    expect(post?.content).toContain(`src="${f.wp.media[1]?.source_url}"`);
    if (mode === "refresh") expect(post?.title).toContain("second");
    expect(f.wp.posts).toHaveLength(1);
    expect(f.wp.media).toHaveLength(2);
  },
);
