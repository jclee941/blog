import { Marked } from "marked";
import type { Token, Tokens } from "marked";
import type { Article } from "./schema";
import { escapeHtml, HttpUrlSchema } from "./schema";
import { WorkerError } from "./http";

export type Media = {
  readonly id: number;
  readonly source_url: string;
  readonly alt_text: string;
  readonly caption?: string;
};

export type ArticleImages = {
  readonly featured: Media;
  readonly body: readonly Media[];
};

export type PostBody = {
  readonly title: string;
  readonly excerpt: string;
  readonly content: string;
  readonly featured_media?: number;
};

const EXCERPT_LIMIT = 155;
const MAX_BODY_IMAGES = 2;

/** Evenly spaced H2 section indices (0-based) where body figures sit before their section. */
export function bodySectionIndices(sections: number): readonly number[] {
  if (sections <= 1) return [];
  if (sections === 2) return [1];
  if (sections === 3) return [1, 2];
  return [1, 3];
}

/** Body figures go before selected sections from the second on: 1 for <=2 sections, 2 for 3+. */
export function bodyImageCount(markdown: string): number {
  const sections = markdown.match(/^## /gm)?.length ?? 0;
  return Math.min(MAX_BODY_IMAGES, Math.max(1, sections - 1));
}

export function cutExcerpt(text: string): string {
  const normalized = text.trim();
  if (normalized.length <= EXCERPT_LIMIT) return normalized;
  const window = normalized.slice(0, EXCERPT_LIMIT + 1);
  const sentence = [...window.matchAll(/[.!?](?=\s|$)/g)]
    .filter((m) => {
      if (m.index >= EXCERPT_LIMIT || m.index < 60) return false;
      if (m[0] === ".") {
        const prev = m.index > 0 ? window[m.index - 1] : "";
        const rest = normalized.slice(m.index + 1);
        if (prev && /\d/u.test(prev) && /^\s+\d/u.test(rest)) return false;
      }
      return true;
    })
    .at(-1);
  if (sentence) return window.slice(0, sentence.index + 1).trim();
  const limit = EXCERPT_LIMIT - 1;
  const head = normalized.slice(0, limit + 1);
  const space = head.lastIndexOf(" ");
  const sliced = (space > 0 ? head.slice(0, space) : head.slice(0, limit))
    .replace(/[\s,;:·—-]+$/u, "")
    .trimEnd();
  return `${sliced}…`;
}

function createSafeMarked(): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: false,
    async: false,
  });

  instance.use({
    tokenizer: {
      html() {
        return undefined;
      },
      autolink() {
        return undefined;
      },
      url() {
        return undefined;
      },
    },
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag): string {
        throw new WorkerError(
          "unsafe-markdown",
          false,
          `raw HTML rejected: ${token.raw.slice(0, 40)}`,
        );
      },
      image(): string {
        throw new WorkerError("unsafe-markdown", false, "markdown image syntax is forbidden");
      },
      link(token: Tokens.Link): string {
        if (!HttpUrlSchema.safeParse(token.href).success) {
          throw new WorkerError("unsafe-markdown", false, `unsafe link scheme: ${token.href}`);
        }
        const text = this.parser.parseInline(token.tokens);
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
        return `<a href="${escapeHtml(token.href)}"${titleAttr}>${text}</a>`;
      },
    },
  });

  return instance;
}

const safeMarked = createSafeMarked();

