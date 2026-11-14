import type { Article } from "../src/core";

export type PostBody = {
  readonly title: string;
  readonly excerpt: string;
  readonly content: string;
};

/**
 * Validated Markdown to WordPress post fields. Validation already rejects angle brackets,
 * images and unsafe schemes; the parser options additionally disable every raw HTML path.
 */
export function renderPost(article: Article): PostBody {
  const body = Bun.markdown.html(article.markdown, {
    noHtmlBlocks: true,
    noHtmlSpans: true,
    tagFilter: true,
    autolinks: false,
  });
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
  };
}
