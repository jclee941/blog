import type { SourceConfig, WorkerSettings } from "./env";
import { request, WorkerError } from "./http";
import { SourceInputSchema } from "./schema";
import type { SourceInput } from "./schema";

export type SourceEntry = SourceConfig["sources"][number];

const MIN_NEWS_TEXT = 200;
const FUTURE_TOLERANCE_MS = 10 * 60_000;
const KOREAN_ARTICLE_BODY_SELECTOR =
  "section.news_view, #articleBody, #articeBody, .article_body, .article_txt, .news_cnt_detail_wrap";

export const WEB_SOURCE_HEADERS: Readonly<Record<string, string>> = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.5",
  "User-Agent": "Mozilla/5.0 (compatible; BlogFeedCollector/1.0; +https://blog.jclee.me)",
};

export async function collect(
  config: SourceConfig,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<readonly SourceInput[]> {
  const sources: SourceInput[] = [];
  for (const source of config.sources) {
    sources.push(await fetchSource(source, settings, signal));
  }
  return sources;
}

export async function fetchSource(
  source: SourceEntry,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<SourceInput> {
  const webSource = source.format === "news" || source.format === "reference";
  const body = await request(
    source.url,
    {
      timeout: settings.HTTP_TIMEOUT_MS,
      maxBytes: webSource ? settings.NEWS_MAX_BYTES : settings.SOURCE_MAX_BYTES,
      signal,
      ...(webSource ? { redirects: "same-domain" as const } : {}),
    },
    webSource ? { headers: WEB_SOURCE_HEADERS } : {},
  );

  let content: string;
  let title = source.title;
  let publishedAt: string | null = null;

  switch (source.format) {
    case "text":
      content = body;
      break;
    case "html":
      content = await textOf(body, "main, article", "");
      break;
    case "news": {
      const dates: string[] = [];
      const jsonLd: string[] = [];
      let currentJsonLd = "";
      const stripped = await new HTMLRewriter()
        .on(
          'meta[property="article:published_time"], meta[name="pubdate"], meta[itemprop="datePublished"]',
          {
            element(element) {
              const date = element.getAttribute("content");
              if (date) dates.push(date);
            },
          },
        )
        .on('script[type="application/ld+json"]', {
          element() {
            currentJsonLd = "";
          },
          text(chunk) {
            currentJsonLd += chunk.text;
            if (chunk.lastInTextNode) {
              if (currentJsonLd.trim()) jsonLd.push(currentJsonLd);
              currentJsonLd = "";
            }
          },
        })
        .on("script, style, noscript, svg, iframe, nav, header, footer, aside", {
          element(element) {
            element.remove();
          },
        })
        .transform(new Response(body))
        .text();
      if (currentJsonLd.trim()) jsonLd.push(currentJsonLd);
      for (const match of jsonLd.join("").matchAll(/"datePublished"\s*:\s*"([^"]+)"/g)) {
        if (match[1]) dates.push(match[1]);
      }
      const now = Date.now();
      for (const value of dates) {
        publishedAt = publicationTime(value, now);
        if (publishedAt) break;
      }
      content = await extractNewsArticleText(body, stripped, jsonLd);
      if (content.length < MIN_NEWS_TEXT) throw new WorkerError("source-without-article-text");
      break;
    }
    case "reference": {
      if (hasBinaryPrefixOrControl(body)) throw new WorkerError("invalid-external-data");
      if (!body.trim() || !/<[a-z!/]/i.test(body)) {
        throw new WorkerError("source-without-article-text");
      }
      let pageTitle = "";
      const stripped = await new HTMLRewriter()
        .on("title", {
          text(chunk) {
            pageTitle += chunk.text;
          },
        })
        .on("script, style, noscript, svg, nav, header, footer, aside", {
          element(element) {
            element.remove();
          },
        })
        .transform(new Response(body))
        .text();
      const cleanedTitle = pageTitle.replace(/\s+/g, " ").trim();
      if (isBlankOrHostname(title) && cleanedTitle) {
        title = cleanedTitle.slice(0, 300);
      } else if (!title.trim()) {
        title = new URL(source.url).hostname;
      }
      const scoped = await textOf(stripped, "main, article", " ");
      content =
        scoped.length >= MIN_NEWS_TEXT
          ? scoped
          : await textOf(stripped, "p, li, td, th, h1, h2, h3, dd, dt", " ");
      if (content.length < MIN_NEWS_TEXT) throw new WorkerError("source-without-article-text");
      break;
    }
    default:
      return assertNever(source.format);
  }

  return SourceInputSchema.parse({
    url: source.url,
    title,
    fetchedAt: new Date().toISOString(),
    publishedAt,
    content,
  });
}

function hasBinaryPrefixOrControl(text: string): boolean {
  const head = text.trimStart().slice(0, 8);
  if (head.startsWith("%PDF-") || head.startsWith("PK\u0003\u0004")) return true;
  const sampleLength = Math.min(text.length, 4096);
  for (let i = 0; i < sampleLength; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
  }
  return false;
}

function isBlankOrHostname(title: string): boolean {
  const trimmed = title.trim();
  return trimmed.length === 0 || /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed);
}

