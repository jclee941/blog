import { SourceInputSchema } from "../src/core";
import type { Settings, SourceConfig } from "./config";
import { request, WorkerError } from "./http";

type SourceEntry = SourceConfig["sources"][number];
// A news page whose paragraphs hold less than this is a teaser, paywall or index page.
const MIN_NEWS_TEXT = 200;
// Clock skew allowed between a news server's publication time and ours.
const FUTURE_TOLERANCE_MS = 10 * 60_000;

export async function collect(config: SourceConfig, env: Settings, signal: AbortSignal) {
  const sources = [];
  for (const source of config.sources) sources.push(await fetchSource(source, env, signal));
  return sources;
}

export async function fetchSource(source: SourceEntry, env: Settings, signal: AbortSignal) {
  const webSource = source.format === "news" || source.format === "reference";
  const body = await request(source.url, {
    timeout: env.HTTP_TIMEOUT_MS,
    maxBytes: webSource ? env.NEWS_MAX_BYTES : env.SOURCE_MAX_BYTES,
    signal,
    ...(webSource ? { redirects: "same-domain" as const } : {}),
  });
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
      await new HTMLRewriter()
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
          text(chunk) {
            jsonLd.push(chunk.text);
          },
        })
        .transform(new Response(body))
        .text();
      for (const match of jsonLd.join("").matchAll(/"datePublished"\s*:\s*"([^"]+)"/g)) {
        if (match[1]) dates.push(match[1]);
      }
      const now = Date.now();
      for (const value of dates) {
        publishedAt = publicationTime(value, now);
        if (publishedAt) break;
      }
      // Article paragraphs when the page marks them up, else every paragraph on the page.
      const scoped = await textOf(body, "article p, main p", " ");
      content = scoped.length >= MIN_NEWS_TEXT ? scoped : await textOf(body, "p", " ");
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
        .on("script, style, noscript, svg, nav, header, footer, aside, form", {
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

// Korean news pages often omit the UTC offset ("2026-11-17T19:30:00", "2026-11-17 19:30"); those
// times are Korea time, not the worker's UTC. A time still ahead of the fetch is a page error and is
// ignored, so the page counts as undated instead of failing the stale-source check later.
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

/** Visible text under `selector`; `separator` goes between text nodes (official html keeps ""). */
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
  return text.join("").replace(/\s+/g, " ").trim();
}

function assertNever(value: never): never {
  throw new WorkerError(`unsupported-source-format-${String(value)}`);
}
