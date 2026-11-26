import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Article, ArticleId, BlogStore, Lease } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { fetchSource } from "./collect";
import { request, WorkerError } from "./http";
import { classify } from "./model";
import { decodePublisher, googleNews, MAX_GOOGLE_NEWS_CLUSTERS } from "./google-news";
import type { GoogleNewsCluster } from "./google-news";
import { many } from "./rss";

// A trend is written about only when at least this many of its news links yield article text.
const MIN_SOURCES = 2;
const MAX_NEWS_PER_TREND = 5;
const MULTIPLIERS: Readonly<Record<string, number>> = { "": 1, k: 1e3, m: 1e6, 천: 1e3, 만: 1e4 };
// Trends and Google News keep naming one event under new keywords for about two days, so a story
// counts as written for this long after its article is published, whatever the keyword.
const STORY_WINDOW_MS = 48 * 3600000;
// Calibrated on production posts of 2026-11-17..19: the two re-written stories (Java RCE, Nvidia
// earnings) shared 2 headline tokens with the earlier title+tags; every other candidate headline
// and article published within 48 h before it shared at most 1, including same-day CSAT angles.
const MIN_SHARED_HEADLINE_TOKENS = 2;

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
    kind: "trends" as const,
    keyword: t.title,
    traffic: t["ht:approx_traffic"],
    news: t["ht:news_item"],
  }));
const FeedSchema = z.object({ rss: z.object({ channel: z.object({ item: many(TrendSchema) }) }) });
const DenyListSchema = z.strictObject({ terms: z.array(z.string().trim().min(1)).min(1) });
const PickSchema = z.strictObject({
  keyword: z.string().min(1),
  traffic: z.number().nonnegative().nullable(),
  config: SourcesSchema,
});
type Trend = z.output<typeof TrendSchema>;
type Candidate = Trend | GoogleNewsCluster;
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

/**
 * Words that can identify a story. Counts, dates and ordinals ("3분기", "20일", "2027학년도") start
 * with a digit and recur across unrelated news, and one-letter fragments are mostly particles.
 */
const storyTokens = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter((token) => /^(?!\p{Nd}).{2,}$/su.test(token));

/**
 * Whether a candidate re-tells the story of an article published within STORY_WINDOW_MS: it links
 * a page the article cites, its top headline shares MIN_SHARED_HEADLINE_TOKENS words with the
 * article's title and tags, or the whole Trends search term is one of the article's tags (a single
 * shared word such as a company name would block that company's unrelated news). Google
 * News keywords are whole headlines, so only the headline rule applies to them.
 */
export function retellsStory(
  topic: Pick<Candidate, "kind" | "keyword" | "news">,
  article: Pick<Article, "title" | "tags"> & {
    readonly sources: readonly Pick<Article["sources"][number], "url">[];
  },
): boolean {
  const urls = new Set(topic.news.map((n) => n.url));
  const words = new Set([article.title, ...article.tags].flatMap(storyTokens));
  const tags = new Set(article.tags.map(normalize));
  const shared = new Set(storyTokens(topic.news[0]?.title ?? "")).intersection(words);
  return (
    article.sources.some((s) => urls.has(s.url)) ||
    shared.size >= MIN_SHARED_HEADLINE_TOKENS ||
    (topic.kind === "trends" && tags.has(normalize(topic.keyword)))
  );
}

/** The trend an article was written about, or null for a post from the official source list. */
export function trendPick(store: BlogStore, id: ArticleId): TrendPick | null {
  const job = store.jobs.get(pickKey(id));
  return job?.status === "succeeded" && job.result
    ? PickSchema.parse(JSON.parse(job.result))
    : null;
}

/**
 * Try Trends once, then at most six Google News clusters. Yield safety-approved candidates with
 * lazy source collection so article rejections share budgets instead of restarting discovery.
 */
