import { z } from "zod";
import type { Env } from "../types";
import { probeDeepResearchStream } from "./deep-research";
import { publishDigest } from "./digest";
import { cleanupStaleGscSitemaps, getGscSitemapsStatus, purgeEdgeCache } from "./discovery";
import { parseSettings } from "./env";
import { collectFeeds } from "./feeds";
import { getGoogleAccessToken, hasGoogleCredentials } from "./google-auth";
import { workerFailure } from "./http";
import { servedModels } from "./model";
import { publishOpenData } from "./opendata";
import { HttpUrlSchema, StorageError, UNINDEXED_CATEGORIES } from "./schema";
import { inspectUrls } from "./visitors-workflow";
import {
  emitDefectWebhook,
  inspectT3DefectWebhookStatus,
  saveT3DefectWebhookPolicy,
  T3_DEFECT_WEBHOOK_EVENT,
  T3DefectSeveritySchema,
  T3DefectWebhookPolicyPatchSchema,
} from "./t3-defect-webhook";

interface MigrateTableSpec {
  readonly columns: readonly string[];
  readonly conflictKeys: readonly (readonly string[])[];
}

const ALLOWED_MIGRATE_TABLES: Readonly<Record<string, MigrateTableSpec>> = {
  posts: {
    columns: [
      "id",
      "slug",
      "post_type",
      "status",
      "title",
      "excerpt",
      "content_html",
      "category_slug",
      "featured_media_id",
      "comment_status",
      "is_managed",
      "is_password_protected",
      "published_at",
      "modified_at",
    ],
    conflictKeys: [["id"], ["slug"]],
  },
  tags: {
    columns: ["id", "slug", "name"],
    conflictKeys: [["id"], ["slug"], ["name"]],
  },
  post_tags: {
    columns: ["post_id", "tag_id"],
    conflictKeys: [["post_id", "tag_id"]],
  },
  media: {
    columns: [
      "id",
      "slug",
      "r2_key",
      "source_url",
      "mime_type",
      "width",
      "height",
      "alt_text",
      "caption",
      "sizes_json",
      "created_at",
    ],
    conflictKeys: [["id"], ["slug"]],
  },
  inquiries: {
    columns: [
      "id",
      "article_id",
      "author_name",
      "author_email",
      "content",
      "client_ip",
      "status",
      "created_at",
    ],
    conflictKeys: [["id"]],
  },
  opendata_blocks: {
    columns: ["name", "html", "complexes_json", "checked_at", "changed_at"],
    conflictKeys: [["name"]],
  },
  kv_options: {
    columns: ["key", "value_json", "updated_at"],
    conflictKeys: [["key"]],
  },
  sources: {
    columns: ["id", "url", "content_hash", "title", "fetched_at", "published_at", "r2_key"],
    conflictKeys: [["id"]],
  },
  drafts: {
    columns: ["article_id", "revision", "r2_key", "updated_at"],
    conflictKeys: [["article_id"]],
  },
  articles: {
    columns: [
      "id",
      "slug",
      "revision",
      "body_hash",
      "wp_post_id",
      "published_at",
      "updated_at",
      "r2_key",
    ],
    conflictKeys: [["id"], ["slug"]],
  },
  jobs: {
    columns: [
      "key",
      "kind",
      "status",
      "attempt",
      "lease",
      "started_at",
      "finished_at",
      "error",
      "result",
    ],
    conflictKeys: [["key"]],
  },
  feed_items: {
    columns: [
      "id",
      "feed_key",
      "outlet",
      "category",
      "official",
      "title",
      "url",
      "summary",
      "published_at",
      "fetched_at",
    ],
    conflictKeys: [["id"]],
  },
  feed_health: {
    columns: [
      "feed_key",
      "outlet",
      "category",
      "last_success_at",
      "newest_at",
      "code",
      "streak",
      "updated_at",
    ],
    conflictKeys: [["feed_key"]],
  },
  opendata_block_state: {
    columns: ["block", "observed_at", "last_success", "failure_code"],
    conflictKeys: [["block"]],
  },
  opendata_pending_alert: {
    columns: ["id", "block", "message", "claim", "claimed_until"],
    conflictKeys: [["id"]],
  },
  runs: {
    columns: ["id", "at", "command", "status", "code", "post_id", "ms", "events_json"],
    conflictKeys: [["id"]],
  },
};

