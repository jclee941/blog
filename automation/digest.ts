import type { Article } from "../src/core";
import type { PostBody } from "./render";
import { trendPick } from "./trends";
import { CATEGORY_NAMES, postLink, publishDigestPost, publishedPost } from "./wordpress";
import type { PublishContext } from "./wordpress";

// A day with fewer published articles gets no digest: a short list is no reason to come back.
export const MIN_DIGEST_ARTICLES = 3;
const KST_OFFSET_MS = 9 * 3600000;
const TOP_ENTRIES = 3;

type Entry = {
  readonly article: Article;
  readonly link: string;
  readonly media: number;
  readonly traffic: number;
};

/** Korean calendar day (YYYY-MM-DD) of an instant. */
export function kstDay(instant: Date | string): string {
  return new Date(new Date(instant).getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Publishes one post listing the day's published articles by category, built only from stored
 * articles and their WordPress posts: no model call, no sources, no new article.
 */
export async function publishDigest(day: string, context: PublishContext): Promise<string> {
  const { store, call } = context;
  const articles = store.content
    .listApproved()
    .filter((a) => kstDay(a.publishedAt) === day)
    .toSorted((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  const entries: Entry[] = [];
  for (const article of articles) {
    const post = publishedPost(store, article.id);
    // A post deleted in WordPress is left out instead of linking to a missing page.
    const found = post === null ? null : await postLink(call, post);
    if (!found) continue;
    const traffic = trendPick(store, article.id)?.traffic ?? 0;
    entries.push({ article, link: found.link, media: found.featured_media, traffic });
  }
  if (entries.length < MIN_DIGEST_ARTICLES) {
    return JSON.stringify({
      status: "skipped",
      code: "too-few-articles",
      articles: entries.length,
    });
  }
  const site = context.env.WP_BASE_URL.replace(/\/$/, "");
  return String(await publishDigestPost(context, day, renderDigest(day, entries, site)));
}

function renderDigest(day: string, entries: readonly Entry[], site: string): PostBody {
  const label = `${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일`;
  const link = (e: Entry) =>
    `<a href="${Bun.escapeHTML(e.link)}">${Bun.escapeHTML(e.article.title)}</a>`;
  // Search counts exist only for trend topics; posts without one are not ranked.
  const ranked = entries
    .filter((e) => e.traffic > 0)
    .toSorted((a, b) => b.traffic - a.traffic)
    .slice(0, TOP_ENTRIES);
  const ranking = ranked.length
    ? `<h2>오늘 가장 많이 찾은 소식</h2>\n<ol>\n${ranked.map((e) => `<li>${link(e)}</li>`).join("\n")}\n</ol>\n`
    : "";
  const groups = Map.groupBy(entries, (e) => e.article.category);
  const sections = [...groups]
    .toSorted(([, a], [, b]) => b.length - a.length)
    .map(([category, items]) => {
      const list = items
        .map((e) => `<li>${link(e)}<br>${Bun.escapeHTML(e.article.description)}</li>`)
        .join("\n");
      const more = `<p><a href="${Bun.escapeHTML(`${site}/category/${category}/`)}">${CATEGORY_NAMES[category]} 글 더 보기</a></p>`;
      return `<h2>${CATEGORY_NAMES[category]}</h2>\n<ul>\n${list}\n</ul>\n${more}`;
    });
  // The cover is the illustration of the day's most searched topic, when it has one.
  const cover = entries
    .filter((e) => e.media > 0)
    .reduce<Entry | undefined>((top, e) => (!top || e.traffic > top.traffic ? e : top), undefined);
  return {
    title: Bun.escapeHTML(`오늘의 온도 하루 정리 - ${label}`),
    excerpt: Bun.escapeHTML(`${label}에 실린 글 ${entries.length}편을 분야별로 모았습니다.`),
    content: `<p>${label}에 실린 글 ${entries.length}편을 분야별로 모았습니다. 놓친 소식이 있다면 제목을 눌러 이어 읽어 보세요.</p>\n${ranking}${sections.join("\n")}\n<p>매일 저녁 하루 정리를 받아 보고 싶다면 <a href="${Bun.escapeHTML(`${site}/subscribe/`)}">구독 안내</a>를 확인해 보세요.</p>\n`,
    ...(cover ? { featured_media: cover.media } : {}),
  };
}