export async function* chooseTopics(
  context: TrendContext,
  id: ArticleId,
  onPhaseFailure: (phase: Candidate["kind"], error: unknown, classifying: boolean) => void,
) {
  const { store, env, signal } = context;
  const deny = DenyListSchema.parse(await Bun.file(env.TRENDS_DENY_PATH).json()).terms.map(
    normalize,
  );
  const approved = store.content.listApproved();
  const recent = approved.filter((a) => Date.now() - Date.parse(a.publishedAt) <= STORY_WINDOW_MS);
  const seen = new Set<string>();
  for (const phase of ["trends", "google-news"] as const) {
    let classifying = false;
    let ordered: readonly Candidate[];
    try {
      let topics: Iterable<Candidate> | AsyncIterable<Candidate>;
      let limit: number;
      switch (phase) {
        case "trends": {
          const body = await request(env.TRENDS_RSS_URL, {
            timeout: env.HTTP_TIMEOUT_MS,
            maxBytes: env.SOURCE_MAX_BYTES,
            signal,
          });
          const feed = FeedSchema.parse(Bun.XML.parse(body));
          topics = feed.rss.channel.item.toSorted((a, b) => b.traffic - a.traffic);
          limit = env.TRENDS_MAX_CANDIDATES;
          break;
        }
        case "google-news":
          if (!env.GOOGLE_NEWS_FALLBACK) return;
          topics = googleNews(env, signal);
          limit = MAX_GOOGLE_NEWS_CLUSTERS;
          break;
        default:
          assertNever(phase);
      }
      const candidates = new Map<string, Candidate>();
      for await (const topic of topics) {
        const keyword = normalize(topic.keyword);
        if (
          topic.news.length < MIN_SOURCES ||
          keyword === "" ||
          seen.has(keyword) ||
          candidates.has(keyword) ||
          covered(store, approved, topic) ||
          recent.some((a) => retellsStory(topic, a)) ||
          store.jobs.get(rejectedKey(id, topic.keyword))?.status === "succeeded" ||
          [topic.keyword, ...topic.news.map((n) => n.title)].some((text) =>
            deny.some((term) => normalize(text).includes(term)),
          )
        )
          continue;
        candidates.set(keyword, topic);
        if (candidates.size === limit) break;
      }
      if (!candidates.size) continue;
      classifying = true;
      const allowed = await classify(
        [...candidates.values()].map((t) => ({
          keyword: t.keyword,
          headlines: t.news.slice(0, MAX_NEWS_PER_TREND).map((n) => n.title),
        })),
        env,
        signal,
      );
      // A failed batch did not vet its topics; do not hide them from the next phase.
      for (const keyword of candidates.keys()) seen.add(keyword);
      // The priority category goes first; a stable sort keeps traffic/section order otherwise.
      const rank = (t: Candidate) => (allowed.get(t.keyword) === env.TOPIC_PRIORITY ? 0 : 1);
      ordered = [...candidates.values()]
        .filter((t) => allowed.has(t.keyword))
        .toSorted((a, b) => rank(a) - rank(b));
    } catch (error) {
      onPhaseFailure(phase, error, classifying);
      continue;
    }
    for (const topic of ordered) {
      yield {
        keyword: topic.keyword,
        async prepare() {
          const sources = await fetchNews(topic, env, signal);
          if (sources.length < MIN_SOURCES) return null;
          const pick = PickSchema.parse({
            keyword: topic.keyword,
            traffic: topic.traffic,
            config: { sources: sources.map(({ url, title }) => ({ url, title, format: "news" })) },
          });
          return { pick, sources };
        },
      };
    }
  }
}

/** Marks the trend covered and keeps its sources for a retry or refresh of this article. */
export function rememberTrend(context: TrendContext, pick: TrendPick, id: ArticleId): void {
  record(context, coverageKey(pick.keyword), id);
  record(context, pickKey(id), JSON.stringify(pick));
}

/** A permanently rejected candidate is not tried again for this article. */
export function rejectTrend(context: TrendContext, keyword: string, id: ArticleId): void {
  record(context, rejectedKey(id, keyword), "unusable-article");
}

function covered(
  store: BlogStore,
  approved: readonly Article[],
  trend: { readonly keyword: string },
): boolean {
  const keyword = normalize(trend.keyword);
  return (
    store.jobs.get(coverageKey(trend.keyword))?.status === "succeeded" ||
    approved.some(
      (a) => normalize(a.title).includes(keyword) || a.tags.some((t) => normalize(t) === keyword),
    )
  );
}

/** News pages that answer with article text; a page that fails is skipped, never stood in for. */
async function fetchNews(trend: Candidate, env: Settings, signal: AbortSignal) {
  const sources: Awaited<ReturnType<typeof fetchSource>>[] = [];
  const seen = new Set<string>();
  let failure: WorkerError | null = null;
  const urls = [...new Map(trend.news.map((n) => [n.url, n])).values()];
  for (const news of urls.slice(0, MAX_NEWS_PER_TREND)) {
    signal.throwIfAborted();
    try {
      let url: string;
      switch (trend.kind) {
        case "trends":
          url = news.url;
          break;
        case "google-news":
          url = await decodePublisher(news.url, env, signal);
          break;
        default:
          return assertNever(trend);
      }
      if (seen.has(url)) continue;
      seen.add(url);
      const source = await fetchSource({ ...news, url, format: "news" }, env, signal);
      if (
        source.publishedAt !== null &&
        Date.now() - Date.parse(source.publishedAt) > env.NEWS_MAX_AGE_HOURS * 3600000
      )
        continue;
      sources.push(source);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkerError) {
        // A partially usable cluster still works. If it cannot meet MIN_SOURCES, preserve a
        // permanent failure over transient ones so exhaustion is classified accurately.
        if (!failure || !error.transient) failure = error;
        continue;
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError) continue;
      throw error;
    }
  }
  if (sources.length < MIN_SOURCES && failure) throw failure;
  return sources;
}

function assertNever(value: never): never {
  throw new WorkerError(`unsupported-topic-source-${String(value)}`);
}

function record(context: TrendContext, key: string, result: string): void {
  const job = context.store.jobs.claim(context.lease, { key, kind: "publish" });
  if (job.status !== "succeeded") {
    context.store.jobs.finish(context.lease, key, { status: "succeeded", result });
  }
}
