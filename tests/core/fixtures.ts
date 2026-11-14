import { onTestFinished } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArticleSchema, BlogStore } from "../../src/core";
import type { Build, Source } from "../../src/core";

export function fixture() {
  const root = mkdtempSync(join(tmpdir(), "blog-core-"));
  const clock = { now: Date.parse("2026-11-14T12:00:00Z") };
  const store = new BlogStore({ root, now: () => clock.now });
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, clock, store };
}

export const sourceInput = {
  url: "https://example.com/official-release",
  title: "Test documentation",
  fetchedAt: "2026-11-14T10:00:00Z",
  publishedAt: "2026-11-13T10:00:00Z",
  content: "The documented command runs one task at a time.",
} as const;

export function article(source: Source) {
  return ArticleSchema.parse({
    id: "test-article",
    slug: "test-article",
    title: "Test article",
    description: "Storage test fixture, never production content.",
    category: "automation",
    tags: ["test"],
    language: "ko",
    publishedAt: "2026-11-14T11:00:00Z",
    updatedAt: "2026-11-14T11:00:00Z",
    markdown:
      "A documented command runs one task at a time. [Source](https://example.com/official-release)",
    sources: [
      {
        sourceId: source.id,
        url: source.url,
        title: source.title,
        fetchedAt: source.fetchedAt,
        contentHash: source.contentHash,
      },
    ],
    evidence: [{ sourceId: source.id, quote: "runs one task at a time" }],
    generation: {
      model: "test-fixture",
      promptVersion: "test-v1",
      generatedAt: "2026-11-14T10:30:00Z",
    },
  });
}

export function builtFiles(build: Build, slugs: readonly string[] = []): void {
  for (const path of [
    "index.html",
    "404.html",
    "about/index.html",
    "privacy/index.html",
    "rss.xml",
    "sitemap.xml",
    "robots.txt",
    "category/developer-tools/index.html",
    "category/server-operation/index.html",
    "category/automation/index.html",
    ...slugs.map((slug) => `articles/${slug}/index.html`),
  ]) {
    const full = join(build.outputDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `Test fixture: ${path}`);
  }
}
