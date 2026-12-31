#!/usr/bin/env bun
/**
 * Parity verification CLI for blog.jclee.me on Cloudflare Workers.
 *
 * Usage:
 *   bun run cloudflare/scripts/verify-parity.ts <baseUrl> \
 *     [--check-apex] [--retired-sample=20] [--retired-slugs-file=<path>] \
 *     [--admin-url=...] [--indexnow-key=...]
 */

import { existsSync, readFileSync } from "node:fs";

interface VerifyOptions {
  readonly baseUrl: string;
  readonly checkApex: boolean;
  readonly retiredSample: number;
  readonly retiredSlugsFile: string | null;
  readonly adminUrl: string | null;
  readonly indexNowKey: string | null;
}

interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const REQUIRED_PAGES = [
  "/about/",
  "/subscribe/",
  "/housing-subscription-schedule/",
  "/housing-subscription-score/",
  "/loan-calculator/",
  "/contact/",
  "/privacy-policy/",
] as const;

const CALCULATOR_PAGES = new Set<string>(["/housing-subscription-score/", "/loan-calculator/"]);

const SCHEDULE_PAGES = new Set<string>(["/housing-subscription-schedule/"]);

const EXCLUDED_POST_PREFIXES = [
  "/category/",
  "/tag/",
  "/page/",
  "/author/",
  "/wp-",
  "/housing/",
] as const;

function readIndexNowKeyFromEnv(): string | null {
  const key = process.env["INDEXNOW_KEY"]?.trim();
  return key ? key : null;
}

