import { z } from "zod";
import { localFailure, request, WorkerError } from "./http";
import { HttpUrlSchema, sha256Hex, TopicCategorySchema } from "./schema";
import type { WorkerSettings } from "./env";
import { many, parseXml } from "./xml";

const HOUR_MS = 3_600_000;
const FUTURE_TOLERANCE_MS = 10 * 60_000;
const MAX_SUMMARY_CHARS = 500;
const MIN_SHARED_TITLE_TOKENS = 2;
const MIN_SHARED_TITLE_RATIO = 0.3;
const MAX_TOKEN_SHARE = 0.01;
const MIN_COMMON_TOKEN_COUNT = 5;
const MIN_OUTLETS = 2;
const STALE_AFTER_HOURS = 24;
const SUSTAINED_POLLS = 3;
const FEED_FETCH_CONCURRENCY = 6;
const FEED_TRANSIENT_ATTEMPTS = 3;
const FEED_TIMEOUT_ATTEMPTS = 2;
const FEED_RETRY_DELAY_MS = 500;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const FEED_ACCEPT_HEADER = "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8";

const FeedUrlSchema = HttpUrlSchema.refine((value) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname));
}, "Feed URLs must use https");

export const FeedConfigItemSchema = z
  .strictObject({
    url: FeedUrlSchema,
    outlet: z.string().min(1).max(80),
    category: TopicCategorySchema,
    official: z.boolean().optional(),
    service: z.literal("policy-news").optional(),
  })
  .readonly();

export type ConfiguredFeed = z.infer<typeof FeedConfigItemSchema>;

/** 26 feeds kept in sync with config/feeds.json (with direct view.asiae.co.kr RSS URL). */
export const DEFAULT_FEEDS: readonly ConfiguredFeed[] = [
  { url: "https://www.yna.co.kr/rss/news.xml", outlet: "연합뉴스", category: "society" },
  { url: "https://www.yna.co.kr/rss/economy.xml", outlet: "연합뉴스", category: "economy" },
  { url: "https://www.yna.co.kr/rss/society.xml", outlet: "연합뉴스", category: "society" },
  {
    url: "https://www.khan.co.kr/rss/rssdata/total_news.xml",
    outlet: "경향신문",
    category: "society",
  },
  { url: "https://rss.donga.com/total.xml", outlet: "동아일보", category: "society" },
  { url: "https://rss.donga.com/economy.xml", outlet: "동아일보", category: "economy" },
  {
    url: "https://www.chosun.com/arc/outboundfeeds/rss/?outputType=xml",
    outlet: "조선일보",
    category: "society",
  },
  {
    url: "https://www.chosun.com/arc/outboundfeeds/rss/category/economy/?outputType=xml",
    outlet: "조선일보",
    category: "economy",
  },
  { url: "https://www.hankyung.com/feed/all-news", outlet: "한국경제", category: "economy" },
  { url: "https://www.mk.co.kr/rss/30000001/", outlet: "매일경제", category: "economy" },
  {
    url: "https://news.sbs.co.kr/news/SectionRssFeed.do?sectionId=01&plink=RSSREADER",
    outlet: "SBS",
    category: "society",
  },
  {
    url: "https://news.sbs.co.kr/news/SectionRssFeed.do?sectionId=02&plink=RSSREADER",
    outlet: "SBS",
    category: "economy",
  },
  {
    url: "https://news.sbs.co.kr/news/SectionRssFeed.do?sectionId=03&plink=RSSREADER",
    outlet: "SBS",
    category: "society",
  },
  {
    url: "https://news-ex.jtbc.co.kr/v1/get/rss/section/economy",
    outlet: "JTBC",
    category: "economy",
  },
  { url: "https://www.newsis.com/RSS/sokbo.xml", outlet: "뉴시스", category: "society" },
  { url: "https://www.newsis.com/RSS/economy.xml", outlet: "뉴시스", category: "economy" },
  { url: "https://rss.mt.co.kr/mt_news.xml", outlet: "머니투데이", category: "economy" },
  {
    url: "https://www.fnnews.com/rss/r20/fn_realnews_all.xml",
    outlet: "파이낸셜뉴스",
    category: "economy",
  },
  {
    url: "https://www.fnnews.com/rss/r20/fn_realnews_realestate.xml",
    outlet: "파이낸셜뉴스",
    category: "economy",
  },
  { url: "https://www.hankyung.com/feed/realestate", outlet: "한국경제", category: "economy" },
  { url: "https://view.asiae.co.kr/rss/all.htm", outlet: "아시아경제", category: "economy" },
  { url: "https://rss.ohmynews.com/rss/ohmynews.xml", outlet: "오마이뉴스", category: "society" },
  {
    url: "https://www.segye.com/Articles/RSSList/segye_recent.xml",
    outlet: "세계일보",
    category: "society",
  },
  { url: "https://www.pressian.com/api/v3/site/rss/news", outlet: "프레시안", category: "society" },
  {
    url: "https://www.mohw.go.kr/rss/board.es?mid=a10503000000&bid=0027",
    outlet: "보건복지부",
    category: "society",
    official: true,
  },
  {
    url: "https://apis.data.go.kr/1371000/policyNewsService2/policyNewsList2",
    outlet: "정책브리핑",
    category: "society",
    official: true,
    service: "policy-news",
  },
];

