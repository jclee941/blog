import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Article, ArticleId, BlogStore, Lease } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { fetchSource } from "./collect";
import { request, WorkerError } from "./http";
import { classify } from "./model";

// A trend is written about only when at least this many of its news links yield article text.
const MIN_SOURCES = 2;
const MAX_NEWS_PER_TREND = 5;
const MULTIPLIERS: Readonly<Record<string, number>> = { "": 1, k: 1e3, m: 1e6, 천: 1e3, 만: 1e4 };

/** Bun.XML gives one child as an object, several as an array and an empty element as "". */
const many = <T extends z.ZodType>(item: T) =>
  z.preprocess(
    (value) => (value === undefined || value === "" ? [] : Array.isArray(value) ? value : [value]),
    z.array(item),
  );
const TrafficSchema = z.string().transform((value, context) => {
  const match = /^([\d.]+)\s*([km천만]?)\+?$/i.exec(value.replaceAll(",", "").trim());
  const multiplier = MULTIPLIERS[match?.[2]?.toLowerCase() ?? ""];
  const count = Number(match?.[1]);
  if (multiplier === undefined || !Number.isFinite(count)) {
    context.addIssue({ code: "custom", message: "unrecognized approx_traffic" });
    return z.NEVER;
  }
  return count * multiplier;
});
const NewsSchema = z
  .object({
    "ht:news_item_title": z.string().trim().min(1).max(300),
    "ht:news_item_url": HttpUrlSchema,
  })
  .transform((n) => ({ title: n["ht:news_item_title"], url: n["ht:news_item_url"] }));
const TrendSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    "ht:approx_traffic": TrafficSchema,
    "ht:news_item": many(NewsSchema),
  })
  .transform((t) => ({
    keyword: t.title,
    traffic: t["ht:approx_traffic"],
    news: t["ht:news_item"],
  }));
const FeedSchema = z.object({ rss: z.object({ channel: z.object({ item: many(TrendSchema) }) }) });
const DenyListSchema = z.strictObject({ terms: z.array(z.string().trim().min(1)).min(1) });
const PickSchema = z.strictObject({
  keyword: z.string().min(1),
  traffic: z.number().nonnegative(),
  config: SourcesSchema,
});
type Trend = z.output<typeof TrendSchema>;
export type TrendPick = z.infer<typeof PickSchema>;
export type TrendContext = {
  readonly store: BlogStore;
  readonly lease: Lease;
  readonly env: Settings;
  readonly signal: AbortSignal;
};

const pickKey = (id: ArticleId) => `trend-pick:${id}`;
const coverageKey = (keyword: string) => `trend:${normalize(keyword).slice(0, 200)}`;
const rejectedKey = (id: ArticleId, keyword: string) =>
  `trend-rejected:${id}:${normalize(keyword).slice(0, 200)}`;
/** Spacing, punctuation and case never make a keyword new. */
const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");

/** The trend an article was written about, or null for a post from the official source list. */
export function trendPick(store: BlogStore, id: ArticleId): TrendPick | null {
  const job = store.jobs.get(pickKey(id));
  return job?.status === "succeeded" && job.result
    ? PickSchema.parse(JSON.parse(job.result))
    : null;
}

/**
 * Highest-traffic trend that is uncovered, passes the deny-list and the model's safety check,
 * and has enough fetchable news, skipping topics already rejected for this article. The caller
 * records the choice with rememberTrend once an article was written from it.
 */
export async function chooseTrend(context: TrendContext, id: ArticleId) {
  const { store, env, signal } = context;
  const feed = FeedSchema.parse(
    Bun.XML.parse(
      await request(env.TRENDS_RSS_URL, {
        timeout: env.HTTP_TIMEOUT_MS,
        maxBytes: env.SOURCE_MAX_BYTES,
        signal,
      }),
    ),
  );
  const deny = DenyListSchema.parse(await Bun.file(env.TRENDS_DENY_PATH).json()).terms.map(
    normalize,
  );
  const approved = store.content.listApproved();
  const candidates = feed.rss.channel.item
    .filter(
      (t) =>
        t.news.length > 0 &&
        normalize(t.keyword) !== "" &&
        !covered(store, approved, t) &&
        store.jobs.get(rejectedKey(id, t.keyword))?.status !== "succeeded" &&
        ![t.keyword, ...t.news.map((n) => n.title)].some((text) =>
          deny.some((term) => normalize(text).includes(term)),
        ),
    )
    .toSorted((a, b) => b.traffic - a.traffic)
    .slice(0, env.TRENDS_MAX_CANDIDATES);
  if (!candidates.length) return null;
  const allowed = await classify(
    candidates.map((t) => ({ keyword: t.keyword, headlines: t.news.map((n) => n.title) })),
    env,
    signal,
  );
  for (const trend of candidates.filter((t) => allowed.has(t.keyword))) {
    const sources = await fetchNews(trend, env, signal);
    if (sources.length < MIN_SOURCES) continue;
    const pick = PickSchema.parse({
      keyword: trend.keyword,
      traffic: trend.traffic,
      config: { sources: sources.map(({ url, title }) => ({ url, title, format: "news" })) },
    });
    return { pick, sources };
  }
  return null;
}

/** Marks the trend covered and keeps its sources for a retry or refresh of this article. */
export function rememberTrend(context: TrendContext, pick: TrendPick, id: ArticleId): void {
  record(context, coverageKey(pick.keyword), id);
  record(context, pickKey(id), JSON.stringify(pick));
}

/** A trend without fresh sources or enough article text is not tried again for this article. */
export function rejectTrend(context: TrendContext, keyword: string, id: ArticleId): void {
  record(context, rejectedKey(id, keyword), "unusable-article");
}

function covered(store: BlogStore, approved: readonly Article[], trend: Trend): boolean {
  const keyword = normalize(trend.keyword);
  return (
    store.jobs.get(coverageKey(trend.keyword))?.status === "succeeded" ||
    approved.some(
      (a) => normalize(a.title).includes(keyword) || a.tags.some((t) => normalize(t) === keyword),
    )
  );
}

/** News pages that answer with article text; a page that fails is skipped, never stood in for. */
async function fetchNews(trend: Trend, env: Settings, signal: AbortSignal) {
  const sources: Awaited<ReturnType<typeof fetchSource>>[] = [];
  const urls = [...new Map(trend.news.map((n) => [n.url, n])).values()];
  for (const news of urls.slice(0, MAX_NEWS_PER_TREND)) {
    signal.throwIfAborted();
    try {
      const source = await fetchSource({ ...news, format: "news" }, env, signal);
      if (
        source.publishedAt !== null &&
        Date.now() - Date.parse(source.publishedAt) > env.NEWS_MAX_AGE_HOURS * 3600000
      )
        continue;
      sources.push(source);
    } catch (error) {
      if (error instanceof WorkerError || error instanceof z.ZodError) continue;
      throw error;
    }
  }
  return sources;
}

function record(context: TrendContext, key: string, result: string): void {
  const job = context.store.jobs.claim(context.lease, { key, kind: "publish" });
  if (job.status !== "succeeded") {
    context.store.jobs.finish(context.lease, key, { status: "succeeded", result });
  }
}
