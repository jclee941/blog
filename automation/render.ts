import type { Article } from "../src/core";
import { bodySectionIndices } from "./images";
import type { ArticleImages } from "./images";

export type PostBody = {
  readonly title: string;
  readonly excerpt: string;
  readonly content: string;
  readonly featured_media?: number;
};

// Listings and meta descriptions show about this many characters before cutting mid-sentence.
const EXCERPT_LIMIT = 155;

/**
 * An over-long description is trimmed, not rejected: rejecting would lose the whole hourly topic
 * over a cosmetic limit. Prefer the last sentence end, then the last space, within the limit.
 */
function cutExcerpt(text: string): string {
  if (text.length <= EXCERPT_LIMIT) return text;
  const window = text.slice(0, EXCERPT_LIMIT + 1);
  const sentence = [...window.matchAll(/[.!?](?=\s)/g)]
    .filter((m) => m.index < EXCERPT_LIMIT)
    .at(-1);
  if (sentence) return window.slice(0, sentence.index + 1);
  const space = window.lastIndexOf(" ");
  return space > 0 ? window.slice(0, space).trimEnd() : text.slice(0, EXCERPT_LIMIT);
}

/**
 * Validated Markdown to WordPress post fields. Validation already rejects angle brackets,
 * images and unsafe schemes; the parser options additionally disable every raw HTML path.
 */
export function renderPost(article: Article, images?: ArticleImages): PostBody {
  let body = Bun.markdown.html(article.markdown, {
    noHtmlBlocks: true,
    noHtmlSpans: true,
    tagFilter: true,
    autolinks: false,
  });
  if (images) {
    // Body figures are spaced across sections from the second H2 on, or placed at the end for
    // single-section bodies. Inserting from the last offset keeps earlier offsets valid.
    const headings = [...body.matchAll(/<h2(?:\s[^>]*)?>/g)];
    const targets = bodySectionIndices(headings.length);
    for (let i = images.body.length - 1; i >= 0; i--) {
      const media = images.body[i];
      if (!media) continue;
      const caption =
        media.caption && media.caption.length > 0 ? media.caption : "AI로 생성한 이미지";
      const figure = `<figure class="wp-block-image"><img class="wp-image-${media.id}" src="${Bun.escapeHTML(media.source_url)}" alt="${Bun.escapeHTML(media.alt_text)}" loading="lazy" decoding="async"><figcaption>${Bun.escapeHTML(caption)}</figcaption></figure>\n`;
      const targetIndex = targets[i];
      const offset =
        targetIndex !== undefined ? (headings[targetIndex]?.index ?? body.length) : body.length;
      body = `${body.slice(0, offset)}${figure}${body.slice(offset)}`;
    }
  }
  // A summary box, not a heading: figure positions above count the body's <h2> elements.
  const summary = article.keyPoints
    ? `<div class="bm-keypoints"><p class="bm-keypoints__title">핵심 요약</p><ul>${article.keyPoints
        .map((point) => `<li>${Bun.escapeHTML(point)}</li>`)
        .join("")}</ul></div>\n`
    : "";
  const references = article.sources
    .map(
      (source) =>
        `<li><a href="${Bun.escapeHTML(source.url)}" rel="noopener noreferrer">${Bun.escapeHTML(source.title)}</a></li>`,
    )
    .join("\n");
  return {
    title: article.title,
    excerpt: cutExcerpt(article.description),
    content: `${summary}${body}\n<h2>참고 자료</h2>\n<ul>\n${references}\n</ul>\n`,
    ...(images && { featured_media: images.featured.id }),
  };
}