/**
 * Build a non-destructive `INSERT ... ON CONFLICT(...) DO UPDATE SET ...` statement
 * so D1 `PRAGMA foreign_keys = ON` never triggers `ON DELETE CASCADE` on re-migration.
 */
export function buildMigrateUpsertSql(table: string, cols: readonly string[]): string {
  const spec = ALLOWED_MIGRATE_TABLES[table];
  if (!spec) {
    throw new Error(`Table not allowed: ${table}`);
  }
  const placeholders = cols.map(() => "?").join(", ");
  const colSet = new Set(cols);
  const conflictTarget = spec.conflictKeys.find((keys) => keys.every((k) => colSet.has(k)));
  if (!conflictTarget) {
    return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`;
  }
  const conflictSet = new Set(conflictTarget);
  const updateCols = cols.filter((c) => !conflictSet.has(c));
  if (updateCols.length === 0) {
    return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(${conflictTarget.join(", ")}) DO NOTHING`;
  }
  const assignments = updateCols.map((c) => `${c} = excluded.${c}`).join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(${conflictTarget.join(", ")}) DO UPDATE SET ${assignments}`;
}

const MigrateDbBodySchema = z.object({
  table: z.string().min(1),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).max(500),
});

const CachePurgeBodySchema = z.object({
  urls: z.array(HttpUrlSchema).min(1).max(100),
});

const SeoInspectBodySchema = z
  .strictObject({
    urls: z.array(HttpUrlSchema).min(1).max(15).optional(),
  })
  .optional();

const TriggerDailyBodySchema = z
  .object({
    dryRun: z.boolean().optional(),
    forceNew: z.boolean().optional(),
    key: z.string().min(1).max(120).optional(),
  })
  .optional();

const TriggerDigestBodySchema = z
  .object({
    day: z.iso.date().optional(),
  })
  .optional();

const DefectWebhookTestBodySchema = z
  .strictObject({
    dryRun: z.boolean().default(true),
    actionable: z.enum(["true", "false"]).default("false"),
    severity: T3DefectSeveritySchema.default("warning"),
    code: z.string().trim().min(1).max(80).default("operator-webhook-probe"),
    summary: z.string().trim().min(1).max(300).default("관리자 결함 웹훅 점검"),
  })
  .optional();

/** Constant-time token verification using SHA-256 digests (fail closed when token unset). */
export async function verifyAdminAuth(request: Request, env: Env): Promise<boolean> {
  const expected = env.ADMIN_TOKEN?.trim();
  if (!expected) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  if (!provided) return false;

  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/** Sanitize and validate an R2 object key from `/admin/migrate/media/<r2Key>`. */
export function sanitizeR2Key(rawKey: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey);
  } catch {
    return null;
  }
  if (!decoded || decoded.startsWith("/") || decoded.endsWith("/") || decoded.length > 512) {
    return null;
  }
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return null;
  }
  const segments = decoded.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return decoded;
}

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function handleAdminRequest(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response> {
  if (!(await verifyAdminAuth(request, env))) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/admin/health") {
    return handleHealth(env);
  }

  if (method === "GET" && path === "/admin/defect-webhook") {
    const settings = parseSettings(env);
    const status = await inspectT3DefectWebhookStatus(env.DB, settings);
    return jsonNoStore({ ok: true, ...status });
  }

  if (method === "PATCH" && path === "/admin/defect-webhook") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonNoStore({ error: "invalid-json" }, 400);
    }
    const parsed = T3DefectWebhookPolicyPatchSchema.safeParse(body);
    if (!parsed.success) {
      return jsonNoStore({ error: "invalid-request", issues: parsed.error.issues }, 400);
    }
    const settings = parseSettings(env);
    await saveT3DefectWebhookPolicy(env.DB, settings, parsed.data);
    const status = await inspectT3DefectWebhookStatus(env.DB, settings);
    return jsonNoStore({ ok: true, ...status });
  }

  if (method === "POST" && path === "/admin/defect-webhook/test") {
    let rawBody: unknown;
    try {
      rawBody = await readOptionalJson(request);
    } catch {
      return jsonNoStore({ error: "invalid-json" }, 400);
    }
    const parsed = DefectWebhookTestBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonNoStore({ error: "invalid-request", issues: parsed.error.issues }, 400);
    }
    const opts = parsed.data ?? {
      dryRun: true,
      actionable: "false" as const,
      severity: "warning" as const,
      code: "operator-webhook-probe",
      summary: "관리자 결함 웹훅 점검",
    };
    const settings = parseSettings(env);
    const webhookStatus = await inspectT3DefectWebhookStatus(env.DB, settings);
    const result = await emitDefectWebhook(
      env.DB,
      settings,
      {
        source: "operator_test",
        severity: opts.severity,
        command: "admin",
        code: opts.code,
        defectKey: `admin:probe:${opts.code}`,
        summary: opts.summary,
        actionable: opts.actionable,
        findings: [
          {
            scope: "admin",
            stage: "probe",
            code: opts.code,
            detail: opts.summary,
          },
        ],
      },
      {
        dryRun: opts.dryRun,
        bypassEnabled: !opts.dryRun && opts.actionable === "false",
        bypassCooldown: true,
        signal: AbortSignal.timeout(15_000),
      },
    );
    return jsonNoStore(
      {
        ok: result.ok,
        dryRun: opts.dryRun,
        skipped: result.skipped,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.eventId !== undefined ? { eventId: result.eventId } : {}),
        ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        configured: webhookStatus.configured,
        enabled: webhookStatus.policy.enabled,
        active: webhookStatus.active,
        eventHeader: T3_DEFECT_WEBHOOK_EVENT,
        signaturePresent: Boolean(result.signatureHeader ?? webhookStatus.hasSecret),
        ...(result.payload !== undefined ? { payload: result.payload } : {}),
      },
      result.ok || opts.dryRun ? 200 : result.skipped ? 400 : 502,
    );
  }

  if (method === "GET" && path === "/admin/inquiries") {
    const limitRaw = Number(url.searchParams.get("limit") ?? "100");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 100;
    const rows = await env.DB.prepare(
      "SELECT id, article_id, author_name, author_email, content, client_ip, status, created_at FROM inquiries ORDER BY created_at DESC, id DESC LIMIT ?",
    )
      .bind(limit)
      .all();
    return jsonNoStore({ ok: true, inquiries: rows.results });
  }

  if (method === "POST" && path.startsWith("/admin/trigger/")) {
    const job = path.slice("/admin/trigger/".length);
    return handleTrigger(job, request, env);
  }

  if (method === "POST" && path === "/admin/migrate/db") {
    return handleMigrateDb(request, env);
  }

  if (path.startsWith("/admin/migrate/media/") && (method === "HEAD" || method === "PUT")) {
    const rawKey = path.slice("/admin/migrate/media/".length);
    return handleMigrateMedia(method, rawKey, request, env);
  }

  if (method === "POST" && path === "/admin/cache/purge") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonNoStore({ error: "invalid-json" }, 400);
    }
    const parsed = CachePurgeBodySchema.safeParse(body);
    if (!parsed.success) {
      return jsonNoStore({ error: "invalid-request", issues: parsed.error.issues }, 400);
    }
    const result = await purgeEdgeCache(parsed.data.urls);
    return jsonNoStore({ ok: true, ...result });
  }

  if (method === "POST" && path === "/admin/seo/inspect") {
    return handleSeoInspect(request, env);
  }

  if (method === "POST" && path === "/admin/seo/sitemaps/cleanup") {
    return handleSeoSitemapsCleanup(env);
  }

  return jsonNoStore({ error: "not-found" }, 404);
}

async function handleHealth(env: Env): Promise<Response> {
  const countQuery = async (sql: string): Promise<number> => {
    const row = await env.DB.prepare(sql).first<{ count: number }>();
    return row?.count ?? 0;
  };
  const [
    posts,
    pages,
    retired,
    tags,
    post_tags,
    media,
    opendata_blocks,
    inquiries,
    sources,
    drafts,
    articles,
    jobs,
    feed_items,
    feed_health,
    opendata_block_state,
    opendata_pending_alert,
    runs,
    kv_options,
  ] = await Promise.all([
    countQuery(
      "SELECT COUNT(*) AS count FROM posts WHERE post_type = 'post' AND status = 'publish'",
    ),
    countQuery(
      "SELECT COUNT(*) AS count FROM posts WHERE post_type = 'page' AND status = 'publish'",
    ),
    countQuery(
      "SELECT COUNT(*) AS count FROM posts WHERE post_type = 'post' AND status IN ('draft', 'trash')",
    ),
    countQuery("SELECT COUNT(*) AS count FROM tags"),
    countQuery("SELECT COUNT(*) AS count FROM post_tags"),
    countQuery("SELECT COUNT(*) AS count FROM media"),
    countQuery("SELECT COUNT(*) AS count FROM opendata_blocks"),
    countQuery("SELECT COUNT(*) AS count FROM inquiries"),
    countQuery("SELECT COUNT(*) AS count FROM sources"),
    countQuery("SELECT COUNT(*) AS count FROM drafts"),
    countQuery("SELECT COUNT(*) AS count FROM articles"),
    countQuery("SELECT COUNT(*) AS count FROM jobs"),
    countQuery("SELECT COUNT(*) AS count FROM feed_items"),
    countQuery("SELECT COUNT(*) AS count FROM feed_health"),
    countQuery("SELECT COUNT(*) AS count FROM opendata_block_state"),
    countQuery("SELECT COUNT(*) AS count FROM opendata_pending_alert"),
    countQuery("SELECT COUNT(*) AS count FROM runs"),
    countQuery("SELECT COUNT(*) AS count FROM kv_options"),
  ]);
  const settings = parseSettings(env);
  const defectWebhookStatus = await inspectT3DefectWebhookStatus(env.DB, settings);
  return jsonNoStore({
    ok: true,
    staging: env.STAGING_MODE === "true",
    counts: {
      posts,
      pages,
      retired,
      tags,
      post_tags,
      media,
      opendata_blocks,
      inquiries,
      sources,
      drafts,
      articles,
      jobs,
      feed_items,
      feed_health,
      opendata_block_state,
      opendata_pending_alert,
      runs,
      kv_options,
    },
    hasLlmKey: Boolean(env.LLM_API_KEY?.trim()),
    hasOpenDataKey: Boolean(env.DATA_GO_KR_SERVICE_KEY?.trim()),
    hasSlack: Boolean(env.SLACK_BOT_TOKEN?.trim() && env.SLACK_CHANNEL_ID?.trim()),
    hasGoogleAuth: hasGoogleCredentials(env),
    hasT3DefectWebhook: defectWebhookStatus.configured,
    t3DefectWebhook: {
      active: defectWebhookStatus.active,
      enabled: defectWebhookStatus.policy.enabled,
      configured: defectWebhookStatus.configured,
      stagingBlocked: defectWebhookStatus.stagingBlocked,
      cooldownSeconds: defectWebhookStatus.policy.cooldownSeconds,
      feedCooldownSeconds: defectWebhookStatus.policy.feedCooldownSeconds,
    },
    llm: {
      baseUrl: env.LLM_BASE_URL,
      model: env.LLM_MODEL,
      fallbackModels: env.LLM_FALLBACK_MODEL.split(",")
        .map((m) => m.trim())
        .filter(Boolean),
      imageModel: env.IMAGE_MODEL,
      deepResearchModels: env.DEEP_RESEARCH_MODELS.split(",")
        .map((m) => m.trim())
        .filter(Boolean),
    },
  });
}

async function readOptionalJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return undefined;
  return JSON.parse(text);
}

function triggerErrorResponse(job: string, error: unknown): Response {
  if (error instanceof StorageError) {
    const status = error.code === "busy" ? 409 : 500;
    return jsonNoStore({ ok: false, job, error: `storage-${error.code}` }, status);
  }
  const failure = workerFailure(error);
  if (failure) {
    const status = failure.transient ? 502 : 500;
    return jsonNoStore({ ok: false, job, error: failure.code }, status);
  }
  return jsonNoStore({ ok: false, job, error: `${job}-failed` }, 500);
}

async function handleTrigger(job: string, request: Request, env: Env): Promise<Response> {
  const settings = parseSettings(env);
  switch (job) {
    case "feeds": {
      try {
        const result = await collectFeeds(env.DB, settings, AbortSignal.timeout(120_000));
        return jsonNoStore({ ok: true, job, result });
      } catch (error) {
        return triggerErrorResponse(job, error);
      }
    }
    case "opendata": {
      try {
        const result = await publishOpenData(env, AbortSignal.timeout(180_000));
        return jsonNoStore({ ok: true, job, result });
      } catch (error) {
        return triggerErrorResponse(job, error);
      }
    }
    case "daily": {
      let rawBody: unknown;
      try {
        rawBody = await readOptionalJson(request);
      } catch {
        return jsonNoStore({ error: "invalid-json" }, 400);
      }
      const parsed = TriggerDailyBodySchema.safeParse(rawBody);
      if (!parsed.success) return jsonNoStore({ error: "invalid-request" }, 400);
      const instance = await env.DAILY_WORKFLOW.create({
        params: parsed.data ?? {},
      });
      const status = await instance.status();
      return jsonNoStore({ ok: true, job, instanceId: instance.id, status });
    }
    case "digest": {
      let rawBody: unknown;
      try {
        rawBody = await readOptionalJson(request);
      } catch {
        return jsonNoStore({ error: "invalid-json" }, 400);
      }
      const parsed = TriggerDigestBodySchema.safeParse(rawBody);
      if (!parsed.success) return jsonNoStore({ error: "invalid-request" }, 400);
      try {
        const result = await publishDigest(env, parsed.data?.day, AbortSignal.timeout(60_000));
        return jsonNoStore({ ok: true, job, result });
      } catch (error) {
        return triggerErrorResponse(job, error);
      }
    }
    case "visitors": {
      const instance = await env.VISITORS_WORKFLOW.create({ params: {} });
      const status = await instance.status();
      return jsonNoStore({ ok: true, job, instanceId: instance.id, status });
    }
    case "probe-llm": {
      const baseUrl = settings.LLM_BASE_URL;
      const configured = [
        ...new Set([
          settings.LLM_MODEL,
          ...settings.LLM_FALLBACK_MODEL,
          settings.IMAGE_MODEL,
          ...settings.DEEP_RESEARCH_MODELS,
        ]),
      ];
      try {
        const served = await servedModels(settings, AbortSignal.timeout(15_000));
        const servedSet = new Set(served);
        const missing = configured.filter((model) => !servedSet.has(model));
        return jsonNoStore(
          {
            ok: missing.length === 0,
            job,
            baseUrl,
            servedCount: served.length,
            configured,
            missing,
          },
          missing.length === 0 ? 200 : 502,
        );
      } catch (error) {
        const code = workerFailure(error)?.code ?? "probe-llm-failed";
        const status = code === "model-not-configured" ? 500 : 502;
        return jsonNoStore({ ok: false, job, baseUrl, error: code }, status);
      }
    }
    case "probe-deep-research": {
      return probeDeepResearchStream(settings);
    }
    default:
      return jsonNoStore({ error: "unknown-job" }, 404);
  }
}

async function handleMigrateDb(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: "invalid-json" }, 400);
  }
  const parsed = MigrateDbBodySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore({ error: "invalid-request", issues: parsed.error.issues }, 400);
  }
  const { table, rows } = parsed.data;
  const tableSpec = ALLOWED_MIGRATE_TABLES[table];
  if (!tableSpec) {
    return jsonNoStore({ error: "table-not-allowed", table }, 400);
  }
  if (rows.length === 0) {
    return jsonNoStore({ ok: true, table, upserted: 0 });
  }

  const allowedSet = new Set(tableSpec.columns);
  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    const cols = Object.keys(row);
    if (cols.length === 0) {
      return jsonNoStore({ error: "empty-row" }, 400);
    }
    for (const col of cols) {
      if (!allowedSet.has(col)) {
        return jsonNoStore({ error: "column-not-allowed", table, column: col }, 400);
      }
    }
    const sql = buildMigrateUpsertSql(table, cols);
    const values = cols.map((col) => row[col] ?? null);
    statements.push(env.DB.prepare(sql).bind(...values));
  }

  let upserted = 0;
  for (let i = 0; i < statements.length; i += 50) {
    const chunk = statements.slice(i, i + 50);
    await env.DB.batch(chunk);
    upserted += chunk.length;
  }

  return jsonNoStore({ ok: true, table, upserted });
}

async function handleMigrateMedia(
  method: "HEAD" | "PUT",
  rawKey: string,
  request: Request,
  env: Env,
): Promise<Response> {
  const key = sanitizeR2Key(rawKey);
  if (!key) {
    return jsonNoStore({ error: "invalid-r2-key" }, 400);
  }

  if (method === "HEAD") {
    const head = await env.MEDIA.head(key);
    if (!head) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Length": String(head.size),
        "Content-Type": head.httpMetadata?.contentType ?? "application/octet-stream",
        ETag: head.httpEtag,
        "Cache-Control": "no-store",
      },
    });
  }

  const ifSizeMatches = request.headers.get("x-if-size-matches");
  if (ifSizeMatches !== null && /^\d+$/.test(ifSizeMatches)) {
    const expectedSize = Number(ifSizeMatches);
    const existing = await env.MEDIA.head(key);
    if (existing && existing.size === expectedSize) {
      await request.body?.cancel();
      return jsonNoStore({ status: "skipped", key, size: existing.size });
    }
  }

  const contentType = request.headers.get("content-type") ?? "application/octet-stream";
  const cacheControl =
    request.headers.get("x-cache-control") ?? "public, max-age=31536000, immutable";
  const payload = await request.arrayBuffer();
  const putResult = await env.MEDIA.put(key, payload, {
    httpMetadata: { contentType, cacheControl },
  });
  return jsonNoStore({
    status: "uploaded",
    key,
    size: putResult?.size ?? payload.byteLength,
  });
}

async function handleSeoInspect(request: Request, env: Env): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await readOptionalJson(request);
  } catch {
    return jsonNoStore({ error: "invalid-json" }, 400);
  }
  const parsed = SeoInspectBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore({ error: "invalid-request", issues: parsed.error.issues }, 400);
  }

  const siteUrl = env.SITE_URL.replace(/\/$/, "");
  const siteOrigin = new URL(siteUrl).origin;
  let targetUrls: string[];
  if (parsed.data?.urls) {
    for (const candidate of parsed.data.urls) {
      if (new URL(candidate).origin !== siteOrigin) {
        return jsonNoStore({ error: "invalid-url-origin", url: candidate }, 400);
      }
    }
    targetUrls = [...new Set(parsed.data.urls)];
  } else {
    const excluded = [...UNINDEXED_CATEGORIES];
    const placeholders = excluded.map(() => "?").join(", ");
    const latest = await env.DB.prepare(
      `SELECT slug FROM posts
       WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0
         AND (category_slug IS NULL OR category_slug NOT IN (${placeholders}))
       ORDER BY published_at DESC, id DESC LIMIT 3`,
    )
      .bind(...excluded)
      .all<{ slug: string }>();
    targetUrls = [
      `${siteUrl}/`,
      `${siteUrl}/housing-subscription-schedule/`,
      `${siteUrl}/housing-subscription-score/`,
      `${siteUrl}/loan-calculator/`,
      ...latest.results.map((r) => `${siteUrl}/${encodeURIComponent(r.slug)}/`),
    ];
  }

  if (!hasGoogleCredentials(env)) {
    return jsonNoStore({ ok: false, error: "google-credentials-missing" }, 503);
  }
  const signal = AbortSignal.timeout(60_000);
  let token: string | null;
  try {
    token = await getGoogleAccessToken(env, signal);
  } catch (error) {
    const code = workerFailure(error)?.code ?? "google-auth-failed";
    return jsonNoStore({ ok: false, error: code }, 502);
  }
  if (!token) {
    return jsonNoStore({ ok: false, error: "google-credentials-missing" }, 503);
  }

  const property = env.GSC_PROPERTY_ID.trim() || `${siteUrl}/`;
  try {
    const [sitemaps, inspections] = await Promise.all([
      getGscSitemapsStatus(env, token, signal),
      inspectUrls(property, token, targetUrls, signal),
    ]);
    return jsonNoStore({
      ok: true,
      property,
      sitemaps,
      inspections,
    });
  } catch (error) {
    const aborted =
      signal.aborted ||
      (error instanceof Error &&
        (error.name === "AbortError" ||
          error.name === "TimeoutError" ||
          error.message === "aborted"));
    if (aborted) {
      return jsonNoStore({ ok: false, error: "gsc-inspect-timeout" }, 504);
    }
    const code = workerFailure(error)?.code ?? "gsc-inspect-failed";
    return jsonNoStore({ ok: false, error: code }, 502);
  }
}

async function handleSeoSitemapsCleanup(env: Env): Promise<Response> {
  if (!hasGoogleCredentials(env)) {
    return jsonNoStore({ ok: false, error: "google-credentials-missing" }, 503);
  }
  try {
    const result = await cleanupStaleGscSitemaps(env, AbortSignal.timeout(30_000));
    if (!result) {
      return jsonNoStore({ ok: false, error: "gsc-sitemaps-unavailable" }, 502);
    }
    return jsonNoStore({ ok: true, ...result });
  } catch (error) {
    const code = workerFailure(error)?.code ?? "gsc-sitemap-cleanup-failed";
    return jsonNoStore({ ok: false, error: code }, 502);
  }
}