export function officialOutlets(
  feeds: readonly ConfiguredFeed[] = DEFAULT_FEEDS,
): ReadonlySet<string> {
  return new Set(feeds.filter((f) => Boolean(f.official)).map((f) => f.outlet));
}

export function newsOutlets(feeds: readonly ConfiguredFeed[] = DEFAULT_FEEDS): ReadonlySet<string> {
  return new Set(feeds.filter((f) => !f.official).map((f) => f.outlet));
}

const TextSchema = z.union([
  z.string(),
  z.object({ "#text": z.string() }).transform((value) => value["#text"]),
]);

const RssItemSchema = z
  .object({
    title: TextSchema,
    link: TextSchema,
    pubDate: TextSchema.optional(),
    "dc:date": TextSchema.optional(),
    description: TextSchema.optional(),
  })
  .transform((item) => ({
    title: item.title,
    url: item.link.trim().replaceAll("&amp;", "&"),
    date: item.pubDate ?? item["dc:date"] ?? "",
    summary: item.description ?? "",
  }));

const AtomLinkSchema = z.object({ "@href": z.string(), "@rel": z.string().optional() });
const AtomEntrySchema = z
  .object({
    title: TextSchema,
    link: many(AtomLinkSchema),
    updated: TextSchema.optional(),
    published: TextSchema.optional(),
    summary: TextSchema.optional(),
  })
  .transform((entry) => ({
    title: entry.title,
    url: (
      entry.link.find((l) => (l["@rel"] ?? "alternate") === "alternate")?.["@href"] ?? ""
    ).trim(),
    date: entry.published ?? entry.updated ?? "",
    summary: entry.summary ?? "",
  }));

const PolicyNewsItemSchema = z
  .object({
    Title: TextSchema,
    OriginalUrl: TextSchema,
    ApproveDate: TextSchema,
    SubTitle1: TextSchema.optional(),
  })
  .transform((item) => {
    const url = URL.parse(item.OriginalUrl.trim());
    url?.searchParams.delete("call_from");
    return {
      title: item.Title,
      url: url?.href ?? "",
      date: item.ApproveDate.replace(/^(\d{2})\/(\d{2})\/(\d{4})/, "$3-$1-$2"),
      summary: item.SubTitle1 ?? "",
    };
  });

const DocumentSchema = z.union([
  z.object({ rss: z.object({ channel: z.object({ item: many(z.unknown()) }) }) }),
  z.object({ feed: z.object({ entry: many(z.unknown()) }) }),
  z.object({
    response: z.object({
      header: z.object({ resultCode: z.literal("0") }),
      body: z.preprocess(
        (value) => (value === "" ? {} : value),
        z.object({ NewsItem: many(z.unknown()) }),
      ),
    }),
  }),
]);

const StoredItemSchema = z.object({
  url: HttpUrlSchema,
  title: z.string().min(1).max(300),
  summary: z.string().max(MAX_SUMMARY_CHARS),
});

export type FeedCluster = {
  readonly kind: "feeds";
  readonly keyword: string;
  readonly traffic: null;
  readonly news: readonly {
    readonly url: string;
    readonly title: string;
    readonly outlet: string;
  }[];
};

export type FeedRow = {
  readonly url: string;
  readonly outlet: string;
  readonly title: string;
  readonly publishedAt: number;
};

export type FeedHealthIssue = {
  readonly id: string;
  readonly outlet: string;
  readonly category: string;
  readonly code: string;
  readonly streak: number;
};

/**
 * Words that can identify a story. Counts, dates and ordinals start with a digit and recur across
 * unrelated news, and one-letter fragments are mostly particles.
 */
export const storyTokens = (text: string): string[] =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter((token) => /^(?!\p{Nd}).{2,}$/su.test(token));

