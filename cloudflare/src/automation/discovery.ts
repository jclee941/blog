import { z } from "zod";
import type { Env } from "../types";
import { getGoogleAccessToken } from "./google-auth";
import { record } from "./runlog";

const PRODUCTION_HOST = "blog.jclee.me";
const GSC_SITEMAP_STATE_KEY = "blog_gsc_sitemap_state";
const GSC_SITEMAP_COOLDOWN_SEC = 600;
const INDEXNOW_OPTION_KEY = "indexnow_key";
const INDEXNOW_SHARED_ENDPOINT = "https://api.indexnow.org/indexnow";
const INDEXNOW_BING_FALLBACK = "https://www.bing.com/indexnow";

export const RETIRED_GSC_SITEMAP_RE =
  /^\/(?:news-sitemap\.xml|wp-sitemap-(?:users|posts-[a-z0-9_-]+|taxonomies-[a-z0-9_-]+)-\d+\.xml)$/;

async function resolveIndexNowKey(env: Env): Promise<string | null> {
  const fromEnv = env.INDEXNOW_KEY?.trim();
  if (fromEnv) return fromEnv;
  const row = await env.DB.prepare("SELECT value_json FROM kv_options WHERE key = ?")
    .bind(INDEXNOW_OPTION_KEY)
    .first<{ value_json: string }>();
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "key" in parsed &&
      typeof parsed.key === "string" &&
      parsed.key.trim()
    ) {
      return parsed.key.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export function buildIndexNowTargets(
  siteUrl: string,
  urls: readonly string[],
  includeHome: boolean,
): Record<string, readonly string[]> {
  const home = `${siteUrl.replace(/\/$/, "")}/`;
  const unique = [...new Set(urls.filter((u) => u.startsWith(home)))];
  const shared = includeHome && unique.length > 0 ? [...new Set([...unique, home])] : unique;
  const naver = unique.filter((u) => u !== home);
  const targets: Record<string, readonly string[]> = {};
  if (shared.length > 0) targets["https://api.indexnow.org/indexnow"] = shared;
  if (naver.length > 0) targets["https://searchadvisor.naver.com/indexnow"] = naver;
  return targets;
}

function isCacheStorageDefault(value: unknown): value is Cache {
  return (
    typeof value === "object" &&
    value !== null &&
    "delete" in value &&
    typeof value.delete === "function"
  );
}

/** Purge URLs from Cloudflare Workers Cache API (`caches.default`). */
export async function purgeEdgeCache(urls: readonly string[]): Promise<{
  readonly purged: readonly string[];
  readonly skipped: readonly string[];
}> {
  const purged: string[] = [];
  const skipped: string[] = [];
  if (typeof caches === "undefined" || !("default" in caches)) {
    return { purged, skipped: [...urls] };
  }
  const cacheCandidate: unknown = caches.default;
  if (!isCacheStorageDefault(cacheCandidate)) {
    return { purged, skipped: [...urls] };
  }
  const cache = cacheCandidate;
  for (const rawUrl of new Set(urls)) {
    try {
      const normalized = new URL(rawUrl).href;
      const deleted = await cache.delete(new Request(normalized, { method: "GET" }));
      if (deleted) purged.push(normalized);
      else skipped.push(normalized);
    } catch {
      skipped.push(rawUrl);
    }
  }
  return { purged, skipped };
}

/** Ping IndexNow (shared endpoint + Naver Search Advisor excluding root `/`). */
export async function pingIndexNow(
  env: Env,
  urls: readonly string[],
  includeHome: boolean,
  context: string,
  signal: AbortSignal,
): Promise<void> {
  if (env.STAGING_MODE === "true") return;
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const host = URL.parse(siteUrl)?.hostname;
  if (host !== PRODUCTION_HOST) return;
  const key = await resolveIndexNowKey(env);
  if (!key) return;
  const keyLocation = `${siteUrl}/${key}.txt`;
  const targets = buildIndexNowTargets(siteUrl, urls, includeHome);

  const postIndexNow = async (
    endpoint: string,
    urlList: readonly string[],
  ): Promise<{ readonly ok: boolean; readonly status: number }> => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key, keyLocation, urlList }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    await response.body?.cancel();
    return { ok: response.status === 200 || response.status === 202, status: response.status };
  };

  for (const [endpoint, urlList] of Object.entries(targets)) {
    try {
      let result = await postIndexNow(endpoint, urlList);
      let reportedEndpoint = endpoint;
      if (
        !result.ok &&
        endpoint === INDEXNOW_SHARED_ENDPOINT &&
        (result.status === 429 || result.status >= 500)
      ) {
        result = await postIndexNow(INDEXNOW_BING_FALLBACK, urlList);
        reportedEndpoint = INDEXNOW_BING_FALLBACK;
      }
      if (!result.ok) {
        record(
          {
            status: "warning",
            code: "indexnow-ping-failed",
            cause: `${new URL(reportedEndpoint).hostname}:${context}:http-${result.status}`,
          },
          signal,
        );
      }
    } catch (error) {
      if (signal.aborted) throw error;
      record(
        {
          status: "warning",
          code: "indexnow-ping-failed",
          cause: `${new URL(endpoint).hostname}:${context}`,
        },
        signal,
      );
    }
  }
}