function publicationTime(value: string, now: number): string | null {
  const text = value.trim();
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    ? text
    : /^\d{4}-\d{2}-\d{2}$/.test(text)
      ? `${text}T00:00:00+09:00`
      : `${text.replace(" ", "T")}+09:00`;
  const time = new Date(zoned).getTime();
  return Number.isFinite(time) && time <= now + FUTURE_TOLERANCE_MS
    ? new Date(time).toISOString()
    : null;
}

async function textOf(html: string, selector: string, separator: string): Promise<string> {
  const text: string[] = [];
  await new HTMLRewriter()
    .on(selector, {
      text(chunk) {
        text.push(chunk.text);
        if (chunk.lastInTextNode) text.push(separator);
      },
    })
    .transform(new Response(html))
    .text();
  return decodeHtmlEntities(text.join("")).replace(/\s+/g, " ").trim();
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  middot: "\u00b7",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : match;
    }
    const key = name.toLowerCase();
    return Object.hasOwn(HTML_ENTITIES, key) ? (HTML_ENTITIES[key] ?? match) : match;
  });
}

function stripInlineTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^<>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractJsonLdArticleBody(blocks: readonly string[]): string {
  let best = "";
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if ("articleBody" in node && typeof node.articleBody === "string") {
      const cleaned = stripInlineTags(node.articleBody);
      if (cleaned.length > best.length) best = cleaned;
    }
    if ("@graph" in node && Array.isArray(node["@graph"])) {
      visit(node["@graph"]);
    }
  };
  for (const raw of blocks) {
    try {
      visit(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON-LD fragments.
    }
  }
  return best;
}

function scanBalancedArray(
  text: string,
  openBracketIndex: number,
  maxLen = 500_000,
): string | null {
  if (text[openBracketIndex] !== "[") return null;
  const endLimit = Math.min(text.length, openBracketIndex + maxLen);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBracketIndex; i < endLimit; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return text.slice(openBracketIndex, i + 1);
    }
  }
  return null;
}