export function feedAddress(feed: ConfiguredFeed, settings: WorkerSettings, now: number): string {
  if (feed.service === undefined) return feed.url;
  if (!settings.DATA_GO_KR_SERVICE_KEY) throw new WorkerError("service-key-missing");
  const day = (instant: number) =>
    new Date(instant + 9 * HOUR_MS).toISOString().slice(0, 10).replaceAll("-", "");
  const url = new URL(feed.url);
  url.searchParams.set("serviceKey", settings.DATA_GO_KR_SERVICE_KEY);
  url.searchParams.set("startDate", day(now - 24 * HOUR_MS));
  url.searchParams.set("endDate", day(now));
  return url.href;
}

export async function feedKey(feed: ConfiguredFeed): Promise<string> {
  const url = new URL(feed.url);
  url.hash = "";
  for (const name of [...url.searchParams.keys()]) {
    if (
      /^(?:service[_-]?key|api[_-]?key|key|(?:access[_-]?)?token|password|signature|credential|auth(?:orization)?)$/i.test(
        name,
      )
    ) {
      url.searchParams.delete(name);
    }
  }
  url.searchParams.sort();
  return sha256Hex(JSON.stringify([feed.outlet, feed.category, url.href]));
}

export async function sustainedFeedIssues(db: D1Database): Promise<readonly FeedHealthIssue[]> {
  const result = await db
    .prepare(
      `SELECT feed_key AS id, outlet, category, code, streak
       FROM feed_health
       WHERE code IS NOT NULL AND streak >= ?
       ORDER BY streak DESC, outlet, category, feed_key`,
    )
    .bind(SUSTAINED_POLLS)
    .all<FeedHealthIssue>();
  return result.results;
}

interface HealthRow {
  readonly last_success_at: number | null;
  readonly newest_at: number | null;
  readonly code: string | null;
  readonly streak: number;
}

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchFeedBodyWithRetry(
  feed: ConfiguredFeed,
  settings: WorkerSettings,
  started: number,
  signal: AbortSignal,
): Promise<string> {
  const address = feedAddress(feed, settings, started);
  let sawTimeout = false;
  for (let attempt = 1; ; attempt++) {
    const attemptStarted = performance.now();
    try {
      return await request(
        address,
        {
          timeout: settings.HTTP_TIMEOUT_MS,
          maxBytes: settings.NEWS_MAX_BYTES,
          signal,
          redirects: "same-domain",
        },
        {
          headers: {
            Accept: FEED_ACCEPT_HEADER,
            "User-Agent": "Mozilla/5.0 (compatible; BlogFeedCollector/1.0; +https://blog.jclee.me)",
          },
        },
      );
    } catch (error) {
      if (error instanceof WorkerError && error.code === "http-timeout-or-cancelled") {
        sawTimeout = true;
      }
      const maxAttempts = sawTimeout ? FEED_TIMEOUT_ATTEMPTS : FEED_TRANSIENT_ATTEMPTS;
      if (
        signal.aborted ||
        !(error instanceof WorkerError) ||
        !error.transient ||
        attempt >= maxAttempts
      ) {
        throw error;
      }
      console.warn(
        JSON.stringify({
          status: "warning",
          code: "feed-fetch-retry",
          outlet: feed.outlet,
          category: feed.category,
          attempt,
          maxAttempts,
          cause: error.code,
          ms: Math.round(performance.now() - attemptStarted),
        }),
      );
      if (!(await pause(FEED_RETRY_DELAY_MS * attempt, signal))) {
        throw error;
      }
    }
  }
}

