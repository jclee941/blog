import { Database, SQLiteError } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { digest, HttpUrlSchema, TopicCategorySchema } from "../src/core";
import { localFailure } from "./boundary";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";
import { many } from "./rss";

const HOUR_MS = 3600000;
// A feed clock a little ahead of ours is tolerated; anything further is a broken date.
const FUTURE_TOLERANCE_MS = 10 * 60000;
const MAX_SUMMARY_CHARS = 500;
// Same threshold as the story dedup in trends.ts: two shared headline words name one event.
const MIN_SHARED_TITLE_TOKENS = 2;
// Shared words must also cover this share of the shorter headline's words.
const MIN_SHARED_TITLE_RATIO = 0.3;
// Words in more than this share of the window's headlines ("종합", "단독", "후보자") name no story.
const MAX_TOKEN_SHARE = 0.01;
const MIN_COMMON_TOKEN_COUNT = 5;
const MIN_OUTLETS = 2;
// A news outlet without one new item for a day has a stuck feed (seen 2026-11-29: one outlet's RSS
// stopped at 10:18 and was still reported as fetched the next morning).
const STALE_AFTER_HOURS = 24;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

/** Feeds are fetched over https; plain http is accepted only for a loopback test server. */
const FeedUrlSchema = HttpUrlSchema.refine((value) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname));
}, "Feed URLs must use https");
export const FeedListSchema = z
  .strictObject({
    feeds: z
      .array(
        z
          .strictObject({
            url: FeedUrlSchema,
            outlet: z.string().min(1).max(80),
            category: TopicCategorySchema,
            // A ministry's own press releases: the primary source of the stories outlets retell.
            official: z.boolean().optional(),
            // A data.go.kr service instead of a feed document: the request carries the service key
            // and the service's own parameters (feedAddress).
            service: z.literal("policy-news").optional(),
          })
          .readonly(),
      )
      .min(1)
      .readonly(),
  })
  .readonly();

async function outletsByOfficial(env: Settings, official: boolean): Promise<ReadonlySet<string>> {
  const list = FeedListSchema.parse(await Bun.file(env.FEED_CONFIG_PATH).json());
  return new Set(
    list.feeds.filter((feed) => Boolean(feed.official) === official).map((feed) => feed.outlet),
  );
}

/** Outlets of the feed list that publish their own press releases (`official`). */
export function officialOutlets(env: Settings): Promise<ReadonlySet<string>> {
  return outletsByOfficial(env, true);
}

/** Outlets of the feed list that publish regular news rather than official press releases. */
export function newsOutlets(env: Settings): Promise<ReadonlySet<string>> {
  return outletsByOfficial(env, false);
}

