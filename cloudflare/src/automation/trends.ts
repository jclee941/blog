import { z } from "zod";
import { fetchSource } from "./collect";
import { SourcesSchema } from "./env";
import type { WorkerSettings } from "./env";
import { enrichWithDeepResearch } from "./deep-research";
import { feedClusters, newsOutlets, officialOutlets, storyTokens } from "./feeds";
import type { FeedCluster } from "./feeds";
import { decodePublisher, googleNews, MAX_GOOGLE_NEWS_CLUSTERS } from "./google-news";
import type { GoogleNewsCluster } from "./google-news";
import { localFailure, request } from "./http";
import type { WorkerError } from "./http";
import { classify } from "./model";
import { matchingPolicyRelease } from "./policy-release";
import { record as recordRunEvent } from "./runlog";
import { HttpUrlSchema } from "./schema";
import type { Article, ArticleId, Lease, SourceInput } from "./schema";
import type { ApprovedArticleSummary, CfBlogStore } from "./storage";
import { many, parseXml } from "./xml";

const MIN_SOURCES = 2;
const MAX_NEWS_PER_TREND = 5;
const MULTIPLIERS: Readonly<Record<string, number>> = { "": 1, k: 1e3, m: 1e6, 천: 1e3, 만: 1e4 };
const STORY_WINDOW_MS = 48 * 3_600_000;
const MIN_SHARED_HEADLINE_TOKENS = 2;
const MIN_COMPOUND_TOKEN_CHARS = 4;

const PRACTICAL_HEADLINE =
  /청약|분양|재건축|재개발|공시가|보유세|종부세|양도세|상속세|증여세|취득세|세액공제|연말정산|환급|연금|정년|최저임금|실업급여|육아휴직|지원금|보조금|장려금|바우처|금리|주담대|대출|디딤돌|보금자리론|버팀목|사잇돌|전세|월세|보증금|보험료|건보료|공공요금|요금|교통비|교통카드|지역화폐/u;
const PROMO_HEADLINE =
  /VIP|원데이\s*패스|팝업\s*스토어|한정판\s*굿즈|프로모션|경품\s*이벤트|(?:기프트\s*카드|사은|스페셜|명품|백화점).{0,16}(?:패키지|세트|행사|증정)/iu;
const CONSUMER_RIGHTS_HEADLINE =
  /환급|개편|규제|법안|약관|수수료|피해|주의보|리콜|지원금|보조금|세금|공제/u;
const EPHEMERAL_WIRE_HEADLINE =
  /(?:세미나|포럼|심포지엄|컨퍼런스|콘퍼런스|워크숍|토론회|간담회|설명회)(?:\s*(?:개최|열어|열려|성료|진행|마쳐))?|라운드\s*테이블|(?:견본\s*주택|모델\s*하우스).{0,24}(?:방문|인파|북적|성황|몰려|발길|오픈\s*첫날)|방문객.{0,12}(?:명|북적|성황|몰려)|(?:업무\s*협약(?:\s*\(MOU\))?|MOU)\s*(?:체결|맺어)|(?:시상식|표창|기념식|출범식|발대식)\s*(?:개최|열어|열려|성료|진행)?/u;
const ACTIONABLE_CHANGE_HEADLINE =
  /개편|개정|시행|확대|축소|완화|강화|상향|하향|인하|인상|동결|유예|연장|신설|폐지|도입|변경|지급|환급|공제|법안|규제|약관|수수료|분양가|모집\s*공고|입주자\s*모집|청약\s*일정|청약\s*접수|지원\s*대상|적용\s*대상|자격\s*요건|소득\s*기준|자산\s*기준|대출\s*한도|세율|지원금|보조금|대책|피해|주의보|리콜/u;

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

export function screeningOrder<
  T extends { readonly keyword: string; readonly news: readonly { readonly outlet: string }[] },
>(clusters: readonly T[], official: ReadonlySet<string>): T[] {
  const both: T[] = [];
  const released: T[] = [];
  const practical: T[] = [];
  const rest: T[] = [];
  const demoted: T[] = [];
  for (const cluster of clusters) {
    const release = cluster.news.some((news) => official.has(news.outlet));
    const promo =
      PROMO_HEADLINE.test(cluster.keyword) && !CONSUMER_RIGHTS_HEADLINE.test(cluster.keyword);
    const ephemeral =
      EPHEMERAL_WIRE_HEADLINE.test(cluster.keyword) &&
      !ACTIONABLE_CHANGE_HEADLINE.test(cluster.keyword);
    if (ephemeral) {
      demoted.push(cluster);
      continue;
    }
    const headline = PRACTICAL_HEADLINE.test(cluster.keyword) && !promo;
    (release && headline ? both : release ? released : headline ? practical : rest).push(cluster);
  }
  const turns = Array.from({ length: Math.max(released.length, practical.length) }, (_, index) => [
    released[index],
    practical[index],
  ])
    .flat()
    .filter((cluster): cluster is T => cluster !== undefined);
  return [...both, ...turns, ...rest, ...demoted];
}

