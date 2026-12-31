import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import type { Env } from "../types";
import { kstDay, reportOutcome, sendSlack, slackChannel } from "./alerts";
import { classifyFailureCode } from "./daily-workflow";
import {
  deleteGscSitemap,
  getGscSitemapsStatus,
  getGscSitemapSubmitState,
  RETIRED_GSC_SITEMAP_RE,
} from "./discovery";
import { parseSettings } from "./env";
import { getGoogleAccessToken, hasGoogleCredentials } from "./google-auth";
import { WorkerError } from "./http";
import { saveRunToD1 } from "./runlog";
import { UNINDEXED_CATEGORIES } from "./schema";

const INSPECTION_BUDGET = 10;
const BLOG_TOOL_CLICK_START = "2026-12-01";
const COHORT_OPTION_KEY = "blog_visibility_cohort_v1";
const FIRST_28_OPTION_KEY = "blog_visibility_first_28_days";
const VISITORS_SENT_DAY_KEY = "blog_visitors_report_sent_day";

const Ga4ResponseSchema = z.object({
  rows: z
    .array(
      z.object({
        dimensionValues: z.array(z.object({ value: z.string().optional() })).optional(),
        metricValues: z.array(z.object({ value: z.string().optional() })).optional(),
      }),
    )
    .optional(),
  rowCount: z.number().optional(),
});

const GscSearchResponseSchema = z.object({
  rows: z
    .array(
      z.object({
        keys: z.array(z.string()).optional(),
        clicks: z.number().optional(),
        impressions: z.number().optional(),
        ctr: z.number().optional(),
        position: z.number().optional(),
      }),
    )
    .optional(),
  metadata: z.object({ firstIncompleteDate: z.string().optional() }).optional(),
});

