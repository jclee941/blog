import { z } from "zod";
import type { WorkerSettings } from "./env";
import { sustainedFeedIssues } from "./feeds";
import type { FeedHealthIssue } from "./feeds";
import { sha256Hex } from "./schema";

export const T3_DEFECT_WEBHOOK_EVENT = "blog.defect" as const;
export const T3_DEFECT_POLICY_KV_KEY = "t3_defect_webhook_policy_v1" as const;
export const T3_DEFECT_COOLDOWN_KV_KEY = "t3_defect_webhook_cooldown_v1" as const;

const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_COOLDOWN_KEYS = 128;
const COOLDOWN_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

export type WebhookUrlIssue =
  | "blank"
  | "bad_char"
  | "too_long"
  | "trailing_hash"
  | "bad_split"
  | "userinfo"
  | "fragment"
  | "missing_host"
  | "scheme"
  | "port";

export type WebhookUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly issue: WebhookUrlIssue };

/** Validate an HTTPS (or loopback HTTP) webhook destination without embedded credentials. */
export function validateT3DefectWebhookUrl(raw: string): WebhookUrlValidation {
  const cleaned = raw.trim();
  if (!cleaned) return { ok: false, issue: "blank" };
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return { ok: false, issue: "bad_char" };
  }
  if (cleaned.length > MAX_WEBHOOK_URL_LENGTH) return { ok: false, issue: "too_long" };
  if (cleaned.endsWith("#")) return { ok: false, issue: "trailing_hash" };

  const parsed = URL.parse(cleaned);
  if (!parsed) return { ok: false, issue: "bad_split" };
  const schemeSep = cleaned.indexOf("://");
  const authorityRest = schemeSep >= 0 ? cleaned.slice(schemeSep + 3) : cleaned;
  const authorityEnd = authorityRest.search(/[/?#]/u);
  const authority = authorityEnd >= 0 ? authorityRest.slice(0, authorityEnd) : authorityRest;
  if (parsed.username || parsed.password || authority.includes("@")) {
    return { ok: false, issue: "userinfo" };
  }
  if (parsed.hash) return { ok: false, issue: "fragment" };

  const rawHost = parsed.hostname.toLowerCase();
  const normalizedHost =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!normalizedHost) return { ok: false, issue: "missing_host" };

  if (parsed.protocol === "https:") {
    // valid
  } else if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(normalizedHost)) {
    // loopback HTTP allowed for local/unit test servers
  } else {
    return { ok: false, issue: "scheme" };
  }

  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return { ok: false, issue: "port" };
    }
  }

  return { ok: true, url: cleaned };
}

export const T3DefectSeveritySchema = z.enum(["critical", "warning"]);
export type T3DefectSeverity = z.infer<typeof T3DefectSeveritySchema>;

export const T3DefectSourceSchema = z.enum([
  "worker_job",
  "opendata",
  "feeds",
  "content_qa",
  "scheduled",
  "operator_test",
]);
export type T3DefectSource = z.infer<typeof T3DefectSourceSchema>;

export const T3DefectFindingSchema = z
  .strictObject({
    scope: z.string().min(1).max(80),
    stage: z.string().min(1).max(80),
    code: z.string().min(1).max(80),
    detail: z.string().max(300),
    count: z.number().int().positive().optional(),
  })
  .readonly();
export type T3DefectFinding = z.infer<typeof T3DefectFindingSchema>;

export const T3DefectWebhookPayloadSchema = z
  .strictObject({
    schema_version: z.literal("1"),
    project: z.literal("blog"),
    source: T3DefectSourceSchema,
    event_id: z.string().min(1).max(120),
    actionable: z.enum(["true", "false"]),
    severity: T3DefectSeveritySchema,
    defect_key: z.string().min(1).max(120),
    coalesce_key: z.string().min(1).max(120),
    command: z.string().min(1).max(64),
    code: z.string().min(1).max(80),
    summary: z.string().max(300),
    findings: z.array(T3DefectFindingSchema).max(20).readonly(),
    site_url: z.string().min(1).max(200),
    emitted_at: z.iso.datetime(),
  })
  .readonly();
export type T3DefectWebhookPayload = z.infer<typeof T3DefectWebhookPayloadSchema>;