export function pressReleasesFirst<T extends { readonly outlet: string }>(
  news: readonly T[],
  official: ReadonlySet<string>,
): T[] {
  return [...news].sort((a, b) => Number(official.has(b.outlet)) - Number(official.has(a.outlet)));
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

export type TrendCandidate = z.output<typeof TrendSchema>;
export type TopicCandidate = TrendCandidate | GoogleNewsCluster | FeedCluster;
export type CandidateKind = TopicCandidate["kind"];
export type TrendPick = z.infer<typeof PickSchema>;

export type TrendContext = {
  readonly store: CfBlogStore;
  readonly lease: Lease;
  readonly settings: WorkerSettings;
  readonly bucket: R2Bucket;
  readonly signal: AbortSignal;
};

const pickKey = (id: ArticleId) => `trend-pick:${id}`;
const coverageKey = (keyword: string) => `trend:${normalize(keyword).slice(0, 200)}`;
const rejectedKey = (id: ArticleId, keyword: string) =>
  `trend-rejected:${id}:${normalize(keyword).slice(0, 200)}`;

export const normalize = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");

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

export function retellsStory(
  topic: Pick<TopicCandidate, "kind" | "keyword" | "news">,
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

export async function trendPick(store: CfBlogStore, id: ArticleId): Promise<TrendPick | null> {
  const job = await store.getJob(pickKey(id));
  return job?.status === "succeeded" && job.result
    ? PickSchema.parse(JSON.parse(job.result))
    : null;
}

export async function rememberTrend(
  context: Pick<TrendContext, "store" | "lease">,
  pick: TrendPick,
  id: ArticleId,
): Promise<void> {
  await recordJobFlag(context, coverageKey(pick.keyword), id);
  await recordJobFlag(context, pickKey(id), JSON.stringify(pick));
}

export async function rejectTrend(
  context: Pick<TrendContext, "store" | "lease">,
  keyword: string,
  id: ArticleId,
): Promise<void> {
  await recordJobFlag(context, rejectedKey(id, keyword), "unusable-article");
}

async function recordJobFlag(
  context: Pick<TrendContext, "store" | "lease">,
  key: string,
  result: string,
): Promise<void> {
  await context.store.recordFlag(context.lease, key, result);
}

async function covered(
  store: CfBlogStore,
  approved: readonly Pick<ApprovedArticleSummary, "title" | "tags">[],
  trend: { readonly keyword: string },
): Promise<boolean> {
  const keyword = normalize(trend.keyword);
  const existingJob = await store.getJob(coverageKey(trend.keyword));
  return (
    existingJob?.status === "succeeded" ||
    approved.some(
      (a) => normalize(a.title).includes(keyword) || a.tags.some((t) => normalize(t) === keyword),
    )
  );
}

const GLOBAL_FAILURES: ReadonlySet<string> = new Set([
  "model-not-configured",
  "new-articles-disabled",
  "daily-limit-reached",
]);
const MODEL_CONFIGURATION_FAILURES: ReadonlySet<string> = new Set([
  "http-401",
  "http-403",
  "http-404",
  "http-405",
  "http-415",
]);
export const MODEL_CALL_FAILURES: ReadonlySet<string> = new Set([
  ...GLOBAL_FAILURES,
  ...MODEL_CONFIGURATION_FAILURES,
]);

export function sharedFailureCodes(modelCall: boolean): ReadonlySet<string> {
  return modelCall ? MODEL_CALL_FAILURES : GLOBAL_FAILURES;
}

export type ScreenedTopicsResult = {
  readonly candidates: readonly TopicCandidate[];
  readonly phaseFailed: boolean;
};

/**
 * Screen Google Trends KR, D1 feed clusters, and optional Google News fallback.
 * Returns serializable candidate list suitable for durable Workflow steps.
 */
export async function screenTopicCandidates(
  context: TrendContext,
  id: ArticleId,
): Promise<ScreenedTopicsResult> {
  const { store, settings, bucket, signal } = context;
  const recentCutoff = new Date(Date.now() - STORY_WINDOW_MS).toISOString();
  const [approved, recent] = await Promise.all([
    store.listApprovedSummaries(signal),
    store.listApproved({ since: recentCutoff, signal }),
  ]);
  const seen = new Set<string>();
  const excluded = new Set<string | null>(settings.TOPIC_EXCLUDE);
  let phaseFailed = false;

  async function screenPhase(
    phase: CandidateKind,
  ): Promise<readonly { topic: TopicCandidate; lasting: boolean; rank: number }[]> {
    let classifying = false;
    try {
      let topics: Iterable<TopicCandidate> | AsyncIterable<TopicCandidate>;
      let limit: number;
      const outlets = new Set([...KNOWN_NEWS_OUTLETS, ...newsOutlets()].map(normalize));

      switch (phase) {
        case "trends": {
          const body = await request(settings.TRENDS_RSS_URL, {
            timeout: settings.HTTP_TIMEOUT_MS,
            maxBytes: settings.SOURCE_MAX_BYTES,
            signal,
          });
          const feed = FeedSchema.parse(parseXml(body));
          topics = [...feed.rss.channel.item].sort((a, b) => b.traffic - a.traffic);
          limit = settings.TRENDS_MAX_CANDIDATES;
          break;
        }
        case "feeds": {
          const clusters = await feedClusters(store.db, settings);
          topics = clusters.length ? screeningOrder(clusters, officialOutlets()) : clusters;
          limit = MAX_GOOGLE_NEWS_CLUSTERS;
          break;
        }
        case "google-news":
          topics = googleNews(settings, signal);
          limit = MAX_GOOGLE_NEWS_CLUSTERS;
          break;
      }

      const candidates = new Map<string, TopicCandidate>();
      for await (const topic of topics) {
        const keyword = normalize(topic.keyword);
        if (
          topic.news.length < MIN_SOURCES ||
          keyword === "" ||
          (topic.kind === "trends" && isNewsOutletKeyword(topic, outlets)) ||
          seen.has(keyword) ||
          candidates.has(keyword) ||
          (await covered(store, approved, topic)) ||
          recent.some((a) => retellsStory(topic, a)) ||
          (await store.getJob(rejectedKey(id, topic.keyword)))?.status === "succeeded"
        ) {
          continue;
        }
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
        settings,
        bucket,
        signal,
      );
      for (const keyword of candidates.keys()) seen.add(keyword);

      const screened = [...candidates.values()].flatMap((topic) => {
        const decision = allowed.get(topic.keyword);
        if (!decision || excluded.has(decision.category)) return [];
        if (settings.TOPIC_REQUIRE_LASTING && !decision.lasting) return [];
        const rank =
          (decision.lasting ? 0 : 2) + (decision.category === settings.TOPIC_PRIORITY ? 0 : 1);
        return [{ topic, lasting: decision.lasting, rank }];
      });
      return screened.sort((a, b) => a.rank - b.rank);
    } catch (error) {
      const { code } = localFailure(error, signal, sharedFailureCodes(classifying));
      phaseFailed = true;
      recordRunEvent(
        {
          status: "warning",
          code: "phase-rejected",
          articleId: id,
          phase,
          cause: code,
        },
        signal,
      );
      return [];
    }
  }

  const pooled = [
    ...(await screenPhase("trends")),
    ...(settings.FEED_TOPICS ? await screenPhase("feeds") : []),
  ];
  const ordered = [...pooled]
    .sort((a, b) => (a.lasting ? a.rank : 2) - (b.lasting ? b.rank : 2))
    .map((entry) => entry.topic);

  if (settings.GOOGLE_NEWS_FALLBACK) {
    const fallback = (await screenPhase("google-news")).map((entry) => entry.topic);
    ordered.push(...fallback);
  }

  return { candidates: ordered, phaseFailed };
}

/** Collect news pages + optional policy release + Deep Research enrichment for one candidate. */
export async function prepareAndEnrichCandidate(
  topic: TopicCandidate,
  context: Pick<TrendContext, "store" | "settings" | "bucket" | "signal"> & {
    readonly onDeepResearchStart?: () => void;
  },
): Promise<{
  readonly pick: TrendPick;
  readonly sources: readonly SourceInput[];
  readonly researchBrief: string | null;
} | null> {
  const newsSources = await fetchCandidateNews(
    topic,
    context.store.db,
    context.settings,
    context.signal,
  );
  if (newsSources.length < MIN_SOURCES) return null;

  context.onDeepResearchStart?.();
  const { extraSources, brief } = await enrichWithDeepResearch(
    topic.keyword,
    newsSources,
    context.settings,
    context.bucket,
    context.signal,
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
}

async function fetchCandidateNews(
  trend: TopicCandidate,
  db: D1Database,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<SourceInput[]> {
  const sources: SourceInput[] = [];
  const seen = new Set<string>();
  let failure: WorkerError | null = null;
  let official: ReadonlySet<string> = new Set();
  let release: { readonly title: string; readonly url: string } | undefined;

  if (settings.FEED_TOPICS) {
    try {
      official = officialOutlets();
      if (!(trend.kind === "feeds" && trend.news.some((item) => official.has(item.outlet)))) {
        release = await matchingPolicyRelease(db, settings, official, trend.keyword, trend.news);
      }
    } catch {
      signal.throwIfAborted();
      recordRunEvent({ status: "warning", code: "official-feed-unavailable" }, signal);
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
      const url = news.decode ? await decodePublisher(news.url, settings, signal) : news.url;
      if (seen.has(url)) continue;
      seen.add(url);
      const source = await fetchSource({ ...news, url, format: "news" }, settings, signal);
      if (
        source.publishedAt !== null &&
        Date.now() - Date.parse(source.publishedAt) > settings.NEWS_MAX_AGE_HOURS * 3_600_000
      ) {
        continue;
      }
      sources.push(source);
    } catch (error) {
      const page = localFailure(error, signal);
      if (!failure || !page.transient) failure = page;
    }
  }

  if (sources.length < MIN_SOURCES && failure) throw failure;
  return sources;
}