/** Render validated Markdown to HTML with raw HTML, images, autolinks, and unsafe schemes disabled. */
export function renderMarkdownSafe(markdown: string): string {
  if (/<\/?[a-z][^>]*>|<!--|!\[|(?:javascript|data|vbscript)\s*:/i.test(markdown)) {
    throw new WorkerError("unsafe-markdown");
  }
  const html = safeMarked.parse(markdown, { async: false });
  if (typeof html !== "string") {
    throw new WorkerError("unsafe-markdown", false, "non-string markdown render output");
  }
  return html;
}

/** Extract all Markdown links and reject images / raw HTML / unsafe schemes. */
export function extractMarkdownLinks(markdown: string): readonly string[] {
  if (/<\/?[a-z][^>]*>|<!--|!\[|(?:javascript|data|vbscript)\s*:/i.test(markdown)) {
    throw new WorkerError("unsafe-markdown");
  }
  const links: string[] = [];
  const tokens = safeMarked.lexer(markdown);
  const visit = (list: readonly Token[]) => {
    for (const token of list) {
      if (token.type === "html") {
        throw new WorkerError("unsafe-markdown");
      }
      if (token.type === "image") {
        throw new WorkerError("unsafe-markdown");
      }
      if (token.type === "link" && "href" in token && typeof token.href === "string") {
        if (!HttpUrlSchema.safeParse(token.href).success) {
          throw new WorkerError("unsafe-markdown");
        }
        links.push(token.href);
      }
      if ("tokens" in token && Array.isArray(token.tokens)) {
        visit(token.tokens);
      }
      if (token.type === "list" && "items" in token && Array.isArray(token.items)) {
        for (const item of token.items) {
          if (item && typeof item === "object" && "tokens" in item && Array.isArray(item.tokens)) {
            visit(item.tokens);
          }
        }
      }
      if (
        token.type === "table" &&
        "header" in token &&
        Array.isArray(token.header) &&
        "rows" in token &&
        Array.isArray(token.rows)
      ) {
        for (const cell of token.header) {
          if (cell && typeof cell === "object" && "tokens" in cell && Array.isArray(cell.tokens)) {
            visit(cell.tokens);
          }
        }
        for (const row of token.rows) {
          if (!Array.isArray(row)) continue;
          for (const cell of row) {
            if (
              cell &&
              typeof cell === "object" &&
              "tokens" in cell &&
              Array.isArray(cell.tokens)
            ) {
              visit(cell.tokens);
            }
          }
        }
      }
    }
  };
  visit(tokens);
  return links;
}

/**
 * Validated Markdown to post HTML matching automation/render.ts output:
 * `bm-keypoints`, `wp-block-image` figures before selected H2s, and `참고 자료` list.
 */
export function renderPostHtml(article: Article, images?: ArticleImages): PostBody {
  let body = renderMarkdownSafe(article.markdown);
  if (images) {
    const headings = [...body.matchAll(/<h2(?:\s[^>]*)?>/g)];
    const targets = bodySectionIndices(headings.length);
    for (let i = images.body.length - 1; i >= 0; i--) {
      const media = images.body[i];
      if (!media) continue;
      const caption =
        media.caption && media.caption.length > 0 ? media.caption : "AI로 생성한 이미지";
      const figure = `<figure class="wp-block-image"><img class="wp-image-${media.id}" src="${escapeHtml(media.source_url)}" alt="${escapeHtml(media.alt_text)}" loading="lazy" decoding="async"><figcaption>${escapeHtml(caption)}</figcaption></figure>\n`;
      const targetIndex = targets[i];
      const offset =
        targetIndex !== undefined ? (headings[targetIndex]?.index ?? body.length) : body.length;
      body = `${body.slice(0, offset)}${figure}${body.slice(offset)}`;
    }
  }
  const summary = article.keyPoints
    ? `<div class="bm-keypoints"><p class="bm-keypoints__title">핵심 요약</p><ul>${article.keyPoints
        .map((point) => `<li>${escapeHtml(point)}</li>`)
        .join("")}</ul></div>\n`
    : "";
  const references = article.sources
    .map(
      (source) =>
        `<li><a href="${escapeHtml(source.url)}" rel="noopener noreferrer">${escapeHtml(source.title)}</a></li>`,
    )
    .join("\n");
  return {
    title: article.title,
    excerpt: cutExcerpt(article.description),
    content: `${summary}${body}\n<h2>참고 자료</h2>\n<ul>\n${references}\n</ul>\n`,
    ...(images ? { featured_media: images.featured.id } : {}),
  };
}
