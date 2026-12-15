import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Article, ArticleId, BlogStore, Lease } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { localFailure } from "./boundary";
import { fetchSource } from "./collect";
import { request, WorkerError } from "./http";
import { classify } from "./model";
import { decodePublisher, googleNews, MAX_GOOGLE_NEWS_CLUSTERS } from "./google-news";
import type { GoogleNewsCluster } from "./google-news";
import { many } from "./rss";
import { feedClusters, newsOutlets, officialOutlets, storyTokens } from "./feeds";
import type { FeedCluster } from "./feeds";
import { matchingPolicyRelease } from "./policy-release";
import { enrichWithDeepResearch } from "./deep-research";
import { record as recordRunEvent } from "./runlog";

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
const MIN_COMPOUND_TOKEN_CHARS = 4;
// Headline words of practical housing, tax, pension, welfare, loan, and living-finance stories readers
// keep searching for; exclude generic gadget/product-launch keywords ("출시", "사전예약", "리콜") so
// device PR headlines no longer consume practical screening slots.
const PRACTICAL_HEADLINE =
  /청약|분양|재건축|재개발|공시가|보유세|종부세|양도세|상속세|증여세|취득세|세액공제|연말정산|환급|연금|정년|최저임금|실업급여|육아휴직|지원금|보조금|장려금|바우처|금리|주담대|대출|디딤돌|보금자리론|버팀목|사잇돌|전세|월세|보증금|보험료|건보료|공공요금|요금|교통비|교통카드|지역화폐/u;
const PROMO_HEADLINE =
  /VIP|원데이\s*패스|팝업\s*스토어|한정판\s*굿즈|프로모션|경품\s*이벤트|(?:기프트\s*카드|사은|스페셜|명품|백화점).{0,16}(?:패키지|세트|행사|증정)/iu;
const CONSUMER_RIGHTS_HEADLINE =
  /환급|개편|규제|법안|약관|수수료|피해|주의보|리콜|지원금|보조금|세금|공제/u;

/**
 * The order feed clusters are screened in. Only a few are screened per run, so the two signs of a
 * story worth explaining take turns: a ministry's own press release among the cluster's outlets
 * (`official`) and a practical word in its headline. A cluster with both leads, the rest follow, and
 * each group keeps the given order (size, then recency). Measured on the feed database of
 * 2026-11-30: 6 of 985 clusters carried a press release (one application for after-school care, card
 * points turned into local vouchers), none of them had a practical word, and with practical
 * headlines alone in front none was among the six screened. The classifier still decides what is
 * safe and lasting: this only chooses which clusters it gets to see.
 */
export function screeningOrder<
  T extends { readonly keyword: string; readonly news: readonly { readonly outlet: string }[] },
>(clusters: readonly T[], official: ReadonlySet<string>): T[] {
  const both: T[] = [];
  const released: T[] = [];
  const practical: T[] = [];
  const rest: T[] = [];
  for (const cluster of clusters) {
    const release = cluster.news.some((news) => official.has(news.outlet));
    const promo =
      PROMO_HEADLINE.test(cluster.keyword) && !CONSUMER_RIGHTS_HEADLINE.test(cluster.keyword);
    const headline = PRACTICAL_HEADLINE.test(cluster.keyword) && !promo;
    (release && headline ? both : release ? released : headline ? practical : rest).push(cluster);
  }
  const turns = Array.from({ length: Math.max(released.length, practical.length) }, (_, index) => [
    released[index],
    practical[index],
  ])
    .flat()
    .filter((cluster) => cluster !== undefined);
  return [...both, ...turns, ...rest];
}

/**
 * A cluster's links with its press releases first. A release is the oldest item of its story, so
 * among the links a post is written from it would lose its place to newer outlets.
 */
export function pressReleasesFirst<T extends { readonly outlet: string }>(
  news: readonly T[],
  official: ReadonlySet<string>,
): T[] {
  return news.toSorted((a, b) => Number(official.has(b.outlet)) - Number(official.has(a.outlet)));
}

function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < MIN_COMPOUND_TOKEN_CHARS || b.length < MIN_COMPOUND_TOKEN_CHARS) return false;
  return a.startsWith(b) || b.startsWith(a);
}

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
// Major domestic news outlets absent from feeds.json (plus short aliases) that occasionally
// surface as standalone Google Trends keywords instead of an actual story topic.
const KNOWN_NEWS_OUTLETS = [
  "중앙일보",
  "한겨레",
  "국민일보",
  "문화일보",
  "한국일보",
  "서울신문",
  "이데일리",
  "뉴스1",
  "노컷뉴스",
  "KBS",
  "MBC",
  "YTN",
  "MBN",
  "채널A",
  "TV조선",
  "EBS",
  "디지털타임스",
  "조선비즈",
  "비즈워치",
  "매경",
  "한경",
  "서경",
  "연합",
] as const;