const SitemapSubmitStateEntrySchema = z.object({
  lastSuccess: z.number().default(0),
  lastAttempt: z.number().default(0),
  status: z.number().default(0),
  error: z.string().default(""),
  retries: z.number().default(0),
});
const SitemapSubmitStateSchema = z.record(z.string(), SitemapSubmitStateEntrySchema);
export type SitemapSubmitState = z.infer<typeof SitemapSubmitStateSchema>;

export async function getGscSitemapSubmitState(db: D1Database): Promise<SitemapSubmitState> {
  const row = await db
    .prepare("SELECT value_json FROM kv_options WHERE key = ?")
    .bind(GSC_SITEMAP_STATE_KEY)
    .first<{ value_json: string }>();
  if (!row) return {};
  try {
    const parsed = SitemapSubmitStateSchema.safeParse(JSON.parse(row.value_json));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

async function saveGscSitemapSubmitState(db: D1Database, state: SitemapSubmitState): Promise<void> {
  await db
    .prepare(
      `INSERT INTO kv_options (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .bind(GSC_SITEMAP_STATE_KEY, JSON.stringify(state), Math.floor(Date.now() / 1000))
    .run();
}

/** Submit sitemap URL to Google Search Console Sitemaps API (respecting cooldown & staging mode). */
export async function submitGscSitemap(
  env: Env,
  path: "/wp-sitemap.xml",
  signal: AbortSignal,
  force = false,
): Promise<{
  readonly status: "submitted" | "deferred" | "skipped" | "failed";
  readonly code?: number;
}> {
  if (env.STAGING_MODE === "true") return { status: "skipped" };
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const host = URL.parse(siteUrl)?.hostname;
  if (host !== PRODUCTION_HOST) return { status: "skipped" };

  const property = env.GSC_PROPERTY_ID.trim() || `${siteUrl}/`;
  const nowSec = Math.floor(Date.now() / 1000);
  const state = await getGscSitemapSubmitState(env.DB);
  const entry = state[path];
  if (
    !force &&
    entry &&
    entry.lastSuccess > 0 &&
    nowSec - entry.lastSuccess < GSC_SITEMAP_COOLDOWN_SEC
  ) {
    return { status: "deferred" };
  }

  let token: string | null = null;
  try {
    token = await getGoogleAccessToken(env, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    token = null;
  }
  if (!token) {
    const next: SitemapSubmitState = {
      ...state,
      [path]: {
        lastSuccess: entry?.lastSuccess ?? 0,
        lastAttempt: nowSec,
        status: 0,
        error: "not-connected",
        retries: (entry?.retries ?? 0) + 1,
      },
    };
    await saveGscSitemapSubmitState(env.DB, next);
    return { status: "failed" };
  }

  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/sitemaps/${encodeURIComponent(`${siteUrl}${path}`)}`;
  let statusCode = 0;
  let errTag = "";
  try {
    const response = await fetch(endpoint, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    statusCode = response.status;
    await response.body?.cancel();
    if (statusCode < 200 || statusCode >= 300) {
      errTag = `http-${statusCode}`;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    errTag = error instanceof Error ? error.name : "network-error";
  }

  const attemptSec = Math.floor(Date.now() / 1000);
  if (errTag === "") {
    await saveGscSitemapSubmitState(env.DB, {
      ...state,
      [path]: {
        lastSuccess: attemptSec,
        lastAttempt: attemptSec,
        status: statusCode,
        error: "",
        retries: 0,
      },
    });
    return { status: "submitted", code: statusCode };
  }

  await saveGscSitemapSubmitState(env.DB, {
    ...state,
    [path]: {
      lastSuccess: entry?.lastSuccess ?? 0,
      lastAttempt: attemptSec,
      status: statusCode,
      error: errTag,
      retries: (entry?.retries ?? 0) + 1,
    },
  });
  record(
    { status: "warning", code: "gsc-sitemap-submit-failed", cause: `${path}:${errTag}` },
    signal,
  );
  return { status: "failed", code: statusCode };
}

export interface GscSitemapEntry {
  readonly path: string;
  readonly lastSubmitted: string | null;
  readonly lastDownloaded: string | null;
  readonly isPending: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly submitted: number | null;
}

const GscSitemapsResponseSchema = z.object({
  sitemap: z
    .array(
      z.object({
        path: z.string().min(1),
        lastSubmitted: z.string().optional(),
        lastDownloaded: z.string().optional(),
        isPending: z.boolean().optional(),
        errors: z.union([z.number(), z.string()]).optional(),
        warnings: z.union([z.number(), z.string()]).optional(),
        contents: z
          .array(
            z.object({
              type: z.string().optional(),
              submitted: z.union([z.number(), z.string()]).optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

/** Read GSC Sitemaps status list for the configured property. */
export async function getGscSitemapsStatus(
  env: Env,
  accessToken: string,
  signal: AbortSignal,
): Promise<Record<string, GscSitemapEntry> | null> {
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const property = env.GSC_PROPERTY_ID.trim() || `${siteUrl}/`;
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/sitemaps`;
  const response = await fetch(endpoint, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const text = await response.text();
  if (!text.trimStart().startsWith("{")) return null;
  const parsed = GscSitemapsResponseSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return null;

  const entries: Record<string, GscSitemapEntry> = {};
  for (const item of parsed.data.sitemap ?? []) {
    const parsedUrl = URL.parse(item.path);
    if (!parsedUrl) continue;
    const itemPath = parsedUrl.pathname;
    if (item.path !== `${siteUrl}${itemPath}`) continue;
    const contents = item.contents ?? [];
    const selected = contents.find((c) => c.type === "web") ?? contents[0];
    const submittedNum =
      selected?.submitted !== undefined ? Number(selected.submitted) : Number.NaN;
    entries[itemPath] = {
      path: item.path,
      lastSubmitted: item.lastSubmitted ?? null,
      lastDownloaded: item.lastDownloaded ?? null,
      isPending: Boolean(item.isPending),
      errors: Number(item.errors ?? 0) || 0,
      warnings: Number(item.warnings ?? 0) || 0,
      submitted: Number.isFinite(submittedNum) ? submittedNum : null,
    };
  }
  return entries;
}

/** Delete a retired/stale sitemap path from Google Search Console (200/204/404 treated as deleted). */
export async function deleteGscSitemap(
  env: Env,
  path: string,
  signal: AbortSignal,
  providedToken?: string,
): Promise<{ readonly status: "deleted" | "skipped" | "failed"; readonly code?: number }> {
  if (env.STAGING_MODE === "true") return { status: "skipped" };
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const host = URL.parse(siteUrl)?.hostname;
  if (host !== PRODUCTION_HOST) return { status: "skipped" };

  let token: string | null = providedToken ?? null;
  if (!token) {
    try {
      token = await getGoogleAccessToken(env, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      token = null;
    }
  }
  if (!token) return { status: "failed" };

  const property = env.GSC_PROPERTY_ID.trim() || `${siteUrl}/`;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/sitemaps/${encodeURIComponent(`${siteUrl}${normalizedPath}`)}`;
  try {
    const response = await fetch(endpoint, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const code = response.status;
    await response.body?.cancel();
    if (code === 200 || code === 204 || code === 404) {
      return { status: "deleted", code };
    }
    record(
      {
        status: "warning",
        code: "gsc-sitemap-delete-failed",
        cause: `${normalizedPath}:http-${code}`,
      },
      signal,
    );
    return { status: "failed", code };
  } catch (error) {
    if (signal.aborted) throw error;
    record(
      {
        status: "warning",
        code: "gsc-sitemap-delete-failed",
        cause: `${normalizedPath}:${error instanceof Error ? error.name : "network-error"}`,
      },
      signal,
    );
    return { status: "failed" };
  }
}

export interface GscSitemapCleanupResult {
  readonly removed: readonly string[];
  readonly failed: readonly { readonly path: string; readonly code?: number }[];
  readonly remaining: readonly string[];
  readonly submittedMain: boolean;
}

/** Remove retired WP/news sitemaps registered in GSC and ensure `/wp-sitemap.xml` is submitted. */
export async function cleanupStaleGscSitemaps(
  env: Env,
  signal: AbortSignal,
): Promise<GscSitemapCleanupResult | null> {
  if (env.STAGING_MODE === "true") {
    return { removed: [], failed: [], remaining: [], submittedMain: false };
  }
  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const host = URL.parse(siteUrl)?.hostname;
  if (host !== PRODUCTION_HOST) {
    return { removed: [], failed: [], remaining: [], submittedMain: false };
  }

  const token = await getGoogleAccessToken(env, signal);
  if (!token) return null;

  const sitemaps = await getGscSitemapsStatus(env, token, signal);
  if (!sitemaps) return null;

  const removed: string[] = [];
  const failed: { path: string; code?: number }[] = [];
  const remaining: string[] = [];

  for (const itemPath of Object.keys(sitemaps)) {
    if (!RETIRED_GSC_SITEMAP_RE.test(itemPath)) {
      remaining.push(itemPath);
      continue;
    }
    const res = await deleteGscSitemap(env, itemPath, signal, token);
    if (res.status === "deleted") {
      removed.push(itemPath);
    } else {
      failed.push({ path: itemPath, ...(res.code !== undefined ? { code: res.code } : {}) });
      remaining.push(itemPath);
    }
  }

  let submittedMain = false;
  if (!sitemaps["/wp-sitemap.xml"]) {
    const submitRes = await submitGscSitemap(env, "/wp-sitemap.xml", signal, true);
    submittedMain = submitRes.status === "submitted";
    if (submittedMain && !remaining.includes("/wp-sitemap.xml")) {
      remaining.push("/wp-sitemap.xml");
    }
  }

  return { removed, failed, remaining, submittedMain };
}
