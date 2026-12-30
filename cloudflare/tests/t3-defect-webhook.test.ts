import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { WorkerSettings } from "../src/automation/env";
import type { Env } from "../src/types";

await mock.module("cloudflare:workers", () => ({
  DurableObject: class DurableObject<E = unknown> {
    protected ctx: DurableObjectState;
    protected env: E;
    constructor(ctx: DurableObjectState, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkflowEntrypoint: class WorkflowEntrypoint<E = unknown> {
    protected ctx: ExecutionContext;
    protected env: E;
    constructor(ctx: ExecutionContext, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

await mock.module("cloudflare:workflows", () => ({
  NonRetryableError: class NonRetryableError extends Error {
    constructor(message: string, name = "NonRetryableError") {
      super(message);
      this.name = name;
    }
  },
}));

const { default: workerEntrypoint } = await import("../src/index");
const { handleAdminRequest } = await import("../src/automation/admin");
const { reportOutcome } = await import("../src/automation/alerts");
const { parseSettings } = await import("../src/automation/env");
const { publishOpenData } = await import("../src/automation/opendata");
const {
  clearDefectCooldown,
  emitDefectWebhook,
  emitSustainedFeedDefects,
  inspectT3DefectWebhookStatus,
  loadT3DefectWebhookPolicy,
  postT3DefectWebhook,
  saveT3DefectWebhookPolicy,
  signT3DefectWebhookBody,
  T3_DEFECT_POLICY_KV_KEY,
  T3_DEFECT_WEBHOOK_EVENT,
  validateT3DefectWebhookUrl,
} = await import("../src/automation/t3-defect-webhook");
const { checkPublicContent } = await import("../src/automation/validate");
const { ArticleSchema, SourceIdSchema } = await import("../src/automation/schema");

const MIGRATION_SQL = readFileSync(
  path.join(import.meta.dir, "..", "migrations", "0001_initial.sql"),
  "utf8",
);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createSqliteD1(): { readonly db: D1Database; readonly sqlite: Database } {
  const sqlite = new Database(":memory:");
  sqlite.exec(MIGRATION_SQL);

  const db = {
    prepare(query: string) {
      const bound: { params: unknown[] } = { params: [] };
      const stmt = {
        bind(...args: unknown[]) {
          bound.params = args;
          return stmt;
        },
        async first<T>() {
          const row = sqlite.query(query).get(...(bound.params as never[])) as T | null | undefined;
          return row ?? null;
        },
        async all<T>() {
          const results = sqlite.query(query).all(...(bound.params as never[])) as T[];
          return { results, success: true, meta: { changes: 0 } };
        },
        async run() {
          const res = sqlite.query(query).run(...(bound.params as never[]));
          return { results: [], success: true, meta: { changes: res.changes } };
        },
      };
      return stmt;
    },
    async batch(stmts: readonly { run(): Promise<unknown> }[]) {
      const out: unknown[] = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;

  return { db, sqlite };
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    MEDIA: {} as R2Bucket,
    IMAGES: {} as ImagesBinding,
    WRITER_LOCK: {} as DurableObjectNamespace,
    DAILY_WORKFLOW: {
      async create() {
        return {
          id: "wf-1",
          async status() {
            return { status: "running" };
          },
        };
      },
    } as unknown as Workflow,
    VISITORS_WORKFLOW: {
      async create() {
        return {
          id: "wf-2",
          async status() {
            return { status: "running" };
          },
        };
      },
    } as unknown as Workflow,
    SITE_URL: "https://blog.jclee.me",
    SITE_NAME: "오늘의 온도",
    SITE_TAGLINE: "청약 일정과 대출 금리, 생활경제 소식을 정리합니다",
    GA4_MEASUREMENT_ID: "G-TEST",
    GA4_PROPERTY_ID: "properties/123",
    GSC_PROPERTY_ID: "https://blog.jclee.me/",
    ADSENSE_CLIENT: "ca-pub-test",
    NAVER_VERIFICATION: "test",
    STAGING_MODE: "false",
    FEED_TOPICS: "true",
    GOOGLE_NEWS_FALLBACK: "false",
    MAX_NEW_ARTICLES: "1",
    TOPIC_PRIORITY: "economy",
    TOPIC_EXCLUDE: "entertainment,sports,tech,life",
    TOPIC_REQUIRE_LASTING: "true",
    PUBLISH_PERIOD: "day",
    MIN_ARTICLE_CHARS: "1800",
    IMAGE_MODEL: "gemini-nano-banana-2.1",
    LLM_BASE_URL: "https://gateway.jclee.me/v1",
    LLM_MODEL: "gemini-helium",
    LLM_FALLBACK_MODEL: "ais-helium,gemini-4-neon,ais-4-neon",
    DEEP_RESEARCH_MODELS: "deep-research-preview-04-2026",
    LLM_TIMEOUT_MS: "240000",
    LLM_STRICT_JSON: "true",
    DATA_GO_KR_BASE_URL: "https://apis.data.go.kr",
    ODCLOUD_BASE_URL: "https://api.odcloud.kr/api",
    TRENDS_RSS_URL: "https://trends.google.com/trending/rss?geo=KR",
    GOOGLE_NEWS_BASE_URL: "https://news.google.com",
    SLACK_API_URL: "https://slack.com/api",
    T3_DEFECT_WEBHOOK_ENABLED: "false",
    T3_DEFECT_WEBHOOK_COOLDOWN_SEC: "1800",
    T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC: "21600",
    T3_DEFECT_WEBHOOK_URL: "https://relay.t3.codes/v1/hooks/secret-token-value",
    T3_DEFECT_WEBHOOK_HMAC_SECRET: "super-secret-hmac-key-0123456789",
    DATA_GO_KR_SERVICE_KEY: "test-opendata-key",
    ADMIN_TOKEN: "admin-secret-token",
    ...overrides,
  };
}

function makeSettings(db: D1Database, overrides: Partial<Env> = {}): WorkerSettings {
  return parseSettings(makeEnv(db, overrides));
}

function decodeBody(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return "";
}

describe("t3-defect-webhook.ts validation & signing", () => {
  test("validateT3DefectWebhookUrl allows HTTPS and loopback HTTP, rejects unsafe URLs", () => {
    expect(validateT3DefectWebhookUrl("https://relay.t3.codes/v1/hooks/abc")).toEqual({
      ok: true,
      url: "https://relay.t3.codes/v1/hooks/abc",
    });
    expect(validateT3DefectWebhookUrl("http://127.0.0.1:8787/hook")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8787/hook",
    });
    expect(validateT3DefectWebhookUrl("http://[::1]:8787/hook")).toEqual({
      ok: true,
      url: "http://[::1]:8787/hook",
    });

    expect(validateT3DefectWebhookUrl("   ")).toEqual({ ok: false, issue: "blank" });
    expect(validateT3DefectWebhookUrl("https://relay.t3.codes/a b")).toEqual({
      ok: false,
      issue: "bad_char",
    });
    expect(validateT3DefectWebhookUrl("https://user:pass@relay.t3.codes/hook")).toEqual({
      ok: false,
      issue: "userinfo",
    });
    expect(validateT3DefectWebhookUrl("https://@relay.t3.codes/hook")).toEqual({
      ok: false,
      issue: "userinfo",
    });
    expect(validateT3DefectWebhookUrl("https://:@relay.t3.codes/hook")).toEqual({
      ok: false,
      issue: "userinfo",
    });
    expect(validateT3DefectWebhookUrl("https://relay.t3.codes/hook#frag")).toEqual({
      ok: false,
      issue: "fragment",
    });
    expect(validateT3DefectWebhookUrl("https://relay.t3.codes/hook#")).toEqual({
      ok: false,
      issue: "trailing_hash",
    });
    expect(validateT3DefectWebhookUrl("http://relay.t3.codes/hook")).toEqual({
      ok: false,
      issue: "scheme",
    });
    expect(validateT3DefectWebhookUrl(`https://relay.t3.codes/${"a".repeat(2050)}`)).toEqual({
      ok: false,
      issue: "too_long",
    });
  });

  test("signT3DefectWebhookBody matches Node crypto HMAC-SHA256 over raw UTF-8 bytes", async () => {
    const secret = "hmac-test-secret-key";
    const body = JSON.stringify({ summary: "오늘의 온도 정기 발행 실패", code: "http-503" });
    const bytes = new TextEncoder().encode(body);
    const sig = await signT3DefectWebhookBody(secret, bytes);
    const expected = `sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
    expect(sig).toBe(expected);
  });
});

describe("t3-defect-webhook.ts Safe-OFF, cooldown, and fail-closed behavior", () => {
  test("stays Safe-OFF by default and blocks live delivery in STAGING_MODE", async () => {
    const { db } = createSqliteD1();
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const defaultSettings = makeSettings(db);
    const disabledRes = await emitDefectWebhook(db, defaultSettings, {
      source: "worker_job",
      severity: "critical",
      command: "daily",
      code: "http-503",
      defectKey: "daily:job:http-503",
      summary: "정기 발행 실패",
    });
    expect(disabledRes.ok).toBe(false);
    expect(disabledRes.skipped).toBe(true);
    expect(disabledRes.reason).toBe("disabled");
    expect(fetchCalls).toBe(0);

    // Enable policy in D1, but STAGING_MODE=true must still block live sends
    const stagingSettings = makeSettings(db, {
      STAGING_MODE: "true",
      T3_DEFECT_WEBHOOK_ENABLED: "true",
    });
    await saveT3DefectWebhookPolicy(db, stagingSettings, { enabled: true });
    const stagingRes = await emitDefectWebhook(db, stagingSettings, {
      source: "worker_job",
      severity: "critical",
      command: "daily",
      code: "http-503",
      defectKey: "daily:job:http-503",
      summary: "스테이징 차단 테스트",
    });
    expect(stagingRes.skipped).toBe(true);
    expect(stagingRes.reason).toBe("staging-mode");
    expect(fetchCalls).toBe(0);
  });

  test("delivers signed HMAC payload, enforces D1 cooldown, and resets on recovery", async () => {
    const { db } = createSqliteD1();
    const captured: {
      url: string;
      headers: Record<string, string>;
      body: string;
      redirect: RequestRedirect | undefined;
    }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      captured.push({
        url,
        headers: (init?.headers as Record<string, string>) ?? {},
        body: decodeBody(init?.body),
        redirect: init?.redirect,
      });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as unknown as typeof fetch;

    const settings = makeSettings(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    const t0 = Date.parse("2026-12-30T01:00:00.000Z");

    const first = await emitDefectWebhook(
      db,
      settings,
      {
        source: "worker_job",
        severity: "critical",
        command: "daily",
        code: "http-timeout-or-cancelled",
        defectKey: "daily:job:http-timeout-or-cancelled",
        summary: "정기 발행 실패 (http-timeout-or-cancelled)",
        findings: [
          {
            scope: "서울경제",
            stage: "fetch",
            code: "http-timeout-or-cancelled",
            detail: "타임아웃 발생",
          },
        ],
      },
      { nowMs: t0 },
    );

    expect(first.ok).toBe(true);
    expect(first.skipped).toBe(false);
    expect(first.statusCode).toBe(202);
    expect(captured.length).toBe(1);

    const req = captured[0];
    expect(req).toBeDefined();
    if (req) {
      expect(req.redirect).toBe("manual");
      expect(req.headers["X-T3-Event"]).toBe(T3_DEFECT_WEBHOOK_EVENT);
      expect(req.headers["X-T3-Event-Id"]).toBe(first.eventId);
      const expectedSig = `sha256=${createHmac("sha256", "super-secret-hmac-key-0123456789")
        .update(new TextEncoder().encode(req.body))
        .digest("hex")}`;
      expect(req.headers["X-T3-Signature-256"]).toBe(expectedSig);
      const parsedBody = JSON.parse(req.body) as {
        project: string;
        actionable: string;
        findings: { scope: string }[];
      };
      expect(parsedBody.project).toBe("blog");
      expect(parsedBody.actionable).toBe("true");
      expect(parsedBody.findings[0]?.scope).toBe("서울경제");
    }

    // Within 1800s cooldown: suppressed
    const dup = await emitDefectWebhook(
      db,
      settings,
      {
        source: "worker_job",
        severity: "critical",
        command: "daily",
        code: "http-timeout-or-cancelled",
        defectKey: "daily:job:http-timeout-or-cancelled",
        summary: "중복 억제 확인",
      },
      { nowMs: t0 + 60_000 },
    );
    expect(dup.skipped).toBe(true);
    expect(dup.reason).toBe("cooldown-active");
    expect(captured.length).toBe(1);

    // Clear cooldown on recovery -> immediate resend allowed
    const cleared = await clearDefectCooldown(db, "daily:job:", t0 + 120_000);
    expect(cleared).toBe(1);
    const afterRecovery = await emitDefectWebhook(
      db,
      settings,
      {
        source: "worker_job",
        severity: "critical",
        command: "daily",
        code: "http-timeout-or-cancelled",
        defectKey: "daily:job:http-timeout-or-cancelled",
        summary: "복구 후 재발",
      },
      { nowMs: t0 + 180_000 },
    );
    expect(afterRecovery.ok).toBe(true);
    expect(captured.length).toBe(2);
  });

  test("fails closed on corrupt D1 policy JSON and excludes storage-busy noise", async () => {
    const { db } = createSqliteD1();
    await db
      .prepare("INSERT INTO kv_options (key, value_json, updated_at) VALUES (?, ?, ?)")
      .bind(T3_DEFECT_POLICY_KV_KEY, "{not-valid-json", 1)
      .run();

    const settings = makeSettings(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    const policy = await loadT3DefectWebhookPolicy(db, settings);
    expect(policy.enabled).toBe(false);

    // Valid enabled policy still excludes storage-busy
    await saveT3DefectWebhookPolicy(db, settings, { enabled: true });
    const excludedRes = await emitDefectWebhook(db, settings, {
      source: "worker_job",
      severity: "critical",
      command: "daily",
      code: "storage-busy",
      defectKey: "daily:job:storage-busy",
      summary: "일시 락 경합",
    });
    expect(excludedRes.skipped).toBe(true);
    expect(excludedRes.reason).toBe("excluded-code");
  });
});

describe("defect producer wiring (alerts, opendata, feeds, scheduled, admin)", () => {
  test("reportOutcome emits T3 defect even when Slack is unconfigured or returns 500", async () => {
    const { db } = createSqliteD1();
    const webhookBodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("slack.com")) {
        return new Response("err", { status: 500 });
      }
      webhookBodies.push(decodeBody(init?.body));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    // 1) Slack unconfigured -> T3 webhook still fires
    const noSlack = makeSettings(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    await reportOutcome(db, "daily", { ok: false, code: "worker-operational-failure" }, noSlack);
    expect(webhookBodies.length).toBe(1);
    expect(JSON.parse(webhookBodies[0] ?? "{}")).toMatchObject({
      source: "worker_job",
      command: "daily",
      code: "worker-operational-failure",
    });

    // 2) Recovery clears cooldown
    await reportOutcome(db, "daily", { ok: true }, noSlack);

    // 3) Slack configured and fails 500 -> reportOutcome throws Slack error, yet T3 webhook still fires
    const brokenSlack = makeSettings(db, {
      T3_DEFECT_WEBHOOK_ENABLED: "true",
      SLACK_BOT_TOKEN: "slack-test-token",
      SLACK_CHANNEL_ID: "C123",
    });
    await expect(
      reportOutcome(db, "daily", { ok: false, code: "worker-operational-failure" }, brokenSlack),
    ).rejects.toThrow();
    expect(webhookBodies.length).toBe(2);
  });

  test("emitSustainedFeedDefects emits once on streak >= 3 and clears cooldown when healthy", async () => {
    const { db } = createSqliteD1();
    const sent: unknown[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(decodeBody(init?.body)));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    await db
      .prepare(
        `INSERT INTO feed_health (feed_key, outlet, category, last_success_at, newest_at, code, streak, updated_at)
         VALUES ('k1', '테스트경제', 'economy', NULL, NULL, 'http-403', 4, 1000)`,
      )
      .run();

    const settings = makeSettings(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    const first = await emitSustainedFeedDefects(db, settings);
    expect(first.ok).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({
      source: "feeds",
      severity: "warning",
      defect_key: "feeds:sustained:http-403",
    });

    // Cooldown suppresses next 15m poll
    const second = await emitSustainedFeedDefects(db, settings);
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe("cooldown-active");
    expect(sent.length).toBe(1);

    // Clear feed_health errors -> clears cooldown
    await db.prepare("UPDATE feed_health SET code = NULL, streak = 0").run();
    const healthy = await emitSustainedFeedDefects(db, settings);
    expect(healthy.skipped).toBe(true);
    expect(healthy.reason).toBe("no-sustained-issues");
    const status = await inspectT3DefectWebhookStatus(db, settings);
    expect(Object.keys(status.activeCooldowns)).toEqual([]);
  });

  test("publishOpenData coalesces multi-block failures into one webhook without storming", async () => {
    const { db } = createSqliteD1();
    const webhookPayloads: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("relay.t3.codes")) {
        webhookPayloads.push(JSON.parse(decodeBody(init?.body)));
        return new Response("ok", { status: 200 });
      }
      // Fail all odcloud / apis.data.go.kr calls with non-retryable 403
      return new Response("forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    const env = makeEnv(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    await expect(publishOpenData(env, AbortSignal.timeout(10_000))).rejects.toThrow(
      "opendata-unavailable",
    );
    expect(webhookPayloads.length).toBe(1);
    expect(webhookPayloads[0]).toMatchObject({
      source: "opendata",
      severity: "critical",
      defect_key: "opendata:all:unavailable",
      code: "opendata-unavailable",
    });
    const findings = (webhookPayloads[0] as { findings: unknown[] }).findings;
    expect(findings.length).toBe(4);
  });

  test("scheduled() reports unhandled workflow creation failures to T3 defect webhook", async () => {
    const { db } = createSqliteD1();
    const webhookPayloads: unknown[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      webhookPayloads.push(JSON.parse(decodeBody(init?.body)));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const env = makeEnv(db, {
      T3_DEFECT_WEBHOOK_ENABLED: "true",
      DAILY_WORKFLOW: {
        async create() {
          throw new Error("workflow-service-unavailable");
        },
      } as unknown as Workflow,
    });

    const waitPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    await workerEntrypoint.scheduled(
      { cron: "10 22 * * *", scheduledTime: Date.parse("2026-12-30T22:10:00Z"), noRetry() {} },
      env,
      ctx,
    );
    await expect(Promise.all(waitPromises)).rejects.toThrow("workflow-service-unavailable");
    expect(webhookPayloads.length).toBe(1);
    expect(webhookPayloads[0]).toMatchObject({
      source: "scheduled",
      severity: "critical",
      command: "daily",
    });
  });

  test("admin /admin/health and /admin/defect-webhook* never leak secrets and support policy PATCH + dryRun test", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const authHeader = { Authorization: "Bearer admin-secret-token" };
    const ctx = {} as ExecutionContext;

    const healthRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/health", { headers: authHeader }),
      env,
      ctx,
    );
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain("secret-token-value");
    expect(healthText).not.toContain("super-secret-hmac-key");
    const healthJson = JSON.parse(healthText) as {
      hasT3DefectWebhook: boolean;
      t3DefectWebhook: { active: boolean; enabled: boolean; configured: boolean };
    };
    expect(healthJson.hasT3DefectWebhook).toBe(true);
    expect(healthJson.t3DefectWebhook.configured).toBe(true);
    expect(healthJson.t3DefectWebhook.enabled).toBe(false);
    expect(healthJson.t3DefectWebhook.active).toBe(false);

    // PATCH policy to enabled: true
    const patchRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/defect-webhook", {
        method: "PATCH",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, cooldownSeconds: 900 }),
      }),
      env,
      ctx,
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      active: boolean;
      policy: { enabled: boolean; cooldownSeconds: number };
    };
    expect(patchJson.active).toBe(true);
    expect(patchJson.policy.enabled).toBe(true);
    expect(patchJson.policy.cooldownSeconds).toBe(900);

    // dryRun probe builds signed payload without calling fetch and never exposes secrets
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const testRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/defect-webhook/test", {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
      env,
      ctx,
    );
    expect(testRes.status).toBe(200);
    expect(fetchCalled).toBe(false);
    const testText = await testRes.text();
    expect(testText).not.toContain("secret-token-value");
    expect(testText).not.toContain("super-secret-hmac-key");
    const testJson = JSON.parse(testText) as {
      ok: boolean;
      dryRun: boolean;
      signaturePresent: boolean;
      eventHeader: string;
      payload: { source: string; actionable: string };
    };
    expect(testJson.ok).toBe(true);
    expect(testJson.dryRun).toBe(true);
    expect(testJson.signaturePresent).toBe(true);
    expect(testJson.eventHeader).toBe(T3_DEFECT_WEBHOOK_EVENT);
    expect(testJson.payload.source).toBe("operator_test");
    expect(testJson.payload.actionable).toBe("false");
  });

  test("hardening: normalized excludedCodes, Safe-OFF actionable test gate, 302 rejection, partial opendata multi recovery, and secret-in-output guard", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const settings = parseSettings(env);

    // Empty cooldown env vars fall back to defaults instead of coercing to 0
    const emptyCooldownSettings = parseSettings(
      makeEnv(db, {
        T3_DEFECT_WEBHOOK_COOLDOWN_SEC: "",
        T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC: "",
      }),
    );
    expect(emptyCooldownSettings.T3_DEFECT_WEBHOOK_COOLDOWN_SEC).toBe(1800);
    expect(emptyCooldownSettings.T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC).toBe(21_600);

    // Uppercase excludedCodes in PATCH are normalized so lowercase codes still match
    await saveT3DefectWebhookPolicy(db, settings, {
      enabled: true,
      excludedCodes: ["Storage-Busy", "Custom_Code"],
    });
    const skippedCustom = await emitDefectWebhook(db, settings, {
      source: "worker_job",
      severity: "warning",
      command: "daily",
      code: "custom_code",
      defectKey: "daily:job:custom_code",
      summary: "제외 코드 테스트",
    });
    expect(skippedCustom.skipped).toBe(true);
    expect(skippedCustom.reason).toBe("excluded-code");

    // POST /admin/defect-webhook/test refuses actionable live send while policy.enabled=false (400)
    await saveT3DefectWebhookPolicy(db, settings, { enabled: false });
    const authHeader = { Authorization: "Bearer admin-secret-token" };
    const blockedActionable = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/defect-webhook/test", {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false, actionable: "true" }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(blockedActionable.status).toBe(400);
    const blockedJson = (await blockedActionable.json()) as { ok: boolean; reason: string };
    expect(blockedJson.ok).toBe(false);
    expect(blockedJson.reason).toBe("disabled");

    // Non-actionable live probe succeeds (200) and 302 redirect fails closed (502)
    globalThis.fetch = (async () => new Response(null, { status: 302 })) as unknown as typeof fetch;
    const redirectProbe = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/defect-webhook/test", {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false, actionable: "false" }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(redirectProbe.status).toBe(502);
    const redirectRes = await postT3DefectWebhook({
      webhookUrl: "https://relay.t3.codes/v1/hooks/secret-token-value",
      hmacSecret: "super-secret-hmac-key-0123456789",
      payload: {
        schema_version: "1",
        project: "blog",
        source: "operator_test",
        event_id: "evt-302",
        actionable: "false",
        severity: "warning",
        defect_key: "admin:probe:302",
        coalesce_key: "blog-defect-admin-probe-302",
        command: "admin",
        code: "probe",
        summary: "redirect check",
        findings: [],
        site_url: "https://blog.jclee.me",
        emitted_at: "2026-12-30T01:00:00.000Z",
      },
    });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.statusCode).toBe(302);
    expect(redirectRes.error).toBe("http-302");

    // Expired cooldowns are filtered out of inspectT3DefectWebhookStatus.activeCooldowns
    await db
      .prepare(
        `INSERT INTO kv_options (key, value_json, updated_at)
         VALUES ('t3_defect_webhook_cooldown_v1', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(
        JSON.stringify({
          "daily:job:old": Date.now() - 3_600_000,
          "daily:job:fresh": Date.now() - 10_000,
        }),
        Math.floor(Date.now() / 1000),
      )
      .run();
    const inspected = await inspectT3DefectWebhookStatus(db, settings);
    expect(Object.keys(inspected.activeCooldowns)).toEqual(["daily:job:fresh"]);

    // Partial opendata multi-block failure (2 failed, 2 ok) -> full recovery clears opendata:multi:*
    await saveT3DefectWebhookPolicy(db, settings, { enabled: true });
    let failOdcloud = true;
    const opendataWebhooks: { defect_key: string; severity: string }[] = [];
    const validDidimdolXml = `<response><body><item><applyDy>20261201</applyDy><interest_10y_2000>2.5</interest_10y_2000><interest_15y_2000>2.6</interest_15y_2000><interest_20y_2000>2.7</interest_20y_2000><interest_30y_2000>2.8</interest_30y_2000><interest_10y_4000>2.9</interest_10y_4000><interest_15y_4000>3.0</interest_15y_4000><interest_20y_4000>3.1</interest_20y_4000><interest_30y_4000>3.2</interest_30y_4000><interest_10y_6000>3.3</interest_10y_6000><interest_15y_6000>3.4</interest_15y_6000><interest_20y_6000>3.5</interest_20y_6000><interest_30y_6000>3.6</interest_30y_6000></item></body></response>`;
    const validJeonseXml = `<response><body><items><item><organId>테스트은행</organId><bssYmdStart>20261201</bssYmdStart><bssYmdEnd>20261229</bssYmdEnd><interest4_1>3.15</interest4_1></item></items></body></response>`;
    const validAnnJson = JSON.stringify({
      matchCount: 1,
      page: 1,
      currentCount: 1,
      data: [
        {
          HOUSE_MANAGE_NO: "20260001",
          PBLANC_NO: "1",
          HOUSE_NM: "테스트단지",
          HOUSE_DTL_SECD_NM: "민영",
          SUBSCRPT_AREA_CODE_NM: "서울",
          HSSPLY_ADRES: "서울특별시 강남구",
          TOT_SUPLY_HSHLDCO: 100,
          RCEPT_BGNDE: "2026-12-28",
          RCEPT_ENDDE: "2026-12-30",
        },
      ],
    });
    const validEmptyJson = JSON.stringify({ matchCount: 0, page: 1, currentCount: 0, data: [] });
    const validRegionalJson = JSON.stringify({
      matchCount: 1,
      page: 1,
      currentCount: 1,
      data: [
        {
          STAT_DE: "202612",
          SUBSCRPT_AREA_CODE_NM: "서울",
          RESIDE_SECD_NM: "해당지역",
          LWET_SCORE: 60,
          MED_SCORE: 65,
          AVRG_SCORE: 66,
          TOP_SCORE: 74,
        },
      ],
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("relay.t3.codes")) {
        opendataWebhooks.push(
          JSON.parse(decodeBody(init?.body)) as { defect_key: string; severity: string },
        );
        return new Response("ok", { status: 200 });
      }
      if (url.includes("didimdol-info")) return new Response(validDidimdolXml, { status: 200 });
      if (url.includes("rate-list")) return new Response(validJeonseXml, { status: 200 });
      if (failOdcloud) return new Response("forbidden", { status: 403 });
      if (url.includes("getAPTLttotPblancDetail")) {
        return new Response(validAnnJson, { status: 200 });
      }
      if (url.includes("getAPTApsPrzwnerStat")) {
        return new Response(validRegionalJson, { status: 200 });
      }
      return new Response(validEmptyJson, { status: 200 });
    }) as unknown as typeof fetch;

    const prodEnv = makeEnv(db, { T3_DEFECT_WEBHOOK_ENABLED: "true" });
    await publishOpenData(prodEnv, AbortSignal.timeout(10_000));
    expect(opendataWebhooks.length).toBe(1);
    expect(opendataWebhooks[0]).toMatchObject({
      defect_key: "opendata:multi:http-403",
      severity: "warning",
    });

    // Full recovery clears opendata:multi:* so immediate recurrence emits again
    failOdcloud = false;
    await publishOpenData(prodEnv, AbortSignal.timeout(10_000));
    failOdcloud = true;
    await publishOpenData(prodEnv, AbortSignal.timeout(10_000));
    expect(opendataWebhooks.length).toBe(2);

    // checkPublicContent rejects leaked webhook URL or HMAC secret in article output
    const fakeHash = "a".repeat(64);
    const leakedArticle = ArticleSchema.parse({
      id: "daily-2026-12-30",
      slug: "test-leak",
      title: "테스트 제목",
      description: "테스트 설명",
      category: "economy",
      tags: ["테스트"],
      language: "ko",
      publishedAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
      markdown: "본문에 비밀값 super-secret-hmac-key-0123456789 포함",
      sources: [
        {
          sourceId: SourceIdSchema.parse(fakeHash),
          url: "https://example.com/news",
          title: "출처",
          fetchedAt: "2026-12-30T00:00:00.000Z",
          contentHash: fakeHash,
        },
      ],
      evidence: [{ sourceId: SourceIdSchema.parse(fakeHash), quote: "근거 인용" }],
      generation: {
        model: "gemini-helium",
        promptVersion: "v1",
        generatedAt: "2026-12-30T00:00:00.000Z",
      },
    });
    expect(() => checkPublicContent(leakedArticle, settings)).toThrow("secret-in-output");
  });
});