const NewsSchema = z
  .object({
    "ht:news_item_title": z.string().trim().min(1).max(300),
    "ht:news_item_url": HttpUrlSchema,
    "ht:news_item_source": z.string().trim().max(120).optional(),
  })
  .transform((n) => ({
    title: n["ht:news_item_title"],
    url: n["ht:news_item_url"],
    ...(n["ht:news_item_source"] ? { source: n["ht:news_item_source"] } : {}),
  }));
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
const PickSchema = z.strictObject({
  keyword: z.string().min(1),
  traffic: z.number().nonnegative().nullable(),
  config: SourcesSchema,
});
type Trend = z.output<typeof TrendSchema>;
type Candidate = Trend | GoogleNewsCluster | FeedCluster;
/** A topic provider; chooseTopics screens each in its own phase. */
export type CandidateKind = Candidate["kind"];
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
 * Whether a Google Trends keyword is just a news outlet's own name (matching a configured news
 * outlet, a known Korean media brand, or any linked item's `ht:news_item_source`), not a topic.
 */
export function isNewsOutletKeyword(
  topic: {
    readonly keyword: string;
    readonly news: readonly { readonly source?: string }[];
  },
  outlets: ReadonlySet<string>,
): boolean {
  const key = normalize(topic.keyword);
  return (
    key !== "" &&
    (outlets.has(key) ||
      topic.news.some((item) => item.source !== undefined && normalize(item.source) === key))
  );
}

/**
 * Whether a candidate re-tells the story of an article published within STORY_WINDOW_MS: it links
 * a page the article cites, its top headline shares MIN_SHARED_HEADLINE_TOKENS words with the
 * article's title and tags, or the whole Trends search term is one of the article's tags (a single
 * shared word such as a company name would block that company's unrelated news). Google
 * News and feed keywords are whole headlines, so only the URL and headline rules apply to them.
 */