function parseArgs(argv: readonly string[]): VerifyOptions {
  let baseUrlRaw = "";
  let checkApex = false;
  let retiredSample = 20;
  let retiredSlugsFile: string | null = null;
  let adminUrl: string | null = null;
  let indexNowKey: string | null = null;

  for (const arg of argv) {
    if (arg === "--check-apex") {
      checkApex = true;
    } else if (arg.startsWith("--retired-sample=")) {
      const n = Number(arg.slice("--retired-sample=".length));
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid --retired-sample value: ${arg}`);
      }
      retiredSample = n;
    } else if (arg.startsWith("--retired-slugs-file=")) {
      retiredSlugsFile = arg.slice("--retired-slugs-file=".length).trim() || null;
    } else if (arg.startsWith("--admin-url=")) {
      adminUrl = arg.slice("--admin-url=".length).trim().replace(/\/+$/, "") || null;
    } else if (arg.startsWith("--indexnow-key=")) {
      indexNowKey = arg.slice("--indexnow-key=".length).trim() || null;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run cloudflare/scripts/verify-parity.ts <baseUrl> " +
          "[--check-apex] [--retired-sample=20] [--retired-slugs-file=<path>] " +
          "[--admin-url=...] [--indexnow-key=...]",
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!baseUrlRaw) {
      baseUrlRaw = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (!baseUrlRaw) {
    throw new Error("Missing required <baseUrl> argument");
  }
  const parsed = new URL(baseUrlRaw);
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;

  return {
    baseUrl,
    checkApex,
    retiredSample,
    retiredSlugsFile,
    adminUrl,
    indexNowKey: indexNowKey ?? readIndexNowKeyFromEnv(),
  };
}

function extractSitemapUrls(xml: string): string[] {
  const urls: string[] = [];
  const regex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const loc = match[1];
    if (loc) urls.push(decodeXmlEntities(loc));
  }
  return urls;
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function extractUploadUrls(html: string): string[] {
  const found = new Set<string>();
  const regex = /(?:src|href)=["']((?:https?:\/\/[^"']+)?\/wp-content\/uploads\/[^"'\s)]+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    try {
      const u = raw.startsWith("/") ? raw : new URL(raw).pathname;
      if (/\.(?:webp|png|jpe?g|gif|svg|avif)(?:\?|$)/i.test(u)) {
        found.add(u);
      }
    } catch {
      // Ignore malformed attribute URL.
    }
  }
  return [...found];
}

async function fetchText(
  url: string,
  redirect: RequestRedirect = "follow",
): Promise<{ status: number; headers: Headers; body: string }> {
  const res = await fetch(url, {
    method: "GET",
    redirect,
    headers: { "User-Agent": "blog-cf-parity-check/1.0" },
  });
  const body = await res.text();
  return { status: res.status, headers: res.headers, body };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const results: CheckResult[] = [];
  const record = (name: string, ok: boolean, detail: string) => {
    results.push({ name, ok, detail });
  };

  // 1. Homepage check.
  const home = await fetchText(`${opts.baseUrl}/`);
  const homeRequired = [
    "오늘의 온도",
    "bm-home-schedule",
    "bm-home-hubs",
    "blog-magazine.css",
    "application/ld+json",
    "G-KQED2C9VRH",
    "ca-pub-9262018159348215",
  ];
  const homeMissing = homeRequired.filter((needle) => !home.body.includes(needle));
  record(
    "homepage",
    home.status === 200 && homeMissing.length === 0,
    home.status !== 200
      ? `status=${home.status}`
      : homeMissing.length > 0
        ? `missing=${homeMissing.join(",")}`
        : "status=200 all markers present",
  );

  // 2. Stylesheet check.
  const css = await fetchText(`${opts.baseUrl}/wp-content/mu-plugins/blog-magazine.css`);
  const cssType = css.headers.get("content-type") ?? "";
  record(
    "stylesheet",
    css.status === 200 && cssType.toLowerCase().includes("text/css"),
    `status=${css.status} content-type=${cssType}`,
  );

  // 3. ads.txt check.
  const ads = await fetchText(`${opts.baseUrl}/ads.txt`);
  record(
    "ads.txt",
    ads.status === 200 && ads.body.includes("pub-9262018159348215"),
    `status=${ads.status} hasPublisher=${ads.body.includes("pub-9262018159348215")}`,
  );

  // 4. IndexNow key check.
  if (opts.indexNowKey) {
    const idx = await fetchText(`${opts.baseUrl}/${opts.indexNowKey}.txt`);
    record(
      "indexnow-key",
      idx.status === 200 && idx.body.trim().includes(opts.indexNowKey),
      `status=${idx.status}`,
    );
  } else {
    record("indexnow-key", false, "indexnow key not found in repo and --indexnow-key not supplied");
  }

  // 5. robots.txt check.
  const robots = await fetchText(`${opts.baseUrl}/robots.txt`);
  record(
    "robots.txt",
    robots.status === 200 && robots.body.includes("wp-sitemap.xml"),
    `status=${robots.status} hasSitemapRef=${robots.body.includes("wp-sitemap.xml")}`,
  );

  // 6. wp-sitemap.xml check.
  const sitemap = await fetchText(`${opts.baseUrl}/wp-sitemap.xml`);
  const sitemapUrls = extractSitemapUrls(sitemap.body);
  const sitemapPaths = sitemapUrls.map((raw) => {
    try {
      return new URL(raw).pathname;
    } catch {
      return raw;
    }
  });
  const requiredInSitemap = [
    "/housing-subscription-schedule/",
    "/housing-subscription-score/",
    "/loan-calculator/",
  ];
  const missingSitemapPaths = requiredInSitemap.filter((p) => !sitemapPaths.includes(p));
  const hasUrlset = sitemap.body.includes("<urlset");
  record(
    "wp-sitemap.xml",
    sitemap.status === 200 &&
      hasUrlset &&
      missingSitemapPaths.length === 0 &&
      sitemapPaths.length > 0,
    sitemap.status !== 200
      ? `status=${sitemap.status}`
      : `urls=${sitemapPaths.length} hasUrlset=${hasUrlset} missing=${missingSitemapPaths.join(",") || "none"}`,
  );

  // 7. RSS feed check.
  const feed = await fetchText(`${opts.baseUrl}/feed/`);
  const feedOk = feed.status === 200 && feed.body.includes("<rss") && feed.body.includes("<item>");
  record(
    "feed",
    feedOk,
    `status=${feed.status} hasRss=${feed.body.includes("<rss")} hasItem=${feed.body.includes("<item>")}`,
  );

  // 8. 410 Gone endpoints.
  for (const path of ["/news-sitemap.xml", "/wp-sitemap-users-1.xml"]) {
    const res = await fetch(`${opts.baseUrl}${path}`, { method: "GET", redirect: "manual" });
    await res.body?.cancel();
    record(`gone:${path}`, res.status === 410, `status=${res.status}`);
  }

  // 9. 403 Forbidden security endpoints.
  for (const path of ["/.env", "/wp-config.php", "/xmlrpc.php"]) {
    const res = await fetch(`${opts.baseUrl}${path}`, { method: "GET", redirect: "manual" });
    await res.body?.cancel();
    record(`forbidden:${path}`, res.status === 403, `status=${res.status}`);
  }

  // 10. Required 7 pages.
  for (const pagePath of REQUIRED_PAGES) {
    const res = await fetchText(`${opts.baseUrl}${pagePath}`);
    const missing: string[] = [];
    if (CALCULATOR_PAGES.has(pagePath)) {
      if (!res.body.includes("bm-calc")) missing.push("bm-calc");
      if (!res.body.includes("bm-data")) missing.push("bm-data");
    }
    if (SCHEDULE_PAGES.has(pagePath)) {
      if (!res.body.includes("bm-schedule-filter")) missing.push("bm-schedule-filter");
      if (!res.body.includes("bm-data")) missing.push("bm-data");
    }
    record(
      `page:${pagePath}`,
      res.status === 200 && missing.length === 0,
      res.status !== 200
        ? `status=${res.status}`
        : missing.length > 0
          ? `missing=${missing.join(",")}`
          : "ok",
    );
  }

  // 11. Every published post URL in wp-sitemap.xml + sample 10 posts' upload images.
  const requiredPageSet = new Set<string>(REQUIRED_PAGES);
  const postPaths = [...new Set(sitemapPaths)].filter((p) => {
    if (p === "/" || requiredPageSet.has(p)) return false;
    return !EXCLUDED_POST_PREFIXES.some((prefix) => p.startsWith(prefix));
  });

  const failedPosts: string[] = [];
  const imageSamplePaths = new Set<string>();
  let checkedPosts = 0;

  for (const postPath of postPaths) {
    const res = await fetchText(`${opts.baseUrl}${postPath}`);
    checkedPosts += 1;
    const hasArticleLd =
      res.body.includes('"@type":"Article"') || res.body.includes('"@type": "Article"');
    const hasOgTitle =
      res.body.includes('property="og:title"') || res.body.includes("property='og:title'");
    if (res.status !== 200 || !hasArticleLd || !hasOgTitle) {
      failedPosts.push(`${postPath}(status=${res.status},ld=${hasArticleLd},og=${hasOgTitle})`);
    }
    if (imageSamplePaths.size < 10) {
      const imgs = extractUploadUrls(res.body);
      if (imgs.length > 0) {
        for (const img of imgs) imageSamplePaths.add(img);
      }
    }
  }

  record(
    "sitemap-posts",
    postPaths.length > 0 && failedPosts.length === 0,
    postPaths.length === 0
      ? "no post URLs found in sitemap"
      : `checked=${checkedPosts} failed=${failedPosts.length}${failedPosts.length > 0 ? ` sample=${failedPosts.slice(0, 5).join("; ")}` : ""}`,
  );

  // 11b. Optional apartment complex detail pages (/housing/<key>/) in wp-sitemap.xml.
  const housingPaths = [...new Set(sitemapPaths)].filter((p) => p.startsWith("/housing/"));
  if (housingPaths.length > 0) {
    const sampleHousing = housingPaths.slice(0, 10);
    const failedHousing: string[] = [];
    for (const housingPath of sampleHousing) {
      const res = await fetchText(`${opts.baseUrl}${housingPath}`);
      const hasWebPageLd =
        res.body.includes('"@type":"WebPage"') || res.body.includes('"@type": "WebPage"');
      const hasOgTitle =
        res.body.includes('property="og:title"') || res.body.includes("property='og:title'");
      const hasDataBlock = res.body.includes("bm-data");
      if (res.status !== 200 || !hasWebPageLd || !hasOgTitle || !hasDataBlock) {
        failedHousing.push(
          `${housingPath}(status=${res.status},ld=${hasWebPageLd},og=${hasOgTitle},data=${hasDataBlock})`,
        );
      }
    }
    record(
      "sitemap-housing",
      failedHousing.length === 0,
      `checked=${sampleHousing.length} total=${housingPaths.length} failed=${failedHousing.length}${failedHousing.length > 0 ? ` sample=${failedHousing.slice(0, 5).join("; ")}` : ""}`,
    );
  }

  let checkedImages = 0;
  const failedImages: string[] = [];
  for (const imgPath of imageSamplePaths) {
    checkedImages += 1;
    const imgUrl = `${opts.baseUrl}${imgPath}`;
    const res = await fetch(imgUrl, { method: "HEAD" });
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (res.status !== 200 || !ct.startsWith("image/")) {
      failedImages.push(`${imgPath}(status=${res.status},ct=${ct})`);
    }
  }
  record(
    "post-images",
    checkedImages > 0 && failedImages.length === 0,
    checkedImages === 0
      ? "no /wp-content/uploads/ images found in sampled posts"
      : `checked=${checkedImages} failed=${failedImages.length}${failedImages.length > 0 ? ` sample=${failedImages.slice(0, 5).join("; ")}` : ""}`,
  );

  // 12. Optional retired slugs check (410 Gone).
  const retiredSlugs: string[] = [];
  if (opts.retiredSlugsFile && existsSync(opts.retiredSlugsFile)) {
    const raw = readFileSync(opts.retiredSlugsFile, "utf8");
    for (const line of raw.split("\n")) {
      const s = line.trim().replace(/^\/+|\/+$/g, "");
      if (s && !s.startsWith("#")) retiredSlugs.push(s);
    }
  } else if (opts.adminUrl && process.env["BLOG_CF_ADMIN_TOKEN"]) {
    // Optional admin health metadata check if caller explicitly provided --admin-url.
    const adminRes = await fetch(`${opts.adminUrl}/admin/health`, {
      headers: { Authorization: `Bearer ${process.env["BLOG_CF_ADMIN_TOKEN"]}` },
    });
    if (adminRes.ok) {
      const data: unknown = await adminRes.json();
      if (
        typeof data === "object" &&
        data !== null &&
        "retiredSlugs" in data &&
        Array.isArray(data.retiredSlugs)
      ) {
        for (const s of data.retiredSlugs) {
          if (typeof s === "string" && s.trim()) retiredSlugs.push(s.trim());
        }
      }
    }
  }

  if (retiredSlugs.length > 0 && opts.retiredSample > 0) {
    const sample = retiredSlugs.slice(0, opts.retiredSample);
    const bad: string[] = [];
    for (const slug of sample) {
      const path = `/${encodeURIComponent(slug)}/`;
      const res = await fetch(`${opts.baseUrl}${path}`, { method: "GET", redirect: "manual" });
      await res.body?.cancel();
      if (res.status !== 410) {
        bad.push(`${slug}(status=${res.status})`);
      }
    }
    record(
      "retired-slugs",
      bad.length === 0,
      `checked=${sample.length} failed=${bad.length}${bad.length > 0 ? ` sample=${bad.slice(0, 5).join("; ")}` : ""}`,
    );
  }

  // 13. Optional apex jclee.me check.
  if (opts.checkApex) {
    const apexAds = await fetchText("https://jclee.me/ads.txt", "manual");
    record("apex:ads.txt", apexAds.status === 200, `status=${apexAds.status}`);

    const apexRoot = await fetch("https://jclee.me/", { method: "GET", redirect: "manual" });
    await apexRoot.body?.cancel();
    const rootLoc = apexRoot.headers.get("location") ?? "";
    record(
      "apex:root-redirect",
      apexRoot.status === 301 && rootLoc === "https://blog.jclee.me/",
      `status=${apexRoot.status} location=${rootLoc}`,
    );

    const apexAbout = await fetch("https://jclee.me/about/", { method: "GET", redirect: "manual" });
    await apexAbout.body?.cancel();
    const aboutLoc = apexAbout.headers.get("location") ?? "";
    record(
      "apex:about-redirect",
      apexAbout.status === 301 && aboutLoc === "https://blog.jclee.me/about/",
      `status=${apexAbout.status} location=${aboutLoc}`,
    );
  }

  const failedCount = results.filter((r) => !r.ok).length;
  const output = {
    baseUrl: opts.baseUrl,
    ok: failedCount === 0,
    total: results.length,
    passed: results.length - failedCount,
    failed: failedCount,
    checks: results,
  };
  console.log(JSON.stringify(output, null, 2));

  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`verify-parity failed: ${message}`);
  process.exit(1);
});
