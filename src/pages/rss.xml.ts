import type { APIRoute } from "astro";
import { escapeXml } from "../components/markdown";
import {
  SITE_META,
  canonicalUrl,
  getCategoryMeta,
  getSortedArticles,
} from "../components/site-data";

export const GET: APIRoute = () => {
  const articles = getSortedArticles();
  const siteLink = canonicalUrl("/");
  const feedSelfLink = canonicalUrl("/rss.xml");
  const lastBuildDate = articles[0]?.updatedAt
    ? new Date(articles[0].updatedAt).toUTCString()
    : new Date("2026-11-14T00:00:00Z").toUTCString();

  const itemsXml = articles
    .map((article) => {
      const link = canonicalUrl(`/articles/${article.slug}/`);
      const categoryLabel = getCategoryMeta(article.category).label;
      const pubDate = new Date(article.publishedAt).toUTCString();
      const sourceLinks = article.sources.map((src) => `${src.title} (${src.url})`).join(", ");
      const summaryWithSources = `${article.description} [1차 출처: ${sourceLinks}]`;
      return [
        "    <item>",
        `      <title>${escapeXml(article.title)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
        `      <category>${escapeXml(categoryLabel)}</category>`,
        `      <description>${escapeXml(summaryWithSources)}</description>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  const xml =
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
      "  <channel>",
      `    <title>${escapeXml(SITE_META.title)}</title>`,
      `    <link>${escapeXml(siteLink)}</link>`,
      `    <description>${escapeXml(SITE_META.description)}</description>`,
      "    <language>ko</language>",
      `    <lastBuildDate>${escapeXml(lastBuildDate)}</lastBuildDate>`,
      `    <atom:link href="${escapeXml(feedSelfLink)}" rel="self" type="application/rss+xml" />`,
      itemsXml,
      "  </channel>",
      "</rss>",
      "",
    ]
      .filter((line) => line !== "")
      .join("\n") + "\n";

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
    },
  });
};