/** Extract article prose from Arc XP `Fusion.globalContent` (`content_elements` JSON array). */
export function extractArcFusionBody(html: string): string {
  const fusionIdx = html.indexOf("Fusion.globalContent");
  if (fusionIdx < 0) return "";
  const marker = '"content_elements":[';
  const idx = html.indexOf(marker, fusionIdx);
  if (idx < 0) return "";
  const arrayJson = scanBalancedArray(html, idx + marker.length - 1);
  if (!arrayJson) return "";
  try {
    const parsed: unknown = JSON.parse(arrayJson);
    if (!Array.isArray(parsed)) return "";
    const parts: string[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "text" &&
        "content" in item &&
        typeof item.content === "string"
      ) {
        const clean = stripInlineTags(item.content);
        if (clean) parts.push(clean);
      }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

/** Extract article prose from Next.js RSC flight chunks (`articleInnerTextContent`). */
export function extractNextRscArticleBody(html: string): string {
  if (!html.includes("self.__next_f.push") || !html.includes("articleInnerTextContent")) {
    return "";
  }
  const chunks: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) {
    const raw = match[1];
    if (!raw) continue;
    try {
      const decoded: unknown = JSON.parse(`"${raw}"`);
      if (typeof decoded === "string") chunks.push(decoded);
    } catch {
      // Ignore unparseable chunk.
    }
  }
  const joined = chunks.join("");
  const refMatch = /"articleInnerTextContent":"\$([0-9a-zA-Z]+)"/.exec(joined);
  if (refMatch?.[1]) {
    const chunkRe = new RegExp(`(?:^|[^0-9a-zA-Z])${refMatch[1]}:T([0-9a-f]+),`, "i");
    const chunkMatch = chunkRe.exec(joined);
    if (chunkMatch?.[1]) {
      const byteLen = parseInt(chunkMatch[1], 16);
      if (byteLen > 0 && byteLen <= 500_000) {
        const payloadStart = chunkMatch.index + chunkMatch[0].length;
        const bounded = joined.slice(payloadStart, payloadStart + byteLen);
        const bytes = new TextEncoder().encode(bounded).subarray(0, byteLen);
        return decodeHtmlEntities(new TextDecoder("utf-8", { fatal: false }).decode(bytes))
          .replace(/\s+/g, " ")
          .trim();
      }
    }
  }
  const inlineMatch = /"articleInnerTextContent":"((?:[^"\\]|\\.)+)"/.exec(joined);
  if (inlineMatch?.[1]) {
    try {
      const decoded: unknown = JSON.parse(`"${inlineMatch[1]}"`);
      if (typeof decoded === "string") {
        return decodeHtmlEntities(decoded).replace(/\s+/g, " ").trim();
      }
    } catch {
      // Ignore malformed string.
    }
  }
  return "";
}

/** Multi-tier extractor for Korean news HTML (semantic DOM, JSON-LD, Arc Fusion, Next.js RSC). */
export async function extractNewsArticleText(
  rawHtml: string,
  strippedHtml: string,
  jsonLdBlocks: readonly string[] = [],
): Promise<string> {
  const [itempropBody, articleParagraphs, koreanContainer] = await Promise.all([
    textOf(strippedHtml, '[itemprop="articleBody"]', " "),
    textOf(strippedHtml, "article p, main p", " "),
    textOf(strippedHtml, KOREAN_ARTICLE_BODY_SELECTOR, " "),
  ]);

  const semanticBest = [itempropBody, koreanContainer, articleParagraphs].reduce((best, cur) =>
    cur.length > best.length ? cur : best,
  );
  if (semanticBest.length >= MIN_NEWS_TEXT) return semanticBest;

  const jsonLdBody = extractJsonLdArticleBody(jsonLdBlocks);
  if (jsonLdBody.length >= MIN_NEWS_TEXT) return jsonLdBody;

  const fusionBody = extractArcFusionBody(rawHtml);
  if (fusionBody.length >= MIN_NEWS_TEXT) return fusionBody;

  const rscBody = extractNextRscArticleBody(rawHtml);
  if (rscBody.length >= MIN_NEWS_TEXT) return rscBody;

  const allParagraphs = await textOf(strippedHtml, "p", " ");
  if (allParagraphs.length >= MIN_NEWS_TEXT) return allParagraphs;

  const scopedContainers = await textOf(strippedHtml, "article, main", " ");
  return scopedContainers.length >= MIN_NEWS_TEXT ? scopedContainers : allParagraphs;
}

function assertNever(value: never): never {
  throw new WorkerError(`unsupported-source-format-${String(value)}`);
}