export async function collectFeeds(
  db: D1Database,
  settings: WorkerSettings,
  signal: AbortSignal,
  feeds: readonly ConfiguredFeed[] = DEFAULT_FEEDS,
): Promise<{
  readonly feeds: number;
  readonly ok: number;
  readonly inserted: number;
  readonly pruned: number;
  readonly failed: readonly {
    readonly outlet: string;
    readonly category: string;
    readonly code: string;
  }[];
  readonly stale: readonly string[];
}> {
  const keyedFeeds = await Promise.all(
    feeds.map(async (feed) => ({ feed, key: await feedKey(feed) })),
  );

  // Clean up feed_health rows for removed feeds
  if (keyedFeeds.length > 0) {
    const placeholders = keyedFeeds.map(() => "?").join(", ");
    await db
      .prepare(`DELETE FROM feed_health WHERE feed_key NOT IN (${placeholders})`)
      .bind(...keyedFeeds.map((f) => f.key))
      .run();
  }

  const failed: { outlet: string; category: string; code: string }[] = [];
  const stale = new Set<string>();
  let ok = 0;
  let inserted = 0;

  const observeHealth = async (
    feed: ConfiguredFeed,
    key: string,
    started: number,
    failure: string | null,
    latest: number | null,
  ): Promise<boolean> => {
    const prior = await db
      .prepare(
        "SELECT last_success_at, newest_at, code, streak FROM feed_health WHERE feed_key = ?",
      )
      .bind(key)
      .first<HealthRow>();
    const newest = Math.max(prior?.newest_at ?? 0, latest ?? 0) || null;
    const isStale =
      !failure && !feed.official && (newest ?? 0) < started - STALE_AFTER_HOURS * HOUR_MS;
    const code = failure ?? (isStale ? "stale" : null);
    const lastSuccess = failure ? (prior?.last_success_at ?? null) : started;
    const ongoing =
      Boolean(code) && Boolean(prior?.code) && (code === "stale") === (prior?.code === "stale");
    const streak = code ? (ongoing ? (prior?.streak ?? 0) + 1 : 1) : 0;

    await db
      .prepare(
        `INSERT INTO feed_health (feed_key, outlet, category, last_success_at, newest_at, code, streak, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_key) DO UPDATE SET
           outlet = excluded.outlet,
           category = excluded.category,
           last_success_at = excluded.last_success_at,
           newest_at = excluded.newest_at,
           code = excluded.code,
           streak = excluded.streak,
           updated_at = excluded.updated_at
         WHERE excluded.updated_at >= feed_health.updated_at`,
      )
      .bind(key, feed.outlet, feed.category, lastSuccess, newest, code, streak, started)
      .run();

    return isStale;
  };

  let nextFeedIndex = 0;
  const pollFeed = async (feed: ConfiguredFeed, key: string): Promise<void> => {
    const started = Date.now();
    try {
      const body = await fetchFeedBodyWithRetry(feed, settings, started, signal);
      const items = await parseFeedItems(body, settings, Date.now());
      const fetchedAt = Date.now();
      let latest: number | null = null;
      const statements: D1PreparedStatement[] = [];
      for (const item of items) {
        latest = Math.max(latest ?? 0, item.publishedAt);
        statements.push(
          db
            .prepare(
              `INSERT INTO feed_items
               (id, feed_key, outlet, category, official, title, url, summary, published_at, fetched_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 title = excluded.title,
                 summary = excluded.summary
               WHERE feed_items.outlet = excluded.outlet AND (feed_items.title <> excluded.title OR feed_items.summary <> excluded.summary)`,
            )
            .bind(
              item.url,
              key,
              feed.outlet,
              feed.category,
              feed.official ? 1 : 0,
              item.title,
              item.url,
              item.summary,
              item.publishedAt,
              fetchedAt,
            ),
        );
      }
      for (let i = 0; i < statements.length; i += 50) {
        const chunk = statements.slice(i, i + 50);
        const results = await db.batch(chunk);
        for (const res of results) {
          inserted += res.meta.changes ?? 0;
        }
      }
      if (await observeHealth(feed, key, started, null, latest)) {
        stale.add(feed.outlet);
      }
      ok++;
    } catch (error) {
      const { code } = localFailure(error, signal);
      await observeHealth(feed, key, started, code, null);
      failed.push({ outlet: feed.outlet, category: feed.category, code });
    }
  };

  const workerCount = Math.min(FEED_FETCH_CONCURRENCY, Math.max(1, keyedFeeds.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        signal.throwIfAborted();
        const index = nextFeedIndex++;
        const entry = keyedFeeds[index];
        if (!entry) return;
        await pollFeed(entry.feed, entry.key);
      }
    }),
  );

  if (ok === 0) throw new WorkerError("feeds-unavailable", true);
  const pruneRes = await db
    .prepare("DELETE FROM feed_items WHERE published_at < ?")
    .bind(Date.now() - settings.FEED_RETENTION_HOURS * HOUR_MS)
    .run();
  const pruned = pruneRes.meta.changes ?? 0;
  return { feeds: feeds.length, ok, inserted, pruned, failed, stale: [...stale] };
}

