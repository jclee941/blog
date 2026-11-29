import { expect, test } from "bun:test";
import { ArticleSchema, HttpUrlSchema } from "../../src/core";

// Model output carries URLs; an unparsable one must be a validation issue (retryable model output),
// never a TypeError that the worker can only report as an operational failure.
test.each(["https://exa mple.com/", "https://", "not a url", "http://[::1"])(
  "rejects the unparsable URL %p without throwing",
  (value) => {
    expect(HttpUrlSchema.safeParse(value).success).toBe(false);
  },
);

test("rejects credentials and non-http schemes, accepts plain https", () => {
  expect(HttpUrlSchema.safeParse("https://user:pw@example.com/").success).toBe(false);
  expect(HttpUrlSchema.safeParse("ftp://example.com/").success).toBe(false);
  expect(HttpUrlSchema.safeParse("https://example.com/a?b=c").success).toBe(true);
});

const hash = "b".repeat(64);
const stored = {
  id: "key-points",
  slug: "key-points",
  title: "핵심 요약",
  description: "요약 필드 검사",
  category: "tech",
  tags: ["요약"],
  language: "ko",
  publishedAt: "2026-11-19T00:00:00.000Z",
  updatedAt: "2026-11-19T00:00:00.000Z",
  markdown: "본문",
  sources: [
    {
      sourceId: hash,
      url: "https://example.com/a",
      title: "출처",
      fetchedAt: "2026-11-19T00:00:00.000Z",
      contentHash: hash,
    },
  ],
  evidence: [{ sourceId: hash, quote: "본문" }],
  generation: { model: "m", promptVersion: "p", generatedAt: "2026-11-19T00:00:00.000Z" },
};

test("key points are optional: articles stored before them still parse", () => {
  expect(ArticleSchema.safeParse(stored).success).toBe(true);
  expect(ArticleSchema.safeParse({ ...stored, keyPoints: ["하나", "둘"] }).success).toBe(true);
  expect(ArticleSchema.safeParse({ ...stored, keyPoints: ["하나", "둘", "셋"] }).success).toBe(
    true,
  );
});

test.each([
  ["one line", ["하나"]],
  ["four lines", ["하나", "둘", "셋", "넷"]],
  ["a line over 80 characters", ["하나", "가".repeat(81)]],
  ["a Markdown link", ["하나", "[둘](https://example.com/)"]],
  ["a bare URL", ["하나", "https://example.com/ 참고"]],
  ["angle brackets", ["하나", "<b>둘</b>"]],
])("key points with %s are rejected", (_label, keyPoints) => {
  expect(ArticleSchema.safeParse({ ...stored, keyPoints }).success).toBe(false);
});

test("illustration briefs are optional and reject markup or URLs", () => {
  const valid = {
    scene: "Sunlit harbor crane unloading cargo containers at golden hour, editorial framing",
    alt: "수출 물류가 선적되는 항만 풍경 이미지",
    caption: "수출 항만 현장",
  };
  expect(ArticleSchema.safeParse({ ...stored, illustrations: [valid] }).success).toBe(true);
  expect(
    ArticleSchema.safeParse({
      ...stored,
      illustrations: [{ ...valid, scene: "Look at https://example.com/scene for details" }],
    }).success,
  ).toBe(false);
  expect(
    ArticleSchema.safeParse({
      ...stored,
      illustrations: [{ ...valid, alt: "<b>잘못된</b> 대체 텍스트" }],
    }).success,
  ).toBe(false);
});
