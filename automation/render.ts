import type { Article } from "../src/core";
import type { ArticleImages } from "./images";

export type PostBody = {
  readonly title: string;
  readonly excerpt: string;
  readonly content: string;
  readonly featured_media?: number;
};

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
    const figure = `<figure class="wp-block-image"><img src="${Bun.escapeHTML(images.body.source_url)}" alt="${Bun.escapeHTML(images.body.alt_text)}" loading="lazy" decoding="async"><figcaption>AI로 생성한 이미지</figcaption></figure>\n`;
    // Insert before the second section, or at the end when the body has a single section.
    const headings = [...body.matchAll(/<h2(?:\s[^>]*)?>/g)];
    const offset = headings[1]?.index ?? body.length;
    body = `${body.slice(0, offset)}${figure}${body.slice(offset)}`;
  }
  const references = article.sources
    .map(
      (source) =>
        `<li><a href="${Bun.escapeHTML(source.url)}" rel="noopener noreferrer">${Bun.escapeHTML(source.title)}</a></li>`,
    )
    .join("\n");
  return {
    title: Bun.escapeHTML(article.title),
    excerpt: Bun.escapeHTML(article.description),
    content: `${body}\n<h2>참고 자료</h2>\n<ul>\n${references}\n</ul>\n`,
    ...(images && { featured_media: images.featured.id }),
  };
}