// Bun.XML gives an element with attributes as { "#text", "@attr" } and plain text as a string.
const TextSchema = z.union([
  z.string(),
  z.object({ "#text": z.string() }).transform((value) => value["#text"]),
]);
const RssItemSchema = z
  .object({
    title: TextSchema,
    link: TextSchema,
    pubDate: TextSchema.optional(),
    // Three of the configured outlets date their items with Dublin Core only.
    "dc:date": TextSchema.optional(),
    description: TextSchema.optional(),
  })
  .transform((item) => ({
    title: item.title,
    url: item.link.trim(),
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
// 정책브리핑 policy news (data.go.kr 15095335): the date is "MM/DD/YYYY HH:mm:ss" in Korea time and
// the link carries a tracking parameter.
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
      // 0 is the only success; an error (98: more than three days asked) comes with an empty body.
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
  readonly news: readonly { url: string; title: string; outlet: string }[];
};
type FeedRow = {
  readonly url: string;
  readonly outlet: string;
  readonly title: string;
  readonly publishedAt: number;
};

/**
 * Words that can identify a story. Counts, dates and ordinals ("3분기", "20일", "2027학년도") start
 * with a digit and recur across unrelated news, and one-letter fragments are mostly particles.
 */
export const storyTokens = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter((token) => /^(?!\p{Nd}).{2,}$/su.test(token));

/** The address to ask: the feed itself, or its data.go.kr service with the key and a day range. */
function feedAddress(
  feed: z.infer<typeof FeedListSchema>["feeds"][number],
  env: Settings,
  now: number,
): string {
  if (feed.service === undefined) return feed.url;
  if (!env.DATA_GO_KR_SERVICE_KEY) throw new WorkerError("service-key-missing");
  // Korean calendar days as YYYYMMDD. The service answers at most three days at once; yesterday
  // covers the hours around midnight.
  const day = (instant: number) =>
    new Date(instant + 9 * HOUR_MS).toISOString().slice(0, 10).replaceAll("-", "");
  const url = new URL(feed.url);
  url.searchParams.set("serviceKey", env.DATA_GO_KR_SERVICE_KEY);
  url.searchParams.set("startDate", day(now - 24 * HOUR_MS));
  url.searchParams.set("endDate", day(now));
  return url.href;
}

type ConfiguredFeed = z.infer<typeof FeedListSchema>["feeds"][number];
type FeedHealth = {
  last_success_at: number | null;
  newest_at: number | null;
  code: string | null;
  streak: number;
};
const SUSTAINED_POLLS = 3;

function feedKey(feed: ConfiguredFeed): string {
  const url = new URL(feed.url);
  url.hash = "";
  for (const name of [...url.searchParams.keys()]) {
    if (
      /^(?:service[_-]?key|api[_-]?key|key|(?:access[_-]?)?token|password|signature|credential|auth(?:orization)?)$/i.test(
        name,
      )
    )
      url.searchParams.delete(name);
  }
  url.searchParams.sort();
  return digest(JSON.stringify([feed.outlet, feed.category, url.href]));
}

/** Current disruptions only, for the existing evening digest. Reading an older volume is harmless. */
export function sustainedFeedIssues(env: Settings) {
  return readFeeds(env, "feed_health", [], (db) =>
    db
      .query<
        { id: string; outlet: string; category: string; code: string; streak: number },
        [number]
      >(
        "SELECT id, outlet, category, code, streak FROM feed_health WHERE code IS NOT NULL AND streak >= ? ORDER BY streak DESC, outlet, category, id",
      )
      .all(SUSTAINED_POLLS),
  );
}

export async function collectFeeds(env: Settings, signal: AbortSignal) {
  const list = FeedListSchema.parse(await Bun.file(env.FEED_CONFIG_PATH).json());
  using db = openFeeds(env);
  const insert = db.query(
    "INSERT OR IGNORE INTO feed_items (url, outlet, category, title, summary, published_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const correct = db.query(
    "UPDATE feed_items SET title = ?1, summary = ?2 WHERE url = ?3 AND outlet = ?4 AND (title <> ?1 OR summary <> ?2)",
  );
  const previous = db.query<FeedHealth, [string]>(
    "SELECT last_success_at, newest_at, code, streak FROM feed_health WHERE id = ?",
  );
  const saveHealth =
    db.query(`INSERT INTO feed_health (id, outlet, category, checked_at, last_success_at, newest_at, code, streak)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, last_success_at=excluded.last_success_at,
        newest_at=excluded.newest_at, code=excluded.code, streak=excluded.streak
      WHERE excluded.checked_at >= feed_health.checked_at`);
  const feeds = list.feeds.map((feed) => ({ feed, id: feedKey(feed) }));
  db.query("DELETE FROM feed_health WHERE id NOT IN (SELECT value FROM json_each(?))").run(
    JSON.stringify(feeds.map(({ id }) => id)),
  );
  const failed: { outlet: string; code: string }[] = [];
  const stale = new Set<string>();
  let ok = 0;
  let inserted = 0;
  for (const { feed, id } of feeds) {
    const started = Date.now();
    const observe = (failure: string | null, latest: number | null) => {
      const prior = previous.get(id);
      const newest = Math.max(prior?.newest_at ?? 0, latest ?? 0) || null;
      const isStale =
        !failure && !feed.official && (newest ?? 0) < started - STALE_AFTER_HOURS * HOUR_MS;
      const code = failure ?? (isStale ? "stale" : null);
      const lastSuccess = failure ? (prior?.last_success_at ?? null) : started;
      const ongoing = code && prior?.code && (code === "stale") === (prior.code === "stale");
      saveHealth.run(
        id,
        feed.outlet,
        feed.category,
        started,
        lastSuccess,
        newest,
        code,
        code ? (ongoing ? prior.streak + 1 : 1) : 0,
      );
      return isStale;
    };
    try {
      const body = await request(feedAddress(feed, env, Date.now()), {
        timeout: env.HTTP_TIMEOUT_MS,
        maxBytes: env.NEWS_MAX_BYTES,
        signal,
        redirects: "same-domain",
      });
      const items = await feedItems(body, env, Date.now());
      const fetchedAt = Date.now();
      inserted += db
        .transaction(() => {
          let added = 0;
          let latest: number | null = null;
          for (const item of items) {
            const { changes } = insert.run(
              item.url,
              feed.outlet,
              feed.category,
              item.title,
              item.summary,
              item.publishedAt,
              fetchedAt,
            );
            if (!changes) correct.run(item.title, item.summary, item.url, feed.outlet);
            added += changes;
            latest = Math.max(latest ?? 0, item.publishedAt);
          }
          if (observe(null, latest)) stale.add(feed.outlet);
          return added;
        })
        .immediate();
      ok++;
    } catch (error) {
      const { code } = localFailure(error, signal);
      db.transaction(() => observe(code, null)).immediate();
      failed.push({ outlet: feed.outlet, code });
    }
  }
  if (!ok) throw new WorkerError("feeds-unavailable", true);
  const pruned = db
    .query("DELETE FROM feed_items WHERE published_at < ?")
    .run(Date.now() - env.FEED_RETENTION_HOURS * HOUR_MS).changes;
  return { feeds: list.feeds.length, ok, inserted, pruned, failed, stale: [...stale] };
}

/**
 * Stories several outlets carry within FEED_WINDOW_HOURS. Each cluster grows around its newest
 * headline: a later-checked (older) item joins the first cluster whose lead headline shares
 * MIN_SHARED_TITLE_TOKENS uncommon story tokens covering MIN_SHARED_TITLE_RATIO of the shorter
 * headline, so clusters never chain into each other. Each outlet is linked once (its newest item).
 */
export function feedClusters(env: Settings, now = Date.now()): FeedCluster[] {
  const rows = readFeeds(env, "feed_items", [], (db) =>
    db
      .query<FeedRow, [number]>(
        "SELECT url, outlet, title, published_at AS publishedAt FROM feed_items WHERE published_at >= ? ORDER BY published_at DESC, url",
      )
      .all(now - env.FEED_WINDOW_HOURS * HOUR_MS),
  );
  const titles = rows.map((row) => new Set(storyTokens(row.title)));
  const counts = new Map<string, number>();
  for (const tokens of titles)
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  const common = Math.max(MIN_COMMON_TOKEN_COUNT, rows.length * MAX_TOKEN_SHARE);
  const groups: { rows: FeedRow[]; lead: Set<string> }[] = [];
  for (const [index, row] of rows.entries()) {
    const tokens = new Set(
      [...(titles[index] ?? [])].filter((token) => (counts.get(token) ?? 0) <= common),
    );
    const group = groups.find(({ lead }) => {
      const shared = lead.intersection(tokens).size;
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
    const ordered = group.rows.toSorted(
      (a, b) => b.publishedAt - a.publishedAt || a.url.localeCompare(b.url),
    );
    const links = new Map<string, { url: string; title: string; outlet: string }>();
    for (const row of ordered) {
      const outlet = row.outlet.normalize("NFKC").toLowerCase();
      if (!links.has(outlet))
        links.set(outlet, { url: row.url, title: row.title, outlet: row.outlet });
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
    .toSorted((a, b) => b.outlets - a.outlets || b.newest - a.newest)
    .map((entry) => entry.cluster);
}

/**
 * `read` on feeds.sqlite opened read-only, or `empty` while the file or `table` does not exist yet.
 * Only collectFeeds creates and writes it: a reader creating missing schema would wait on the feeds
 * job's open write. The file is an optional source to every reader, so its SQLite failures are
 * named here: still locked after the busy timeout is `feeds-database-busy` (the next run reads it),
 * anything else (not a database, damaged, unreadable) `feeds-database-unavailable` until replaced.
 */
function readFeeds<T>(env: Settings, table: string, empty: T, read: (db: Database) => T): T {
  const path = join(env.BLOG_DATA_DIR, "feeds.sqlite");
  if (!existsSync(path)) return empty;
  try {
    using db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)
      ? read(db)
      : empty;
  } catch (error) {
    if (!(error instanceof SQLiteError)) throw error;
    const busy = /^SQLITE_(?:BUSY|LOCKED)/.test(error.code ?? "");
    throw new WorkerError(
      busy ? "feeds-database-busy" : "feeds-database-unavailable",
      busy,
      error.code,
    );
  }
}

function openFeeds(env: Settings): Database {
  mkdirSync(env.BLOG_DATA_DIR, { recursive: true });
  const db = new Database(join(env.BLOG_DATA_DIR, "feeds.sqlite"), { create: true, strict: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE IF NOT EXISTS feed_items (
    url TEXT PRIMARY KEY,
    outlet TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    published_at INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL
  ) STRICT`);
  db.run("CREATE INDEX IF NOT EXISTS feed_items_published_at ON feed_items (published_at)");
  db.run(`CREATE TABLE IF NOT EXISTS feed_health (
    id TEXT PRIMARY KEY, outlet TEXT NOT NULL, category TEXT NOT NULL,
    checked_at INTEGER NOT NULL, last_success_at INTEGER, newest_at INTEGER, code TEXT, streak INTEGER NOT NULL
  ) STRICT`);
  return db;
}

/**
 * Items of an RSS 2.0, Atom or policy-news body; undated, stale, future and malformed items are
 * left out.
 */
async function feedItems(body: string, env: Settings, now: number) {
  const document = DocumentSchema.parse(Bun.XML.parse(body));
  const [raw, schema] =
    "rss" in document
      ? [document.rss.channel.item, RssItemSchema]
      : "feed" in document
        ? [document.feed.entry, AtomEntrySchema]
        : [document.response.body.NewsItem, PolicyNewsItemSchema];
  const oldest = now - env.FEED_RETENTION_HOURS * HOUR_MS;
  const items: { url: string; title: string; summary: string; publishedAt: number }[] = [];
  for (const value of raw) {
    const entry = schema.safeParse(value);
    if (!entry.success) continue;
    const publishedAt = publicationTime(entry.data.date);
    if (publishedAt === null || publishedAt < oldest || publishedAt > now + FUTURE_TOLERANCE_MS)
      continue;
    const stored = StoredItemSchema.safeParse({
      url: entry.data.url,
      title: await plainText(entry.data.title),
      summary: (await plainText(entry.data.summary)).slice(0, MAX_SUMMARY_CHARS),
    });
    if (stored.success) items.push({ ...stored.data, publishedAt });
  }
  return items;
}

/** Epoch ms of a feed date; a time without a zone is Korea time, like news pages (collect.ts). */
function publicationTime(value: string): number | null {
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
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return ENTITIES[name.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, " ")
    .trim();
}