const UrlInspectionResponseSchema = z.object({
  inspectionResult: z
    .object({
      indexStatusResult: z
        .object({
          verdict: z.string().optional(),
          coverageState: z.string().optional(),
          lastCrawlTime: z.string().optional(),
          robotsTxtState: z.string().optional(),
          indexingState: z.string().optional(),
          pageFetchState: z.string().optional(),
          googleCanonical: z.string().optional(),
          userCanonical: z.string().optional(),
          crawledAs: z.string().optional(),
          referringUrls: z.array(z.string()).optional(),
          sitemap: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

const DISCOVERY_TOOLS: Readonly<Record<string, string>> = {
  "housing-subscription-schedule": "청약 일정",
  "housing-subscription-score": "청약 가점",
  "loan-calculator": "대출 계산기",
};

const PRIORITY_SLUGS: Readonly<Record<string, string>> = {
  "": "홈",
  "housing-subscription-schedule": "청약 일정",
  "housing-subscription-score": "청약 가점",
  "loan-calculator": "대출 계산기",
};

export interface VisitorsWorkflowParams {
  readonly dryRun?: boolean;
}

interface Ga4Totals {
  readonly users: number;
  readonly sessions: number;
  readonly views: number;
}

interface Ga4Stats {
  readonly totals: Ga4Totals;
  readonly channels: readonly { readonly channel: string; readonly sessions: number }[];
  readonly pages: readonly { readonly title: string; readonly views: number }[];
}

interface SessionSplit {
  readonly status: "ok" | "truncated" | "error";
  readonly total?: number;
  readonly human?: number;
  readonly bot?: number;
  readonly other?: number;
  readonly rowCount?: number;
}

interface SearchStats {
  readonly totals: {
    readonly clicks: number;
    readonly impressions: number;
    readonly ctr: number;
    readonly position: number | null;
  };
  readonly queryLimit: boolean;
  readonly queries: readonly {
    readonly query: string;
    readonly impressions: number;
    readonly clicks: number;
  }[];
}

export interface InspectionVerdict {
  readonly verdict: string;
  readonly coverage: string;
  readonly lastCrawlTime: string | null;
  readonly robotsTxtState?: string | undefined;
  readonly indexingState?: string | undefined;
  readonly pageFetchState?: string | undefined;
  readonly googleCanonical?: string | undefined;
  readonly userCanonical?: string | undefined;
  readonly crawledAs?: string | undefined;
  readonly referringUrls?: string[] | undefined;
  readonly sitemap?: string[] | undefined;
}

const CohortCheckSchema = z.object({
  date: z.string(),
  verdict: z.string().optional(),
  coverage: z.string(),
  lastCrawlTime: z.string().nullable().optional(),
  robotsTxtState: z.string().optional(),
  indexingState: z.string().optional(),
  pageFetchState: z.string().optional(),
  googleCanonical: z.string().optional(),
  userCanonical: z.string().optional(),
  crawledAs: z.string().optional(),
  referringUrls: z.array(z.string()).optional(),
  sitemap: z.array(z.string()).optional(),
});

const phpEmptyArrayToRecord = <T extends z.ZodType>(valueSchema: T) =>
  z.preprocess(
    (value) => (Array.isArray(value) && value.length === 0 ? {} : value),
    z.record(z.string(), valueSchema),
  );

const CohortEntrySchema = z.object({
  day: z.string(),
  post: z.number().optional(),
  label: z.string(),
  attempt: z.string().optional(),
  attemptDay: z.number().optional(),
  checks: phpEmptyArrayToRecord(CohortCheckSchema),
});

const CohortStateSchema = z.object({
  start: z.string(),
  next: z.string(),
  urls: phpEmptyArrayToRecord(CohortEntrySchema),
});
export type CohortState = z.infer<typeof CohortStateSchema>;

/** Safely parse persisted cohort JSON, coercing PHP `json_encode([])` empty arrays into `{}`. */
export function parseCohortState(rawJson: string | null | undefined): CohortState | null {
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const validated = CohortStateSchema.safeParse(parsed);
  return validated.success ? validated.data : null;
}

const DAY_MS = 86_400_000;

function addCalendarDays(day: string, offset: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

function diffDays(fromDay: string, toDay: string): number {
  return Math.floor(
    (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS,
  );
}

function formatKstHm(now: Date): string {
  const kst = new Date(now.getTime() + 9 * 3_600_000);
  return kst.toISOString().slice(11, 16);
}

function pacificToday(now: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles" }).format(now);
}

function isIpoText(text: string): boolean {
  return /공모주|공모\s*청약|상장\s*청약|\bIPO\b|증거금/iu.test(text);
}

async function runGa4Report(
  propertyId: string,
  accessToken: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  readonly rows: readonly {
    readonly dimensionValues?: readonly { readonly value?: string | undefined }[] | undefined;
    readonly metricValues?: readonly { readonly value?: string | undefined }[] | undefined;
  }[];
  readonly rowCount: number;
} | null> {
  if (!propertyId) return null;
  const endpoint = `https://analyticsdata.googleapis.com/v1beta/${propertyId}:runReport`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.warn(
      JSON.stringify({
        status: "warning",
        code: "ga4-report-failed",
        cause: `http-${response.status}`,
      }),
    );
    return null;
  }
  const parsed = Ga4ResponseSchema.safeParse(await response.json());
  if (!parsed.success) return null;
  const rows = parsed.data.rows ?? [];
  return { rows, rowCount: parsed.data.rowCount ?? rows.length };
}

async function fetchGa4Stats(
  propertyId: string,
  accessToken: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<Ga4Stats | null> {
  const dateRanges = [{ startDate: from, endDate: to }];
  const metrics = [{ name: "totalUsers" }, { name: "sessions" }, { name: "screenPageViews" }];
  const [totalRes, channelsRes, pagesRes] = await Promise.all([
    runGa4Report(propertyId, accessToken, { dateRanges, metrics }, signal),
    runGa4Report(
      propertyId,
      accessToken,
      {
        dateRanges,
        metrics: [{ name: "sessions" }],
        dimensions: [{ name: "sessionDefaultChannelGroup" }],
      },
      signal,
    ),
    runGa4Report(
      propertyId,
      accessToken,
      {
        dateRanges,
        metrics: [{ name: "screenPageViews" }],
        dimensions: [{ name: "pageTitle" }],
        orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
        limit: 5,
      },
      signal,
    ),
  ]);
  if (!totalRes || !channelsRes || !pagesRes) return null;
  const tRow = totalRes.rows[0]?.metricValues ?? [];
  const totals: Ga4Totals = {
    users: Number(tRow[0]?.value ?? 0) || 0,
    sessions: Number(tRow[1]?.value ?? 0) || 0,
    views: Number(tRow[2]?.value ?? 0) || 0,
  };
  const channels = channelsRes.rows.map((r) => ({
    channel: r.dimensionValues?.[0]?.value ?? "",
    sessions: Number(r.metricValues?.[0]?.value ?? 0) || 0,
  }));
  const pages = pagesRes.rows.map((r) => ({
    title: r.dimensionValues?.[0]?.value ?? "",
    views: Number(r.metricValues?.[0]?.value ?? 0) || 0,
  }));
  return { totals, channels, pages };
}

async function fetchSessionSplit(
  propertyId: string,
  accessToken: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<SessionSplit> {
  const limit = 500;
  const res = await runGa4Report(
    propertyId,
    accessToken,
    {
      dateRanges: [{ startDate: from, endDate: to }],
      metrics: [{ name: "sessions" }],
      dimensions: [
        { name: "sessionDefaultChannelGroup" },
        { name: "sessionSourceMedium" },
        { name: "country" },
        { name: "city" },
        { name: "browser" },
        { name: "operatingSystem" },
      ],
      limit,
    },
    signal,
  );
  if (!res) return { status: "error" };
  if (res.rowCount > limit) return { status: "truncated", rowCount: res.rowCount };

  let total = 0;
  let bot = 0;
  let human = 0;
  for (const row of res.rows) {
    const dims = (row.dimensionValues ?? []).map((d) => d.value ?? "");
    if (dims.length < 6) continue;
    const [ch, sm, country, city, br, os] = dims;
    const sessions = Number(row.metricValues?.[0]?.value ?? 0) || 0;
    total += sessions;
    if (
      (city === "Incheon" &&
        os === "iOS" &&
        br === "Chrome" &&
        (ch === "Direct" || ch === "Unassigned")) ||
      (country !== "South Korea" && ch === "Direct")
    ) {
      bot += sessions;
    } else if (country === "South Korea" && !(sm ?? "").toLowerCase().includes("github")) {
      human += sessions;
    }
  }
  return { status: "ok", total, human, bot, other: Math.max(0, total - human - bot) };
}

async function fetchToolClicks(
  propertyId: string,
  accessToken: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<Record<string, number> | null> {
  const res = await runGa4Report(
    propertyId,
    accessToken,
    {
      dateRanges: [{ startDate: from, endDate: to }],
      metrics: [{ name: "eventCount" }],
      dimensions: [{ name: "eventName" }],
      limit: 10000,
    },
    signal,
  );
  if (!res || res.rows.length >= 10000) return null;
  const events: Record<string, number> = {
    article_tool_schedule_click: 0,
    article_tool_score_click: 0,
    article_tool_loan_click: 0,
  };
  for (const row of res.rows) {
    const name = row.dimensionValues?.[0]?.value ?? "";
    if (name in events) {
      events[name] = Number(row.metricValues?.[0]?.value ?? 0) || 0;
    }
  }
  return events;
}

async function querySearchAnalytics(
  property: string,
  accessToken: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  readonly rows: readonly {
    readonly keys?: readonly string[] | undefined;
    readonly clicks?: number | undefined;
    readonly impressions?: number | undefined;
    readonly ctr?: number | undefined;
    readonly position?: number | undefined;
  }[];
  readonly metadata?: { readonly firstIncompleteDate?: string | undefined } | undefined;
} | null> {
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.warn(
      JSON.stringify({
        status: "warning",
        code: "gsc-query-failed",
        cause: `http-${response.status}`,
      }),
    );
    return null;
  }
  const parsed = GscSearchResponseSchema.safeParse(await response.json());
  if (!parsed.success) return null;
  return {
    rows: parsed.data.rows ?? [],
    ...(parsed.data.metadata ? { metadata: parsed.data.metadata } : {}),
  };
}

async function fetchSearchFinalDay(
  property: string,
  accessToken: string,
  now: Date,
  signal: AbortSignal,
): Promise<string | null> {
  const today = pacificToday(now);
  const start = addCalendarDays(today, -30);
  const all = await querySearchAnalytics(
    property,
    accessToken,
    { startDate: start, endDate: today, dimensions: ["date"], dataState: "all", rowLimit: 31 },
    signal,
  );
  if (!all) return null;
  const firstIncomplete = all.metadata?.firstIncompleteDate;
  if (
    firstIncomplete &&
    /^\d{4}-\d{2}-\d{2}$/.test(firstIncomplete) &&
    firstIncomplete > start &&
    firstIncomplete <= today
  ) {
    return addCalendarDays(firstIncomplete, -1);
  }
  const finalRes = await querySearchAnalytics(
    property,
    accessToken,
    {
      startDate: start,
      endDate: addCalendarDays(today, -1),
      dimensions: ["date"],
      dataState: "final",
      rowLimit: 31,
    },
    signal,
  );
  if (!finalRes) return null;
  let latest: string | null = null;
  for (const row of finalRes.rows) {
    const day = row.keys?.[0];
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day < today && (!latest || day > latest)) {
      latest = day;
    }
  }
  return latest;
}

async function fetchSearchStats(
  property: string,
  accessToken: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<SearchStats | null> {
  const queryLimit = 1000;
  const [daily, queries] = await Promise.all([
    querySearchAnalytics(
      property,
      accessToken,
      { startDate: from, endDate: to, dimensions: ["date"], rowLimit: 100 },
      signal,
    ),
    querySearchAnalytics(
      property,
      accessToken,
      { startDate: from, endDate: to, dimensions: ["query"], rowLimit: queryLimit },
      signal,
    ),
  ]);
  if (!daily || !queries) return null;
  let clicks = 0;
  let impressions = 0;
  let weightedPos = 0;
  for (const r of daily.rows) {
    const c = r.clicks ?? 0;
    const imp = r.impressions ?? 0;
    const pos = r.position ?? 0;
    clicks += c;
    impressions += imp;
    weightedPos += pos * imp;
  }
  const sortedQueries = [...queries.rows]
    .sort(
      (a, b) =>
        (b.impressions ?? 0) - (a.impressions ?? 0) ||
        (b.clicks ?? 0) - (a.clicks ?? 0) ||
        (a.keys?.[0] ?? "").localeCompare(b.keys?.[0] ?? ""),
    )
    .slice(0, 10)
    .map((r) => ({
      query: r.keys?.[0] ?? "",
      impressions: r.impressions ?? 0,
      clicks: r.clicks ?? 0,
    }));
  return {
    totals: {
      clicks,
      impressions,
      ctr: impressions > 0 ? Math.round((clicks / impressions) * 10000) / 10000 : 0,
      position: impressions > 0 ? Math.round((weightedPos / impressions) * 10) / 10 : null,
    },
    queryLimit: queries.rows.length >= queryLimit,
    queries: sortedQueries,
  };
}

export async function inspectUrls(
  property: string,
  accessToken: string,
  urls: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, InspectionVerdict>> {
  const results: Record<string, InspectionVerdict> = {};
  for (const url of urls) {
    try {
      const response = await fetch(
        "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ inspectionUrl: url, siteUrl: property, languageCode: "ko" }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        console.warn(
          JSON.stringify({
            status: "warning",
            code: "gsc-inspect-failed",
            url,
            cause: `http-${response.status}`,
          }),
        );
        continue;
      }
      const parsed = UrlInspectionResponseSchema.safeParse(await response.json());
      const status = parsed.success ? parsed.data.inspectionResult?.indexStatusResult : undefined;
      if (status?.verdict) {
        results[url] = {
          verdict: status.verdict,
          coverage: status.coverageState ?? status.verdict,
          lastCrawlTime: status.lastCrawlTime ?? null,
          ...(status.robotsTxtState ? { robotsTxtState: status.robotsTxtState } : {}),
          ...(status.indexingState ? { indexingState: status.indexingState } : {}),
          ...(status.pageFetchState ? { pageFetchState: status.pageFetchState } : {}),
          ...(status.googleCanonical ? { googleCanonical: status.googleCanonical } : {}),
          ...(status.userCanonical ? { userCanonical: status.userCanonical } : {}),
          ...(status.crawledAs ? { crawledAs: status.crawledAs } : {}),
          ...(status.referringUrls && status.referringUrls.length > 0
            ? { referringUrls: status.referringUrls }
            : {}),
          ...(status.sitemap && status.sitemap.length > 0 ? { sitemap: status.sitemap } : {}),
        };
      }
    } catch (error) {
      if (signal.aborted) throw new Error("aborted", { cause: error });
      console.warn(
        JSON.stringify({
          status: "warning",
          code: "gsc-inspect-failed",
          url,
          cause: error instanceof Error ? error.name : "inspect-error",
        }),
      );
    }
  }
  return results;
}

async function updateCohortAndInspect(
  env: Env,
  property: string,
  accessToken: string,
  today: string,
  signal: AbortSignal,
) {
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const priority: Record<string, string> = {};
  for (const [slug, label] of Object.entries(PRIORITY_SLUGS)) {
    priority[slug ? `${siteUrl}/${slug}/` : `${siteUrl}/`] = label;
  }

  const row = await env.DB.prepare("SELECT value_json FROM kv_options WHERE key = ?")
    .bind(COHORT_OPTION_KEY)
    .first<{ value_json: string }>();

  let state: CohortState;
  const parsedExisting = parseCohortState(row?.value_json);
  if (parsedExisting) {
    state = parsedExisting;
  } else {
    const initialUrls: CohortState["urls"] = {};
    const seeds: Readonly<Record<string, string>> = {
      "gochang-desian-regional-apartments": "고창 기사",
      "jamsil-raemian-ipark-resupply": "잠실 기사",
      ...DISCOVERY_TOOLS,
    };
    for (const [slug, label] of Object.entries(seeds)) {
      initialUrls[`${siteUrl}/${slug}/`] = { day: today, label, checks: {} };
    }
    state = { start: today, next: today, urls: initialUrls };
  }

  // Enroll first indexable post of each finished Korean day (up to 7 days catch-up)
  const excludedCategories = [...UNINDEXED_CATEGORIES];
  const catPlaceholders = excludedCategories.map(() => "?").join(", ");
  for (let i = 0; i < 7 && state.next < today; i++) {
    const day = state.next;
    const fromUtc = new Date(Date.parse(`${day}T00:00:00+09:00`)).toISOString();
    const toUtc = new Date(Date.parse(`${day}T23:59:59+09:00`)).toISOString();
    const post = await env.DB.prepare(
      `SELECT id, slug FROM posts
       WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0
         AND (category_slug IS NULL OR category_slug NOT IN (${catPlaceholders}))
         AND published_at >= ? AND published_at <= ?
       ORDER BY published_at ASC, id ASC LIMIT 1`,
    )
      .bind(...excludedCategories, fromUtc, toUtc)
      .first<{ id: number; slug: string }>();
    if (post) {
      const url = `${siteUrl}/${post.slug}/`;
      if (!state.urls[url]) {
        state.urls[url] = { day, post: post.id, label: `#${post.id}`, checks: {} };
      }
    }
    state.next = addCalendarDays(day, 1);
  }

  const due = new Map<string, number>();
  for (const [url, entry] of Object.entries(state.urls)) {
    const age = diffDays(entry.day, today);
    if (entry.post !== undefined && entry.checks["14"] && age > 60) {
      delete state.urls[url];
      continue;
    }
    if (age >= 14 && !entry.checks["7"]) {
      entry.checks["7"] = { date: today, coverage: "미관측" };
    }
    for (const targetDay of [7, 14]) {
      if (age >= targetDay && !entry.checks[String(targetDay)]) {
        due.set(url, targetDay);
        break;
      }
    }
  }

  const orderedDue = [...due.entries()].sort(([a, dayA], [b, dayB]) => {
    const lastA = state.urls[a]?.attemptDay === dayA ? (state.urls[a]?.attempt ?? "") : "";
    const lastB = state.urls[b]?.attemptDay === dayB ? (state.urls[b]?.attempt ?? "") : "";
    return lastA.localeCompare(lastB);
  });

  const combinedUrls = [
    ...new Set([...Object.keys(priority), ...orderedDue.map(([u]) => u)]),
  ].slice(0, INSPECTION_BUDGET);
  const results = await inspectUrls(property, accessToken, combinedUrls, signal);

  const entryPoints = Object.entries(priority).map(([url, label]) => ({
    url,
    label,
    result: results[url] ?? null,
  }));

  for (const [url, day] of orderedDue) {
    if (!combinedUrls.includes(url)) continue;
    const entry = state.urls[url];
    if (!entry) continue;
    entry.attempt = today;
    entry.attemptDay = day;
    const res = results[url];
    if (res) {
      entry.checks[String(day)] = { date: today, ...res };
    }
  }

  await env.DB.prepare(
    `INSERT INTO kv_options (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  )
    .bind(COHORT_OPTION_KEY, JSON.stringify(state), Math.floor(Date.now() / 1000))
    .run();

  const observations = Object.entries(state.urls)
    .filter(([, entry]) => entry.attempt === today)
    .map(([url, entry]) => ({ url, entry }));

  // Remaining inspection budget: sample newest posts older than 2 days
  const remainingBudget = Math.max(0, INSPECTION_BUDGET - combinedUrls.length);
  const skipUrls = new Set([...combinedUrls, ...observations.map((o) => o.url)]);
  let sampleChecked = 0;
  let sampleIndexed = 0;
  const sampleStates: Record<string, number> = {};

  if (remainingBudget > 0) {
    const twoDaysAgoIso = new Date(Date.now() - 2 * DAY_MS).toISOString();
    const recentPosts = await env.DB.prepare(
      `SELECT slug FROM posts
       WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0
         AND (category_slug IS NULL OR category_slug NOT IN (${catPlaceholders}))
         AND published_at <= ?
       ORDER BY published_at DESC LIMIT ?`,
    )
      .bind(...excludedCategories, twoDaysAgoIso, remainingBudget + skipUrls.size)
      .all<{ slug: string }>();

    const sampleUrls = recentPosts.results
      .map((p) => `${siteUrl}/${p.slug}/`)
      .filter((u) => !skipUrls.has(u))
      .slice(0, remainingBudget);

    const sampleResults = await inspectUrls(property, accessToken, sampleUrls, signal);
    for (const verdict of Object.values(sampleResults)) {
      sampleChecked++;
      if (verdict.verdict === "PASS") sampleIndexed++;
      else sampleStates[verdict.coverage] = (sampleStates[verdict.coverage] ?? 0) + 1;
    }
  }

  return {
    start: state.start,
    entryPoints,
    observations,
    pending: [...due.keys()].filter((u) => !(u in results)).length,
    sample: { checked: sampleChecked, indexed: sampleIndexed, states: sampleStates },
  };
}

async function fetchVisibilityWindow(
  propertyId: string,
  gscProperty: string,
  accessToken: string,
  from: string,
  to: string,
  signal: AbortSignal,
) {
  const [pagesRes, queriesRes] = await Promise.all([
    querySearchAnalytics(
      gscProperty,
      accessToken,
      { startDate: from, endDate: to, dimensions: ["page"], rowLimit: 1000 },
      signal,
    ),
    querySearchAnalytics(
      gscProperty,
      accessToken,
      { startDate: from, endDate: to, dimensions: ["query", "page"], rowLimit: 1000 },
      signal,
    ),
  ]);
  const eventsFrom =
    to >= BLOG_TOOL_CLICK_START
      ? from > BLOG_TOOL_CLICK_START
        ? from
        : BLOG_TOOL_CLICK_START
      : null;
  const eventsDays = eventsFrom === null ? 0 : 1 + diffDays(eventsFrom, to);
  const events =
    eventsFrom === null
      ? null
      : await fetchToolClicks(propertyId, accessToken, eventsFrom, to, signal);

  let housingQueries: number | null = null;
  let housingPages: number | null = null;
  let subscriptionPages: number | null = null;
  let housingImpressions: number | null = null;
  const examples: [string, number][] = [];

  if (queriesRes) {
    const housingMap = new Map<string, number>();
    const hPages = new Set<string>();
    const sPages = new Set<string>();
    for (const row of queriesRes.rows) {
      const q = row.keys?.[0] ?? "";
      const p = row.keys?.[1] ?? "";
      const imp = row.impressions ?? 0;
      if (imp > 0 && /청약|분양|주택|아파트|전세|디딤돌|주담대/u.test(q) && !isIpoText(q)) {
        housingMap.set(q, (housingMap.get(q) ?? 0) + imp);
        hPages.add(p);
        if (/청약|분양/u.test(q)) sPages.add(p);
      }
    }
    const sorted = [...housingMap.entries()].sort(([, a], [, b]) => b - a);
    housingQueries = sorted.length;
    housingPages = hPages.size;
    subscriptionPages = sPages.size;
    housingImpressions = sorted.reduce((sum, [, n]) => sum + n, 0);
    examples.push(...sorted.slice(0, 3));
  }

  return {
    from,
    to,
    pages: pagesRes ? pagesRes.rows.filter((r) => (r.impressions ?? 0) > 0).length : null,
    pageLimit: Boolean(pagesRes && pagesRes.rows.length === 1000),
    housingQueries,
    housingPages,
    subscriptionPages,
    queryLimit: Boolean(queriesRes && queriesRes.rows.length === 1000),
    housingImpressions,
    examples,
    eventsFrom,
    eventsDays,
    events,
    received: Boolean(pagesRes && queriesRes && (eventsFrom === null || events !== null)),
  };
}

export type VisitorsReportResult =
  | { readonly status: "credentials-missing" }
  | {
      readonly status: "succeeded" | "partial";
      readonly searchFinalThrough: string | null;
      readonly ga4: Ga4Totals | null;
      readonly sessionSplitStatus: SessionSplit["status"];
      readonly searchClicks: number | null;
      readonly searchImpressions: number | null;
      readonly cohortPending: number;
      readonly sampleChecked: number;
      readonly sampleIndexed: number;
    };

/**
 * Core nightly visitor/search/indexing report runner.
 * Returns `{ status: "credentials-missing" }` cleanly when no Google credentials exist.
 */
export async function runVisitorsReport(
  env: Env,
  signal: AbortSignal,
  dryRun = false,
): Promise<VisitorsReportResult> {
  if (!hasGoogleCredentials(env)) {
    return { status: "credentials-missing" };
  }
  const accessToken = await getGoogleAccessToken(env, signal);
  if (!accessToken) {
    return { status: "credentials-missing" };
  }

  const settings = parseSettings(env);
  const now = new Date();
  const today = kstDay(now);
  const yesterday = addCalendarDays(today, -1);
  const dayBefore = addCalendarDays(today, -2);
  const propertyId = settings.GA4_PROPERTY_ID;
  const gscProperty = settings.GSC_PROPERTY_ID || `${settings.SITE_URL.replace(/\/$/, "")}/`;

  const [stats, before, sofar, split, cohort, settled, sitemaps, submitState] = await Promise.all([
    fetchGa4Stats(propertyId, accessToken, yesterday, yesterday, signal),
    fetchGa4Stats(propertyId, accessToken, dayBefore, dayBefore, signal),
    fetchGa4Stats(propertyId, accessToken, today, today, signal),
    fetchSessionSplit(propertyId, accessToken, yesterday, yesterday, signal),
    updateCohortAndInspect(env, gscProperty, accessToken, today, signal),
    fetchSearchFinalDay(gscProperty, accessToken, now, signal),
    getGscSitemapsStatus(env, accessToken, signal),
    getGscSitemapSubmitState(env.DB),
  ]);

  const gaError = !stats || !before || !sofar;
  const weekFrom = settled ? addCalendarDays(settled, -6) : null;
  const search =
    settled && weekFrom
      ? await fetchSearchStats(gscProperty, accessToken, weekFrom, settled, signal)
      : null;

  let rollingWindow: Awaited<ReturnType<typeof fetchVisibilityWindow>> | null = null;
  let fixedWindow: Awaited<ReturnType<typeof fetchVisibilityWindow>> | null = null;
  if (settled) {
    rollingWindow = await fetchVisibilityWindow(
      propertyId,
      gscProperty,
      accessToken,
      addCalendarDays(settled, -27),
      settled,
      signal,
    );
    const postFrom = addCalendarDays(cohort.start, 1);
    const postTo = addCalendarDays(cohort.start, 28);
    const savedFirst28 = await env.DB.prepare("SELECT value_json FROM kv_options WHERE key = ?")
      .bind(FIRST_28_OPTION_KEY)
      .first<{ value_json: string }>();
    if (postTo <= settled && !savedFirst28) {
      fixedWindow =
        postTo === settled
          ? rollingWindow
          : await fetchVisibilityWindow(
              propertyId,
              gscProperty,
              accessToken,
              postFrom,
              postTo,
              signal,
            );
    }
  }

  const fmt = (n: number) => n.toLocaleString("ko-KR");
  const cleanLabel = (v: string) => v.replace(/\s+/gu, " ").trim().slice(0, 80);
  const lines: string[] = [`${settings.SITE_NAME} · 방문 보고서`, `어제 ${yesterday} (한국시간)`];

  if (gaError) {
    lines.push("GA4 방문자 통계 확인 실패");
  } else {
    const delta = stats.totals.users - before.totals.users;
    const change =
      delta === 0 ? "변동 없음" : `${fmt(Math.abs(delta))}명 ${delta > 0 ? "증가" : "감소"}`;
    lines.push(
      `방문자 ${fmt(stats.totals.users)}명 · 그제 ${fmt(before.totals.users)}명 대비 ${change}`,
    );
    lines.push(`세션 ${fmt(stats.totals.sessions)}회 · 페이지뷰 ${fmt(stats.totals.views)}회`);
    if (split.status === "ok") {
      lines.push(
        `세션 분류 · 실방문 추정 ${fmt(split.human ?? 0)}회 · 봇 추정 ${fmt(split.bot ?? 0)}회 · 기타 ${fmt(split.other ?? 0)}회`,
      );
    } else if (split.status === "truncated") {
      lines.push("세션 분류 · 확인 불가 (표본 한도 초과)");
    } else {
      lines.push("세션 분류 · 확인 실패");
    }
    lines.push(
      `오늘 ${today} ${formatKstHm(now)} KST까지 방문자 ${fmt(sofar.totals.users)}명 (잠정)`,
    );
    lines.push("");
    const chList = stats.channels.map((c) => `${cleanLabel(c.channel)} ${fmt(c.sessions)}`);
    lines.push(`유입 세션 · ${chList.length ? chList.join(", ") : "없음"}`);
    if (stats.pages.length) {
      lines.push("많이 본 글 (조회수)");
      for (const p of stats.pages) lines.push(`• ${fmt(p.views)}회  ${cleanLabel(p.title)}`);
    }
  }

  lines.push("", "구글 검색 · 확정 7일");
  if (!settled || !weekFrom || !search) {
    lines.push(
      settled && weekFrom
        ? `${weekFrom}~${settled} (미국 태평양시간) · 확인 실패`
        : "확정 기준일 확인 불가",
    );
  } else {
    lines.push(`${weekFrom}~${settled} (미국 태평양시간)`);
    lines.push(`노출 ${fmt(search.totals.impressions)}회 · 클릭 ${fmt(search.totals.clicks)}회`);
    if (search.queries.length) {
      const top = search.queries
        .slice(0, 3)
        .map((q) => `${cleanLabel(q.query)} ${fmt(q.impressions)}회`);
      lines.push(
        `공개 검색어 (${search.queryLimit ? "조회한 1,000개 중 노출순" : "노출순"}): ${top.join(", ")}`,
      );
    } else if (search.totals.impressions > 0) {
      lines.push("공개 검색어 없음");
    }
  }

  lines.push("", "구글 색인");
  const formatInspectionAnomaly = (url: string, res: InspectionVerdict | null): string => {
    if (!res) return "";
    const notes: string[] = [];
    if (
      res.robotsTxtState &&
      res.robotsTxtState !== "ALLOWED" &&
      res.robotsTxtState !== "ROBOTS_TXT_STATE_UNSPECIFIED"
    ) {
      notes.push(`robots:${res.robotsTxtState}`);
    }
    if (
      res.pageFetchState &&
      res.pageFetchState !== "SUCCESSFUL" &&
      res.pageFetchState !== "PAGE_FETCH_STATE_UNSPECIFIED"
    ) {
      notes.push(`수집상태:${res.pageFetchState}`);
    }
    if (
      res.indexingState &&
      res.indexingState !== "INDEXING_ALLOWED" &&
      res.indexingState !== "INDEXING_STATE_UNSPECIFIED"
    ) {
      notes.push(`색인상태:${res.indexingState}`);
    }
    if (res.googleCanonical && res.googleCanonical !== url) {
      notes.push(`구글대표URL:${cleanLabel(res.googleCanonical)}`);
    }
    return notes.length > 0 ? ` · ${notes.join(" / ")}` : "";
  };
  for (const ep of cohort.entryPoints) {
    const last = ep.result?.lastCrawlTime
      ? ` · 최근 수집 ${kstDay(ep.result.lastCrawlTime).slice(5)}`
      : "";
    const anomaly = formatInspectionAnomaly(ep.url, ep.result);
    lines.push(
      `• ${ep.label} · ${cleanLabel(ep.result?.coverage ?? "검사 실패")}${last}${anomaly}`,
    );
  }
  if (cohort.sample.checked > 0) {
    lines.push(`최근 글 표본 · 확인 ${cohort.sample.checked}편 중 색인 ${cohort.sample.indexed}편`);
    const missing = Object.entries(cohort.sample.states)
      .sort(([, a], [, b]) => b - a)
      .map(([stateName, c]) => `${cleanLabel(stateName)} ${c}편`);
    if (missing.length) lines.push(`미색인 상태 · ${missing.join(", ")}`);
  } else {
    lines.push("최근 글 표본 · 확인한 글 없음");
  }

  if (cohort.observations.length) {
    lines.push(`고정 URL 색인 (미확인 ${cohort.pending}건)`);
    for (const { entry } of cohort.observations) {
      const vals = Object.entries(entry.checks).map(
        ([d, r]) => `D+${d} ${cleanLabel(r.coverage)} (${r.date.slice(5)})`,
      );
      lines.push(`• ${cleanLabel(entry.label)} · ${vals.length ? vals.join(" · ") : "확인 대기"}`);
    }
  }

  if (!sitemaps) {
    lines.push("사이트맵 · 확인 실패");
  } else {
    if (!dryRun) {
      for (const itemPath of Object.keys(sitemaps)) {
        if (!RETIRED_GSC_SITEMAP_RE.test(itemPath)) continue;
        if (signal.aborted) {
          throw new Error("aborted");
        }
        try {
          await deleteGscSitemap(env, itemPath, signal, accessToken);
        } catch (error) {
          if (signal.aborted) {
            throw new Error("aborted", { cause: error });
          }
          // Non-fatal per-sitemap delete failure; continue inspecting remaining entries.
        }
      }
    }
    const sm = sitemaps["/wp-sitemap.xml"];
    if (!sm) {
      lines.push("사이트맵 · wp-sitemap 미등록");
    } else {
      const subDate = sm.lastSubmitted ? kstDay(sm.lastSubmitted).slice(5) : "없음";
      const dlDate = sm.lastDownloaded ? kstDay(sm.lastDownloaded).slice(5) : "미수집";
      const urlCount = sm.submitted !== null ? ` / URL ${fmt(sm.submitted)}개` : "";
      const warn = sm.warnings > 0 ? ` 경고 ${sm.warnings}` : "";
      lines.push(
        `사이트맵 · wp-sitemap 제출 ${subDate} / 다운로드 ${dlDate}${urlCount} / 오류 ${sm.errors}${warn}`,
      );
    }
  }
  const smErr = submitState["/wp-sitemap.xml"];
  if (smErr && smErr.error && smErr.lastAttempt >= smErr.lastSuccess) {
    lines.push(`사이트맵 자동 제출 오류 · /wp-sitemap.xml (${cleanLabel(smErr.error)})`);
  }

  const windowPairs: [string, NonNullable<typeof rollingWindow>][] = [];
  if (fixedWindow && rollingWindow && fixedWindow === rollingWindow) {
    windowPairs.push(["배포 후 첫 28일", fixedWindow]);
  } else {
    if (rollingWindow) windowPairs.push(["확정 28일", rollingWindow]);
    if (fixedWindow) windowPairs.push(["배포 후 첫 28일", fixedWindow]);
  }

  for (const [label, win] of windowPairs) {
    lines.push("", `${label} · ${win.from}~${win.to} (검색은 미국 태평양시간)`);
    const pagesText =
      win.pages === null ? "확인 실패" : `${fmt(win.pages)}${win.pageLimit ? "개 이상" : "개"}`;
    lines.push(`구글 노출 URL ${pagesText}`);
    const min = win.queryLimit ? " 이상" : "";
    if (win.housingQueries === null) {
      lines.push("공개 주거 검색어 · 확인 실패");
    } else {
      lines.push(
        `공개 주거 검색어 ${win.housingQueries}개${min} · URL별 노출 합 ${fmt(win.housingImpressions ?? 0)}회${min}`,
      );
      lines.push(
        `해당 URL ${win.housingPages ?? 0}개${min} · 이 중 청약·분양 ${win.subscriptionPages ?? 0}개${min}${win.queryLimit ? " (조회 한도 1,000행)" : ""}`,
      );
    }
    if (win.examples.length) {
      lines.push(
        `검색어별 URL 노출 합 · ${win.examples.map(([q, c]) => `${cleanLabel(q)} ${fmt(c)}회${min}`).join(", ")}`,
      );
    }
    if (win.eventsDays === 0) {
      lines.push(`GA4 기사->도구 클릭 · 측정 시작 전 (시작일 ${BLOG_TOOL_CLICK_START} KST)`);
    } else {
      lines.push(
        `GA4 기사->도구 클릭 · ${win.eventsFrom}~${win.to} KST · 관측 ${win.eventsDays}일`,
      );
      lines.push(
        win.events === null
          ? "관측 데이터 확인 불가"
          : `청약 일정 ${win.events["article_tool_schedule_click"] ?? 0}회 · 청약 가점 ${win.events["article_tool_score_click"] ?? 0}회 · 대출 ${win.events["article_tool_loan_click"] ?? 0}회`,
      );
    }
  }

  if (!gaError && !dryRun && fixedWindow?.received) {
    await env.DB.prepare(
      `INSERT INTO kv_options (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
      .bind(FIRST_28_OPTION_KEY, JSON.stringify(fixedWindow), Math.floor(Date.now() / 1000))
      .run();
  }

  const reportText = lines.join("\n").slice(0, 3900);
  const target = slackChannel(settings);
  if (!gaError && !dryRun && target) {
    const sentRow = await env.DB.prepare("SELECT value_json FROM kv_options WHERE key = ?")
      .bind(VISITORS_SENT_DAY_KEY)
      .first<{ value_json: string }>();
    let alreadySentToday = false;
    if (sentRow) {
      try {
        alreadySentToday = JSON.parse(sentRow.value_json) === today;
      } catch {
        alreadySentToday = false;
      }
    }
    if (!alreadySentToday) {
      await sendSlack(target, reportText, settings);
      await env.DB.prepare(
        `INSERT INTO kv_options (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
        .bind(VISITORS_SENT_DAY_KEY, JSON.stringify(today), Math.floor(Date.now() / 1000))
        .run()
        .catch((err) => {
          console.warn(
            JSON.stringify({
              status: "warning",
              code: "visitors-sent-marker-failed",
              cause: err instanceof Error ? err.message : String(err),
            }),
          );
        });
    }
  }

  return {
    status: gaError ? "partial" : "succeeded",
    searchFinalThrough: settled,
    ga4: stats?.totals ?? null,
    sessionSplitStatus: split.status,
    searchClicks: search?.totals.clicks ?? null,
    searchImpressions: search?.totals.impressions ?? null,
    cohortPending: cohort.pending,
    sampleChecked: cohort.sample.checked,
    sampleIndexed: cohort.sample.indexed,
  };
}

export class VisitorsReportWorkflow extends WorkflowEntrypoint<Env, VisitorsWorkflowParams> {
  override async run(
    event: Readonly<WorkflowEvent<VisitorsWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<VisitorsReportResult> {
    const startedAt =
      event.timestamp instanceof Date && Number.isFinite(event.timestamp.getTime())
        ? event.timestamp.getTime()
        : Date.now();
    const dryRun = Boolean(event.payload?.dryRun);
    const settings = parseSettings(this.env);
    try {
      const result = await step.do(
        "run-visitors-report",
        {
          retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
          timeout: "5 minutes",
        },
        async () => {
          try {
            return await runVisitorsReport(this.env, AbortSignal.timeout(270_000), dryRun);
          } catch (error) {
            if (error instanceof WorkerError && !error.transient) {
              throw Object.assign(new NonRetryableError(`WorkerError: ${error.code}`), {
                code: error.code,
              });
            }
            throw error;
          }
        },
      );
      if (!dryRun) {
        await step
          .do("record-visitors-outcome", async () => {
            await saveRunToD1(this.env.DB, {
              at: new Date().toISOString(),
              command: "visitors",
              status: result.status === "credentials-missing" ? "skipped" : "succeeded",
              ...(result.status !== "succeeded" ? { code: result.status } : {}),
              ms: Math.max(0, Date.now() - startedAt),
              events: [],
            });
            if (result.status === "succeeded") {
              await reportOutcome(this.env.DB, "visitors", { ok: true }, settings);
            } else if (result.status === "partial") {
              await reportOutcome(
                this.env.DB,
                "visitors",
                { ok: false, code: "ga4-report-failed" },
                settings,
              );
            }
          })
          .catch(() => undefined);
      }
      return result;
    } catch (error) {
      if (!dryRun) {
        const classified = classifyFailureCode(error);
        const code = classified === "worker-operational-failure" ? "visitors-failed" : classified;
        await step
          .do("record-visitors-failure", async () => {
            await saveRunToD1(this.env.DB, {
              at: new Date().toISOString(),
              command: "visitors",
              status: "failed",
              code,
              ms: Math.max(0, Date.now() - startedAt),
              events: [],
            }).catch(() => undefined);
            await reportOutcome(this.env.DB, "visitors", { ok: false, code }, settings).catch(
              () => undefined,
            );
          })
          .catch(() => undefined);
      }
      throw error;
    }
  }
}