const policyFields = {
  enabled: z.boolean(),
  cooldownSeconds: z.number().int().min(0).max(86_400),
  feedCooldownSeconds: z.number().int().min(0).max(86_400),
  timeoutMs: z.number().int().min(500).max(15_000),
  maxFindings: z.number().int().min(1).max(20),
  excludedCodes: z.array(z.string().trim().min(1).max(80)).max(32).readonly(),
};

export const T3DefectWebhookPolicySchema = z.strictObject(policyFields).readonly();
export const T3DefectWebhookPolicyPatchSchema = z.strictObject(policyFields).partial().readonly();

export type T3DefectWebhookPolicy = z.infer<typeof T3DefectWebhookPolicySchema>;
export type T3DefectWebhookPolicyPatch = z.infer<typeof T3DefectWebhookPolicyPatchSchema>;

const CooldownMapSchema = z.record(z.string(), z.number().int().nonnegative());

export const DEFAULT_T3_DEFECT_WEBHOOK_TIMEOUT_MS = 10_000;

export function defaultT3DefectWebhookPolicy(settings: WorkerSettings): T3DefectWebhookPolicy {
  return {
    enabled: settings.T3_DEFECT_WEBHOOK_ENABLED,
    cooldownSeconds: settings.T3_DEFECT_WEBHOOK_COOLDOWN_SEC,
    feedCooldownSeconds: settings.T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC,
    timeoutMs: DEFAULT_T3_DEFECT_WEBHOOK_TIMEOUT_MS,
    maxFindings: 6,
    excludedCodes: ["storage-busy"],
  };
}

export function sanitizeWebhookText(value: string, maxChars: number): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : (value[i] ?? "");
  }
  return out.replace(/\s+/gu, " ").trim().slice(0, maxChars);
}

export function sanitizeKeyToken(raw: string, maxChars = 48): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/gu, "-")
    .replace(/^[-:.]+|[-:.]+$/gu, "")
    .slice(0, maxChars);
  return cleaned || "unknown";
}

/** Compute `sha256=<hex>` HMAC-SHA256 signature for exact raw request body bytes. */
export async function signT3DefectWebhookBody(
  secret: string,
  bodyBytes: Uint8Array,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const ownedBytes = new Uint8Array(bodyBytes);
  const sigBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, ownedBytes));
  let hex = "";
  for (const byte of sigBytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `sha256=${hex}`;
}

