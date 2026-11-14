import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlogStore } from "../../src/core";
import { runAstroBuild, seedApprovedFixtureArticle } from "./helpers";

const JSON_LD = /<script type="application\/ld\+json">([^]*?)<\/script>/g;

function jsonLdBlocks(html: string): unknown[] {
  return [...html.matchAll(JSON_LD)].map((match) => JSON.parse(match[1] ?? ""));
}

type SiteEnv = Omit<Parameters<typeof runAstroBuild>[0], "outputDir" | "cacheDir">;

function buildInto(root: string, options: SiteEnv = {}) {
  const outputDir = join(root, "out");
  runAstroBuild({ outputDir, cacheDir: join(root, "cache"), ...options });
  return outputDir;
}

test("article emits one BlogPosting JSON-LD with real dates and citations; home emits WebSite", () => {
  const root = mkdtempSync(join(tmpdir(), "blog-seo-article-"));
  try {
    using store = new BlogStore({ root, now: () => Date.parse("2026-11-14T12:00:00Z") });
    const { lease, approved } = seedApprovedFixtureArticle(store);
    const build = store.releases.begin(lease);
    runAstroBuild({
      outputDir: build.outputDir,
      cacheDir: join(root, "astro-cache"),
      articlesFile: build.articlesPath,
    });

    const articleHtml = readFileSync(
      join(build.outputDir, `articles/${approved.slug}/index.html`),
      "utf8",
    );
    const blocks = jsonLdBlocks(articleHtml);
    const url = "https://blog.jclee.me/articles/k8s-job-idempotency-guide/";
    expect(blocks).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "BlogPosting",
        headline: approved.title,
        description: approved.description,
        datePublished: "2026-11-14T10:00:00Z",
        dateModified: "2026-11-14T11:15:00Z",
        inLanguage: "ko",
        url,
        mainEntityOfPage: { "@type": "WebPage", "@id": url },
        author: { "@type": "Organization", name: "JCLEE 기술 저널" },
        publisher: { "@type": "Organization", name: "JCLEE 기술 저널" },
        citation: ["https://kubernetes.io/docs/concepts/workloads/controllers/job/"],
      },
    ]);
    expect(articleHtml).toContain('<meta name="twitter:card" content="summary">');
    expect(articleHtml).not.toContain("og:image");

    const homeBlocks = jsonLdBlocks(readFileSync(join(build.outputDir, "index.html"), "utf8"));
    expect(homeBlocks).toMatchObject([{ "@type": "WebSite", url: "https://blog.jclee.me/" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("google-site-verification meta and ads.txt are emitted only for valid values", () => {
  const root = mkdtempSync(join(tmpdir(), "blog-seo-config-"));
  try {
    const valid = buildInto(join(root, "valid"), {
      googleSiteVerification: "AbC_123-xyz_TOKEN",
      adsensePublisherId: "ca-pub-1234567890123456",
      adsenseEnabled: "false",
    });
    expect(readFileSync(join(valid, "index.html"), "utf8")).toContain(
      '<meta name="google-site-verification" content="AbC_123-xyz_TOKEN">',
    );
    expect(readFileSync(join(valid, "ads.txt"), "utf8")).toBe(
      "google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n",
    );
    expect(readFileSync(join(valid, "index.html"), "utf8")).not.toContain("googlesyndication");

    const invalid = buildInto(join(root, "invalid"), {
      googleSiteVerification: 'bad token"><script>',
      adsensePublisherId: "pub-123",
    });
    expect(readFileSync(join(invalid, "index.html"), "utf8")).not.toContain(
      "google-site-verification",
    );
    expect(existsSync(join(invalid, "ads.txt"))).toBe(false);

    const unset = buildInto(join(root, "unset"));
    expect(existsSync(join(unset, "ads.txt"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
