import type { APIRoute } from "astro";
import { escapeXml } from "../components/markdown";
import { CATEGORIES, canonicalUrl, getSortedArticles } from "../components/site-data";

type SitemapEntry = {
  readonly loc: string;
  readonly lastmod?: string;
};

export const GET: APIRoute = () => {
  const articles = getSortedArticles();
  const latestArticleMod = articles[0]?.updatedAt;

  const staticPaths: readonly SitemapEntry[] = [
    { loc: canonicalUrl("/"), ...(latestArticleMod ? { lastmod: latestArticleMod } : {}) },
    { loc: canonicalUrl("/about/") },
    { loc: canonicalUrl("/privacy/") },
    ...CATEGORIES.map((category) => {
      const catLatest = articles.find((a) => a.category === category.slug)?.updatedAt;
      return {
        loc: canonicalUrl(`/category/${category.slug}/`),
        ...(catLatest ? { lastmod: catLatest } : {}),
      };
    }),
  ];

  const articleEntries: readonly SitemapEntry[] = articles.map((article) => ({
    loc: canonicalUrl(`/articles/${article.slug}/`),
    lastmod: article.updatedAt,
  }));

  const urlsXml = [...staticPaths, ...articleEntries]
    .map((entry) => {
      const lines = [
        "  <url>",
        `    <loc>${escapeXml(entry.loc)}</loc>`,
        ...(entry.lastmod ? [`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`] : []),
        "  </url>",
      ];
      return lines.join("\n");
    })
    .join("\n");

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urlsXml,
    "</urlset>",
    "",
  ].join("\n");

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
    },
  });
};