/** Cluster feed rows in memory into multi-outlet story clusters. */
export function clusterFeedRows(rows: readonly FeedRow[]): FeedCluster[] {
  const titles = rows.map((row) => new Set(storyTokens(row.title)));
  const counts = new Map<string, number>();
  for (const tokens of titles) {
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  const common = Math.max(MIN_COMMON_TOKEN_COUNT, rows.length * MAX_TOKEN_SHARE);
  const groups: { rows: FeedRow[]; lead: Set<string> }[] = [];
  for (const [index, row] of rows.entries()) {
    const tokens = new Set(
      [...(titles[index] ?? [])].filter((token) => (counts.get(token) ?? 0) <= common),
    );
    const group = groups.find(({ lead }) => {
      let shared = 0;
      for (const token of tokens) {
        if (lead.has(token)) shared++;
      }
      return (
        shared >= MIN_SHARED_TITLE_TOKENS &&
        shared >= MIN_SHARED_TITLE_RATIO * Math.min(lead.size, tokens.size)
      );
    });
    if (group) group.rows.push(row);
    else groups.push({ rows: [row], lead: tokens });
  }
  const clusters: { cluster: FeedCluster; outlets: number; newest: number }[] = [];
  for (const group of groups) {
    const ordered = [...group.rows].sort(
      (a, b) => b.publishedAt - a.publishedAt || a.url.localeCompare(b.url),
    );
    const links = new Map<string, { url: string; title: string; outlet: string }>();
    for (const row of ordered) {
      const outlet = row.outlet.normalize("NFKC").toLowerCase();
      if (!links.has(outlet)) {
        links.set(outlet, { url: row.url, title: row.title, outlet: row.outlet });
      }
    }
    const [newest] = ordered;
    if (!newest || links.size < MIN_OUTLETS) continue;
    clusters.push({
      cluster: {
        kind: "feeds",
        keyword: newest.title,
        traffic: null,
        news: [...links.values()],
      },
      outlets: links.size,
      newest: newest.publishedAt,
    });
  }
  return clusters
    .sort((a, b) => b.outlets - a.outlets || b.newest - a.newest)
    .map((entry) => entry.cluster);
}

export async function feedClusters(
  db: D1Database,
  settings: WorkerSettings,
  now = Date.now(),
): Promise<FeedCluster[]> {
  const result = await db
    .prepare(
      `SELECT url, outlet, title, published_at AS publishedAt
       FROM feed_items
       WHERE published_at >= ?
       ORDER BY published_at DESC, url`,
    )
    .bind(now - settings.FEED_WINDOW_HOURS * HOUR_MS)
    .all<FeedRow>();
  return clusterFeedRows(result.results);
}

export async function parseFeedItems(
  body: string,
  settings: WorkerSettings,
  now: number,
): Promise<readonly { url: string; title: string; summary: string; publishedAt: number }[]> {
  const document = DocumentSchema.parse(parseXml(body));
  const [raw, schema] =
    "rss" in document
      ? [document.rss.channel.item, RssItemSchema]
      : "feed" in document
        ? [document.feed.entry, AtomEntrySchema]
        : [document.response.body.NewsItem, PolicyNewsItemSchema];
  const oldest = now - settings.FEED_RETENTION_HOURS * HOUR_MS;
  const items: { url: string; title: string; summary: string; publishedAt: number }[] = [];
  for (const value of raw) {
    const entry = schema.safeParse(value);
    if (!entry.success) continue;
    const publishedAt = parseFeedPublicationTime(entry.data.date);
    if (publishedAt === null || publishedAt < oldest || publishedAt > now + FUTURE_TOLERANCE_MS) {
      continue;
    }
    const stored = StoredItemSchema.safeParse({
      url: entry.data.url,
      title: await plainText(entry.data.title),
      summary: (await plainText(entry.data.summary)).slice(0, MAX_SUMMARY_CHARS),
    });
    if (stored.success) items.push({ ...stored.data, publishedAt });
  }
  return items;
}

function parseFeedPublicationTime(value: string): number | null {
  const text = value.trim();
  if (!text) return null;
  const time = Date.parse(text);
  const zoned = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC?)$/i.test(text)
    ? time
    : Date.parse(`${text.replace(" ", "T")}+09:00`);
  const result = Number.isFinite(zoned) ? zoned : time;
  return Number.isFinite(result) ? result : null;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

async function plainText(html: string): Promise<string> {
  const text: string[] = [];
  await new HTMLRewriter()
    .onDocument({
      text(chunk) {
        text.push(chunk.text);
        if (chunk.lastInTextNode) text.push(" ");
      },
    })
    .transform(new Response(html))
    .text();
  return text
    .join("")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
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
      return Object.hasOwn(ENTITIES, key) ? (ENTITIES[key] ?? match) : match;
    })
    .replace(/\s+/g, " ")
    .trim();
}
