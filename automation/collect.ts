import { SourceInputSchema } from "../src/core";
import type { Settings, SourceConfig } from "./config";
import { request, WorkerError } from "./http";

type SourceEntry = SourceConfig["sources"][number];
// A news page whose paragraphs hold less than this is a teaser, paywall or index page.
const MIN_NEWS_TEXT = 200;

export async function collect(config: SourceConfig, env: Settings, signal: AbortSignal) {
  const sources = [];
  for (const source of config.sources) sources.push(await fetchSource(source, env, signal));
  return sources;
}

export async function fetchSource(source: SourceEntry, env: Settings, signal: AbortSignal) {
  const body = await request(source.url, {
    timeout: env.HTTP_TIMEOUT_MS,
    maxBytes: source.format === "news" ? env.NEWS_MAX_BYTES : env.SOURCE_MAX_BYTES,
    signal,
  });
  let content: string;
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
      for (const value of dates) {
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) continue;
        publishedAt = date.toISOString();
        break;
      }
      // Article paragraphs when the page marks them up, else every paragraph on the page.
      const scoped = await textOf(body, "article p, main p", " ");
      content = scoped.length >= MIN_NEWS_TEXT ? scoped : await textOf(body, "p", " ");
      if (content.length < MIN_NEWS_TEXT) throw new WorkerError("source-without-article-text");
      break;
    }
    default:
      return assertNever(source.format);
  }
  return SourceInputSchema.parse({
    url: source.url,
    title: source.title,
    fetchedAt: new Date().toISOString(),
    publishedAt,
    content,
  });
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