export function retellsStory(
  topic: Pick<Candidate, "kind" | "keyword" | "news">,
  article: Pick<Article, "title" | "tags"> & {
    readonly sources: readonly Pick<Article["sources"][number], "url">[];
  },
): boolean {
  const urls = new Set(topic.news.map((n) => n.url));
  const words = [...new Set([article.title, ...article.tags].flatMap(storyTokens))];
  const tags = new Set(article.tags.map(normalize));
  const candidateTokens = new Set([
    ...storyTokens(topic.news[0]?.title ?? ""),
    ...(topic.kind === "trends" ? storyTokens(topic.keyword) : []),
  ]);
  let shared = 0;
  for (const token of candidateTokens) {
    if (words.some((word) => tokensMatch(token, word))) shared++;
  }
  return (
    article.sources.some((s) => urls.has(s.url)) ||
    shared >= MIN_SHARED_HEADLINE_TOKENS ||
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
 * Screen Trends and at most six feed clusters (practical headlines first), then try every topic
 * with lasting search demand (practical information such as subscriptions, benefits and rules)
 * before news of the moment;
 * at most six Google News clusters stay the fallback. Yield safety-approved candidates with lazy
 * source collection so article rejections share budgets instead of restarting discovery.
 */
export async function* chooseTopics(
  context: TrendContext,
  id: ArticleId,
  onPhaseFailure: (phase: CandidateKind, error: unknown, classifying: boolean) => void,
) {
  const { store, env, signal } = context;
  const approved = store.content.listApproved();
  const recent = approved.filter((a) => Date.now() - Date.parse(a.publishedAt) <= STORY_WINDOW_MS);
  const seen = new Set<string>();
  const excluded = new Set<string | null>(env.TOPIC_EXCLUDE);
  /** One provider's eligible, safety-approved topics outside TOPIC_EXCLUDE: lasting first, then TOPIC_PRIORITY. */
  async function screen(
    phase: CandidateKind,
  ): Promise<readonly { topic: Candidate; lasting: boolean; rank: number }[]> {
    let classifying = false;
    try {
      let topics: Iterable<Candidate> | AsyncIterable<Candidate>;
      let limit: number;
      const outlets = new Set([...KNOWN_NEWS_OUTLETS].map(normalize));
      switch (phase) {
        case "trends": {
          const body = await request(env.TRENDS_RSS_URL, {
            timeout: env.HTTP_TIMEOUT_MS,
            maxBytes: env.SOURCE_MAX_BYTES,
            signal,
          });
          const feed = FeedSchema.parse(Bun.XML.parse(body));
          if (await Bun.file(env.FEED_CONFIG_PATH).exists()) {
            try {
              for (const outlet of await newsOutlets(env)) outlets.add(normalize(outlet));
            } catch (error) {
              signal.throwIfAborted();
              recordRunEvent({
                status: "warning",
                code: "feed-config-unavailable",
                cause: error instanceof Error ? error.message : String(error),
              });
            }
          }
          topics = feed.rss.channel.item.toSorted((a, b) => b.traffic - a.traffic);
          limit = env.TRENDS_MAX_CANDIDATES;
          break;
        }
        case "feeds": {
          // The feed list is read only when the database it filled has clusters.
          const clusters = feedClusters(env);
          topics = clusters.length
            ? screeningOrder(clusters, await officialOutlets(env))
            : clusters;
          limit = MAX_GOOGLE_NEWS_CLUSTERS;
          break;
        }
        case "google-news":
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
          (topic.kind === "trends" && isNewsOutletKeyword(topic, outlets)) ||
          seen.has(keyword) ||
          candidates.has(keyword) ||
          covered(store, approved, topic) ||
          recent.some((a) => retellsStory(topic, a)) ||
          store.jobs.get(rejectedKey(id, topic.keyword))?.status === "succeeded"
        )
          continue;
        candidates.set(keyword, topic);
        if (candidates.size === limit) break;
      }
      if (!candidates.size) return [];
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
      // A stable sort keeps traffic/section order within each rank.
      const screened = [...candidates.values()].flatMap((topic) => {
        const decision = allowed.get(topic.keyword);
        if (!decision || excluded.has(decision.category)) return [];
        if (env.TOPIC_REQUIRE_LASTING && !decision.lasting) return [];
        const rank =
          (decision.lasting ? 0 : 2) + (decision.category === env.TOPIC_PRIORITY ? 0 : 1);
        return [{ topic, lasting: decision.lasting, rank }];
      });
      return screened.toSorted((a, b) => a.rank - b.rank);
    } catch (error) {
      onPhaseFailure(phase, error, classifying);
      return [];
    }
  }
  const offer = (topic: Candidate) => ({
    keyword: topic.keyword,
    async prepare() {
      const newsSources = await fetchNews(topic, env, signal);
      if (newsSources.length < MIN_SOURCES) return null;
      return {
        async enrich() {
          const { extraSources, brief } = await enrichWithDeepResearch(
            topic.keyword,
            newsSources,
            env,
            signal,
          );
          const sources = [...extraSources, ...newsSources].slice(0, 8);
          const extraUrls = new Set(extraSources.map((s) => s.url));
          const pick = PickSchema.parse({
            keyword: topic.keyword,
            traffic: topic.traffic,
            config: {
              sources: sources.map(({ url, title }) => ({
                url,
                title,
                format: extraUrls.has(url) ? ("reference" as const) : ("news" as const),
              })),
            },
          });
          return { pick, sources, researchBrief: brief };
        },
      };
    },
  });
  const pooled = [...(await screen("trends")), ...(env.FEED_TOPICS ? await screen("feeds") : [])];
  // Lasting topics from either provider first (priority order within lasting); remaining Trends stay ahead of remaining feeds.
  for (const { topic } of pooled.toSorted(
    (a, b) => (a.lasting ? a.rank : 2) - (b.lasting ? b.rank : 2),
  ))
    yield offer(topic);
  if (!env.GOOGLE_NEWS_FALLBACK) return;
  for (const { topic } of await screen("google-news")) yield offer(topic);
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
  let official: ReadonlySet<string> = new Set();
  let release: { readonly title: string; readonly url: string } | undefined;
  if (env.FEED_TOPICS) {
    try {
      official = await officialOutlets(env);
      if (!(trend.kind === "feeds" && trend.news.some((item) => official.has(item.outlet)))) {
        release = await matchingPolicyRelease(env, official, trend.keyword, trend.news);
      }
    } catch {
      signal.throwIfAborted();
      recordRunEvent({ status: "warning", code: "official-feed-unavailable" });
    }
  }
  const listed = trend.kind === "feeds" ? pressReleasesFirst(trend.news, official) : trend.news;
  const originals = [...new Map(listed.map((n) => [n.url, n])).values()].slice(
    0,
    MAX_NEWS_PER_TREND,
  );
  const urls = originals.map((item) => ({ ...item, decode: trend.kind === "google-news" }));
  if (release) urls.unshift({ ...release, decode: false });
  for (const news of urls) {
    if (sources.length === MAX_NEWS_PER_TREND) break;
    signal.throwIfAborted();
    try {
      const url = news.decode ? await decodePublisher(news.url, env, signal) : news.url;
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
      const page = localFailure(error, signal);
      // A partially usable cluster still works. If it cannot meet MIN_SOURCES, preserve a
      // permanent failure over transient ones so exhaustion is classified accurately; a page
      // that does not parse counts like one that is not UTF-8 (both invalid-external-data).
      if (!failure || !page.transient) failure = page;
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