async function upsertKvOption(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare(
      `INSERT INTO kv_options (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(value), Math.floor(Date.now() / 1000))
    .run();
}

export async function loadT3DefectWebhookPolicy(
  db: D1Database,
  settings: WorkerSettings,
): Promise<T3DefectWebhookPolicy> {
  const fallback = defaultT3DefectWebhookPolicy(settings);
  const row = await db
    .prepare("SELECT value_json FROM kv_options WHERE key = ?")
    .bind(T3_DEFECT_POLICY_KV_KEY)
    .first<{ value_json?: unknown }>();
  if (!row || typeof row.value_json !== "string") return fallback;
  try {
    const parsed = T3DefectWebhookPolicySchema.safeParse(JSON.parse(row.value_json));
    if (parsed.success) return parsed.data;
  } catch {
    // fail closed on malformed policy JSON
  }
  console.warn(JSON.stringify({ status: "warning", code: "t3-defect-policy-invalid" }));
  return { ...fallback, enabled: false };
}

export async function saveT3DefectWebhookPolicy(
  db: D1Database,
  settings: WorkerSettings,
  patch: T3DefectWebhookPolicyPatch,
): Promise<T3DefectWebhookPolicy> {
  const current = await loadT3DefectWebhookPolicy(db, settings);
  const next = T3DefectWebhookPolicySchema.parse({
    enabled: patch.enabled ?? current.enabled,
    cooldownSeconds: patch.cooldownSeconds ?? current.cooldownSeconds,
    feedCooldownSeconds: patch.feedCooldownSeconds ?? current.feedCooldownSeconds,
    timeoutMs: patch.timeoutMs ?? current.timeoutMs,
    maxFindings: patch.maxFindings ?? current.maxFindings,
    excludedCodes: patch.excludedCodes
      ? [...new Set(patch.excludedCodes.map((c) => sanitizeKeyToken(c, 80)).filter(Boolean))]
      : current.excludedCodes,
  });
  await upsertKvOption(db, T3_DEFECT_POLICY_KV_KEY, next);
  return next;
}

export async function readDefectCooldowns(db: D1Database): Promise<Record<string, number>> {
  const row = await db
    .prepare("SELECT value_json FROM kv_options WHERE key = ?")
    .bind(T3_DEFECT_COOLDOWN_KV_KEY)
    .first<{ value_json?: unknown }>();
  if (!row || typeof row.value_json !== "string") return {};
  try {
    const parsed = CooldownMapSchema.safeParse(JSON.parse(row.value_json));
    return parsed.success ? { ...parsed.data } : {};
  } catch {
    return {};
  }
}

async function saveDefectCooldowns(
  db: D1Database,
  cooldowns: Readonly<Record<string, number>>,
  nowMs: number,
): Promise<void> {
  const cutoff = nowMs - COOLDOWN_PRUNE_AGE_MS;
  const entries = Object.entries(cooldowns)
    .filter(([, ts]) => ts >= cutoff)
    .sort(([, a], [, b]) => b - a)
    .slice(0, MAX_COOLDOWN_KEYS);
  const next: Record<string, number> = {};
  for (const [key, ts] of entries) {
    next[key] = ts;
  }
  await upsertKvOption(db, T3_DEFECT_COOLDOWN_KV_KEY, next);
}

/** Clear cooldown entries matching an exact key or prefix when a defect recovers. */
export async function clearDefectCooldown(
  db: D1Database,
  keyPrefix: string,
  nowMs = Date.now(),
): Promise<number> {
  const cooldowns = await readDefectCooldowns(db);
  let removed = 0;
  for (const key of Object.keys(cooldowns)) {
    if (key === keyPrefix || key.startsWith(keyPrefix)) {
      delete cooldowns[key];
      removed++;
    }
  }
  if (removed > 0) {
    await saveDefectCooldowns(db, cooldowns, nowMs);
  }
  return removed;
}

export interface WebhookDeliveryResult {
  readonly ok: boolean;
  readonly eventId: string;
  readonly statusCode?: number;
  readonly error?: string;
}

/** POST a compact signed JSON defect payload without following redirects or logging secrets. */
export async function postT3DefectWebhook(params: {
  readonly webhookUrl: string;
  readonly hmacSecret: string;
  readonly payload: T3DefectWebhookPayload;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<WebhookDeliveryResult> {
  const validated = validateT3DefectWebhookUrl(params.webhookUrl);
  if (!validated.ok) {
    return {
      ok: false,
      eventId: params.payload.event_id,
      error: `invalid-webhook-url:${validated.issue}`,
    };
  }
  const cleanSecret = params.hmacSecret.trim();
  if (!cleanSecret) {
    return { ok: false, eventId: params.payload.event_id, error: "missing-hmac-secret" };
  }

  const bodyText = JSON.stringify(T3DefectWebhookPayloadSchema.parse(params.payload));
  const bodyBytes = new TextEncoder().encode(bodyText);
  const signature = await signT3DefectWebhookBody(cleanSecret, bodyBytes);
  const timeoutMs = params.timeoutMs ?? DEFAULT_T3_DEFECT_WEBHOOK_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetch(validated.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-T3-Event": T3_DEFECT_WEBHOOK_EVENT,
        "X-T3-Event-Id": params.payload.event_id,
        "X-T3-Signature-256": signature,
      },
      body: bodyBytes,
      redirect: "manual",
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, eventId: params.payload.event_id, statusCode: response.status };
    }
    return {
      ok: false,
      eventId: params.payload.event_id,
      statusCode: response.status,
      error: `http-${response.status}`,
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : "network-error";
    return { ok: false, eventId: params.payload.event_id, error: name };
  }
}

export interface DefectEventInput {
  readonly source: T3DefectSource;
  readonly severity: T3DefectSeverity;
  readonly command: string;
  readonly code: string;
  readonly defectKey: string;
  readonly summary: string;
  readonly findings?: readonly T3DefectFinding[];
  readonly actionable?: "true" | "false";
}

export interface EmitDefectOptions {
  readonly signal?: AbortSignal;
  readonly nowMs?: number;
  readonly bypassEnabled?: boolean;
  readonly bypassCooldown?: boolean;
  readonly dryRun?: boolean;
}

export interface DefectWebhookEmitResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly eventId?: string;
  readonly statusCode?: number;
  readonly error?: string;
  readonly payload?: T3DefectWebhookPayload;
  readonly signatureHeader?: string;
}

export async function buildDefectWebhookPayload(
  settings: WorkerSettings,
  input: DefectEventInput,
  options: {
    readonly maxFindings: number;
    readonly nowMs: number;
    readonly uniqueEventId?: boolean;
  },
): Promise<T3DefectWebhookPayload> {
  const defectKey = sanitizeKeyToken(input.defectKey, 100);
  const coalesceKey = `blog-defect-${sanitizeKeyToken(defectKey, 96).replaceAll(":", "-")}`.slice(
    0,
    120,
  );
  const keyHash = (await sha256Hex(defectKey)).slice(0, 12);
  const bucket = options.uniqueEventId
    ? crypto.randomUUID().slice(0, 12)
    : String(Math.floor(options.nowMs / 60_000));
  const eventId = `blog-${sanitizeKeyToken(input.source, 16)}-${keyHash}-${bucket}`.slice(0, 120);

  const normalizedFindings: T3DefectFinding[] = (input.findings ?? [])
    .slice(0, options.maxFindings)
    .map((f) => ({
      scope: sanitizeWebhookText(f.scope, 80) || "unknown",
      stage: sanitizeWebhookText(f.stage, 80) || "unknown",
      code: sanitizeKeyToken(f.code, 80),
      detail: sanitizeWebhookText(f.detail, 300),
      ...(f.count !== undefined ? { count: f.count } : {}),
    }));

  return T3DefectWebhookPayloadSchema.parse({
    schema_version: "1",
    project: "blog",
    source: input.source,
    event_id: eventId,
    actionable: input.actionable ?? "true",
    severity: input.severity,
    defect_key: defectKey,
    coalesce_key: coalesceKey,
    command: sanitizeKeyToken(input.command, 64),
    code: sanitizeKeyToken(input.code, 80),
    summary: sanitizeWebhookText(input.summary, 300),
    findings: normalizedFindings,
    site_url: settings.SITE_URL.replace(/\/$/, ""),
    emitted_at: new Date(options.nowMs).toISOString(),
  });
}

/**
 * Emit a fail-open, fail-closed-on-config signed defect webhook to T3 Code.
 * Never throws and never logs secret webhook URLs or HMAC keys.
 */
export async function emitDefectWebhook(
  db: D1Database,
  settings: WorkerSettings,
  input: DefectEventInput,
  options: EmitDefectOptions = {},
): Promise<DefectWebhookEmitResult> {
  try {
    const nowMs = options.nowMs ?? Date.now();
    if (settings.STAGING_MODE && !options.dryRun) {
      return { ok: false, skipped: true, reason: "staging-mode" };
    }

    const policy = await loadT3DefectWebhookPolicy(db, settings);
    if (!options.bypassEnabled && !options.dryRun && !policy.enabled) {
      return { ok: false, skipped: true, reason: "disabled" };
    }

    const cleanCode = sanitizeKeyToken(input.code, 80);
    const normalizedExcluded = policy.excludedCodes.map((c) => sanitizeKeyToken(c, 80));
    if (!options.bypassCooldown && !options.dryRun && normalizedExcluded.includes(cleanCode)) {
      return { ok: false, skipped: true, reason: "excluded-code" };
    }

    const payload = await buildDefectWebhookPayload(settings, input, {
      maxFindings: policy.maxFindings,
      nowMs,
      uniqueEventId: options.dryRun === true || input.source === "operator_test",
    });

    const rawUrl = settings.T3_DEFECT_WEBHOOK_URL?.trim() ?? "";
    const rawSecret = settings.T3_DEFECT_WEBHOOK_HMAC_SECRET?.trim() ?? "";
    const validatedUrl = rawUrl ? validateT3DefectWebhookUrl(rawUrl) : null;

    if (options.dryRun) {
      const signatureHeader = rawSecret
        ? await signT3DefectWebhookBody(
            rawSecret,
            new TextEncoder().encode(JSON.stringify(payload)),
          )
        : undefined;
      return {
        ok: true,
        skipped: true,
        reason: "dry-run",
        eventId: payload.event_id,
        payload,
        ...(signatureHeader !== undefined ? { signatureHeader } : {}),
      };
    }

    if (!rawUrl) return { ok: false, skipped: true, reason: "url-missing" };
    if (!validatedUrl || !validatedUrl.ok) {
      return {
        ok: false,
        skipped: true,
        reason: `url-invalid:${validatedUrl?.issue ?? "blank"}`,
      };
    }
    if (!rawSecret) return { ok: false, skipped: true, reason: "secret-missing" };

    const cooldownSec =
      input.source === "feeds" ? policy.feedCooldownSeconds : policy.cooldownSeconds;
    const cooldowns =
      !options.bypassCooldown && cooldownSec > 0 ? await readDefectCooldowns(db) : {};
    if (!options.bypassCooldown && cooldownSec > 0) {
      const lastSent = cooldowns[payload.defect_key];
      if (lastSent !== undefined && nowMs - lastSent < cooldownSec * 1000) {
        return { ok: false, skipped: true, reason: "cooldown-active", eventId: payload.event_id };
      }
    }

    const delivery = await postT3DefectWebhook({
      webhookUrl: validatedUrl.url,
      hmacSecret: rawSecret,
      payload,
      timeoutMs: policy.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (delivery.ok) {
      if (!options.bypassCooldown && cooldownSec > 0) {
        await saveDefectCooldowns(db, { ...cooldowns, [payload.defect_key]: nowMs }, nowMs).catch(
          () => undefined,
        );
      }
      console.log(
        JSON.stringify({
          status: "info",
          code: "t3-defect-webhook-sent",
          eventId: delivery.eventId,
          defectKey: payload.defect_key,
          severity: payload.severity,
          httpStatus: delivery.statusCode,
        }),
      );
      return {
        ok: true,
        skipped: false,
        eventId: delivery.eventId,
        ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
        payload,
      };
    }

    console.warn(
      JSON.stringify({
        status: "warning",
        code: "t3-defect-webhook-failed",
        eventId: delivery.eventId,
        defectKey: payload.defect_key,
        cause: delivery.error ?? "unknown",
        ...(delivery.statusCode !== undefined ? { httpStatus: delivery.statusCode } : {}),
      }),
    );
    return {
      ok: false,
      skipped: false,
      eventId: delivery.eventId,
      ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
      ...(delivery.error !== undefined ? { error: delivery.error } : {}),
      payload,
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        status: "warning",
        code: "t3-defect-webhook-error",
        cause: error instanceof Error ? error.name : "unknown",
      }),
    );
    return {
      ok: false,
      skipped: false,
      error: error instanceof Error ? error.name : "unknown",
    };
  }
}

/** Check D1 `feed_health` for sustained feed failures (`streak >= 3`) and emit a coalesced defect. */
export async function emitSustainedFeedDefects(
  db: D1Database,
  settings: WorkerSettings,
  signal?: AbortSignal,
): Promise<DefectWebhookEmitResult> {
  const issues = await sustainedFeedIssues(db);
  if (issues.length === 0) {
    await clearDefectCooldown(db, "feeds:sustained:").catch(() => undefined);
    return { ok: true, skipped: true, reason: "no-sustained-issues" };
  }

  const policy = await loadT3DefectWebhookPolicy(db, settings);
  const excludedSet = new Set(policy.excludedCodes.map((c) => sanitizeKeyToken(c, 80)));
  const activeIssues = issues.filter((item) => !excludedSet.has(sanitizeKeyToken(item.code, 80)));
  if (activeIssues.length === 0) {
    await clearDefectCooldown(db, "feeds:sustained:").catch(() => undefined);
    if (settings.STAGING_MODE) return { ok: false, skipped: true, reason: "staging-mode" };
    if (!policy.enabled) return { ok: false, skipped: true, reason: "disabled" };
    return { ok: false, skipped: true, reason: "excluded-code" };
  }

  const top = activeIssues[0];
  if (!top) {
    return { ok: true, skipped: true, reason: "no-sustained-issues" };
  }

  const codeCounts = new Map<string, number>();
  for (const item of activeIssues) {
    const token = sanitizeKeyToken(item.code, 80);
    codeCounts.set(token, (codeCounts.get(token) ?? 0) + 1);
  }
  const distinctCodes = [...codeCounts.keys()].sort();
  const orderedBreakdown = [...codeCounts.entries()].sort(
    ([codeA, countA], [codeB, countB]) => countB - countA || codeA.localeCompare(codeB),
  );

  const seenCodes = new Set<string>();
  const prioritized: FeedHealthIssue[] = [];
  const remainder: FeedHealthIssue[] = [];
  for (const item of activeIssues) {
    const token = sanitizeKeyToken(item.code, 80);
    if (!seenCodes.has(token)) {
      seenCodes.add(token);
      prioritized.push(item);
    } else {
      remainder.push(item);
    }
  }
  const orderedIssues = [...prioritized, ...remainder];

  const findings: T3DefectFinding[] = orderedIssues.map((item) => ({
    scope: item.outlet,
    stage: item.category,
    code: item.code,
    detail: `${item.outlet} (${item.category}, ${item.id.slice(0, 8)}) ${item.code} ${item.streak}회 연속`,
    count: item.streak,
  }));

  const isMultiCode = distinctCodes.length > 1;
  const singleCode = distinctCodes[0] ?? sanitizeKeyToken(top.code, 80);
  const joinedCodes = distinctCodes.join(":");
  const defectKey = !isMultiCode
    ? `feeds:sustained:${singleCode}`
    : joinedCodes.length <= 72
      ? `feeds:sustained:multi:${joinedCodes}`
      : `feeds:sustained:multi:${joinedCodes.slice(0, 56).replace(/:+$/u, "")}:${(await sha256Hex(joinedCodes)).slice(0, 8)}`;

  const summary = !isMultiCode
    ? activeIssues.length === 1
      ? `지속 피드 오류 1개 (${top.outlet} ${top.code} ${top.streak}회 연속)`
      : `지속 피드 오류 ${activeIssues.length}개 (${singleCode}: ${top.outlet} 외 ${activeIssues.length - 1}개, 최대 ${top.streak}회 연속)`
    : `지속 피드 오류 ${activeIssues.length}개 (${orderedBreakdown.map(([c, n]) => `${c} ${n}건`).join(", ")}; 대표: ${top.outlet} ${top.code} ${top.streak}회 연속)`;

  return emitDefectWebhook(
    db,
    settings,
    {
      source: "feeds",
      severity: "warning",
      command: "feeds",
      code: isMultiCode ? "multiple-feed-errors" : singleCode,
      defectKey,
      summary,
      findings,
    },
    signal ? { signal } : {},
  );
}

export interface T3DefectWebhookStatus {
  readonly active: boolean;
  readonly configured: boolean;
  readonly stagingBlocked: boolean;
  readonly hasUrl: boolean;
  readonly urlValid: boolean;
  readonly urlIssue: WebhookUrlIssue | null;
  readonly hasSecret: boolean;
  readonly policy: T3DefectWebhookPolicy;
  readonly activeCooldowns: Readonly<Record<string, string>>;
}

/** Inspect non-secret webhook readiness, effective policy, and active cooldowns for `/admin/*`. */
export async function inspectT3DefectWebhookStatus(
  db: D1Database,
  settings: WorkerSettings,
): Promise<T3DefectWebhookStatus> {
  const policy = await loadT3DefectWebhookPolicy(db, settings);
  const rawUrl = settings.T3_DEFECT_WEBHOOK_URL?.trim() ?? "";
  const hasUrl = rawUrl.length > 0;
  const urlCheck = hasUrl ? validateT3DefectWebhookUrl(rawUrl) : null;
  const urlValid = Boolean(urlCheck?.ok);
  const urlIssue = urlCheck && !urlCheck.ok ? urlCheck.issue : null;
  const hasSecret = Boolean(settings.T3_DEFECT_WEBHOOK_HMAC_SECRET?.trim());
  const configured = urlValid && hasSecret;
  const stagingBlocked = settings.STAGING_MODE;

  const nowMs = Date.now();
  const cooldowns = await readDefectCooldowns(db);
  const activeCooldowns: Record<string, string> = {};
  for (const [key, ts] of Object.entries(cooldowns)) {
    const windowSec = key.startsWith("feeds:sustained:")
      ? policy.feedCooldownSeconds
      : policy.cooldownSeconds;
    if (windowSec > 0 && nowMs - ts < windowSec * 1000) {
      activeCooldowns[key] = new Date(ts).toISOString();
    }
  }

  return {
    active: !stagingBlocked && policy.enabled && configured,
    configured,
    stagingBlocked,
    hasUrl,
    urlValid,
    urlIssue,
    hasSecret,
    policy,
    activeCooldowns,
  };
}
