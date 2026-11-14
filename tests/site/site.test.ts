import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlogStore } from "../../src/core";
import { renderSafeMarkdown } from "../../src/components/markdown";
import { resolveAdSenseConfig } from "../../src/components/site-data";
import { runAstroBuild, seedApprovedFixtureArticle } from "./helpers";

test("empty bootstrap build produces all required static routes without fake posts or ad scripts", () => {
  const root = mkdtempSync(join(tmpdir(), "blog-site-empty-"));
  try {
    using store = new BlogStore({ root, now: () => Date.parse("2026-11-14T12:00:00Z") });
    const lease = store.acquire("site-empty-test");
    const build = store.releases.begin(lease);
    const cacheDir = join(root, "astro-cache");

    runAstroBuild({
      outputDir: build.outputDir,
      cacheDir,
    });

    const prepared = store.releases.prepare(lease, build.id);
    expect(prepared.status).toBe("prepared");

    const releasePublic = join(root, "releases", build.id, "public");
    const homeHtml = readFileSync(join(releasePublic, "index.html"), "utf8");
    const aboutHtml = readFileSync(join(releasePublic, "about/index.html"), "utf8");
    const privacyHtml = readFileSync(join(releasePublic, "privacy/index.html"), "utf8");
    const notFoundHtml = readFileSync(join(releasePublic, "404.html"), "utf8");
    const rssXml = readFileSync(join(releasePublic, "rss.xml"), "utf8");
    const sitemapXml = readFileSync(join(releasePublic, "sitemap.xml"), "utf8");
    const robotsLines = readFileSync(join(releasePublic, "robots.txt"), "utf8").trim().split("\n");

    expect(homeHtml).toContain("현재 발행된 기술 기록이 없습니다");
    expect(homeHtml).toContain('<link rel="canonical" href="https://blog.jclee.me/">');
    expect(homeHtml).not.toContain("pagead2.googlesyndication.com");
    expect(homeHtml).not.toContain("ca-pub-");

    expect(aboutHtml).toContain("소개 및 편집 원칙");
    expect(aboutHtml).toContain("자동 검증의 한계 고지");
    expect(privacyHtml).toContain("개인정보처리방침");
    expect(privacyHtml).toContain("비활성 (현재 광고 스크립트를 로드하지 않음)");
    expect(notFoundHtml).toContain("찾을 수 없습니다 (404)");

    expect(rssXml).toContain('<rss version="2.0"');
    expect(rssXml).not.toContain("<item>");
    expect(sitemapXml).toContain("<loc>https://blog.jclee.me/category/developer-tools/</loc>");
    expect(sitemapXml).toContain("<loc>https://blog.jclee.me/category/server-operation/</loc>");
    expect(sitemapXml).toContain("<loc>https://blog.jclee.me/category/automation/</loc>");
    expect(robotsLines).toEqual([
      "User-agent: *",
      "Allow: /",
      "Sitemap: https://blog.jclee.me/sitemap.xml",
    ]);
    expect(existsSync(join(releasePublic, "articles"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release build with approved fixture article renders citations, dates, feeds, and prepares cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "blog-site-article-"));
  try {
    using store = new BlogStore({ root, now: () => Date.parse("2026-11-14T12:00:00Z") });
    const { lease, source, approved } = seedApprovedFixtureArticle(store);

    const build = store.releases.begin(lease);
    runAstroBuild({
      outputDir: build.outputDir,
      cacheDir: join(root, "astro-cache"),
      articlesFile: build.articlesPath,
    });

    const prepared = store.releases.prepare(lease, build.id);
    const promoted = store.releases.promote(lease, build.id);
    expect(prepared.status).toBe("prepared");
    expect(promoted.status).toBe("active");

    const releasePublic = join(root, "releases", build.id, "public");
    const articleHtml = readFileSync(
      join(releasePublic, `articles/${approved.slug}/index.html`),
      "utf8",
    );
    const categoryHtml = readFileSync(
      join(releasePublic, "category/server-operation/index.html"),
      "utf8",
    );
    const emptyCategoryHtml = readFileSync(
      join(releasePublic, "category/developer-tools/index.html"),
      "utf8",
    );
    const rssXml = readFileSync(join(releasePublic, "rss.xml"), "utf8");
    const sitemapXml = readFileSync(join(releasePublic, "sitemap.xml"), "utf8");

    expect(articleHtml).toContain(approved.title);
    expect(articleHtml).toContain("https://kubernetes.io/docs/concepts/workloads/controllers/job/");
    expect(articleHtml).toContain(source.contentHash);
    expect(articleHtml).toContain("2026년 11월 14일");
    expect(articleHtml).toContain("2026-11-14 10:00 UTC");
    expect(articleHtml).toContain("2026-11-14 11:15 UTC");
    expect(articleHtml).toContain(
      "A Job creates one or more Pods and will continue to retry execution",
    );
    expect(articleHtml).toContain(
      '<link rel="canonical" href="https://blog.jclee.me/articles/k8s-job-idempotency-guide/">',
    );

    expect(categoryHtml).toContain(approved.title);
    expect(emptyCategoryHtml).toContain("개발 도구 분류에 발행된 기록이 없습니다");
    expect(rssXml).toContain("https://blog.jclee.me/articles/k8s-job-idempotency-guide/");
    expect(sitemapXml).toContain(
      "<loc>https://blog.jclee.me/articles/k8s-job-idempotency-guide/</loc>",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("markdown renderer escapes raw HTML and strips unsafe link schemes while preserving valid formatting", () => {
  const rendered = renderSafeMarkdown(
    [
      "# 최상위 제목은 h2로 강등",
      "",
      '본문 <script>alert("xss")</script> 및 <img src=x onerror=alert(1)> 태그 차단.',
      "",
      "[위험 링크](javascript:alert(1)) 와 [안전한 링크](https://blog.jclee.me/about/)",
    ].join("\n"),
  );

  expect(rendered).toContain("<h2>최상위 제목은 h2로 강등</h2>");
  expect(rendered).not.toContain("<h1");
  expect(rendered).not.toContain("<script>");
  expect(rendered).not.toContain("<img");
  expect(rendered).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  expect(rendered).not.toContain("javascript:");
  expect(rendered).toContain(
    '<a href="https://blog.jclee.me/about/" rel="noopener noreferrer">안전한 링크</a>',
  );
});

test("AdSense configuration enables ad script only when ADSENSE_ENABLED is true and publisher ID matches ca-pub format", () => {
  expect(resolveAdSenseConfig({})).toEqual({ enabled: false });
  expect(resolveAdSenseConfig({ ADSENSE_ENABLED: "true" })).toEqual({ enabled: false });
  expect(
    resolveAdSenseConfig({ ADSENSE_ENABLED: "true", ADSENSE_PUBLISHER_ID: "invalid-id" }),
  ).toEqual({ enabled: false });
  expect(
    resolveAdSenseConfig({
      ADSENSE_ENABLED: "false",
      ADSENSE_PUBLISHER_ID: "ca-pub-1234567890123456",
    }),
  ).toEqual({ enabled: false });
  expect(
    resolveAdSenseConfig({
      ADSENSE_ENABLED: "true",
      ADSENSE_PUBLISHER_ID: "ca-pub-1234567890123456",
    }),
  ).toEqual({
    enabled: true,
    publisherId: "ca-pub-1234567890123456",
  });
});
