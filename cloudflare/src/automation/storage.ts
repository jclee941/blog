import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { Env } from "../types";
import { WorkerError } from "./http";
import {
  ArticleIdSchema,
  ArticleSchema,
  HashSchema,
  LeaseSchema,
  SlugSchema,
  SourceIdSchema,
  SourceInputSchema,
  SourceSchema,
  StorageError,
  TimestampSchema,
  sha256Hex,
} from "./schema";
import type { Article, ArticleId, Hash, Lease, Source, SourceId } from "./schema";
import type { PostBody } from "./markdown";

const DEFAULT_LEASE_TTL_MS = 180_000;
const LOCK_DO_NAME = "writer-lock-singleton";
const R2_MAX_ATTEMPTS = 3;
const R2_RETRY_BASE_MS = 200;
const R2_CONCURRENCY = 12;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const APPROVED_INDEX_KEY_PREFIX = "approved_article_index_v1:";

const TRANSIENT_STORAGE_RE =
  /internal error|please try again|\(10001\)|temporarily unavailable|timeout|timed out|overloaded|SQLITE_BUSY|database is locked|network|econnreset|fetch failed|connection (?:lost|reset)|reset because its code was updated|\b50[0234]\b/i;

export function isTransientStorageError(error: unknown): boolean {
  if (error instanceof StorageError) {
    return error.code === "busy" || error.code === "lease-lost";
  }
  if (error instanceof WorkerError) return error.transient;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return false;
  if (error instanceof Error) {
    return TRANSIENT_STORAGE_RE.test(error.message);
  }
  return false;
}

function pauseStorage(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Retry transient R2 errors (e.g. error 10001) with short exponential backoff while respecting AbortSignal. */
export async function withR2Retry<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await work();
    } catch (error) {
      if (signal?.aborted || !isTransientStorageError(error) || attempt >= R2_MAX_ATTEMPTS) {
        throw error;
      }
      if (!(await pauseStorage(R2_RETRY_BASE_MS * attempt * attempt, signal))) {
        throw error;
      }
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      signal?.throwIfAborted();
      const index = nextIndex++;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item);
    }
  };
  const limit = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: limit }, () => run()));
  return results;
}

export type LockAcquireResult =
  | { readonly ok: true; readonly token: Lease; readonly expiresAt: number }
  | { readonly ok: false; readonly owner: string; readonly expiresAt: number };

export type LockHeartbeatResult =
  | { readonly ok: true; readonly expiresAt: number }
  | { readonly ok: false };

const AcquireBodySchema = z.object({
  owner: z.string().min(1).max(240),
  ttlMs: z.number().int().positive().max(3_600_000).optional(),
});
const HeartbeatBodySchema = z.object({
  token: LeaseSchema,
  ttlMs: z.number().int().positive().max(3_600_000).optional(),
});
const ReleaseBodySchema = z.object({
  token: LeaseSchema,
});

interface WriterRow {
  readonly singleton: number;
  readonly token: string;
  readonly owner: string;
  readonly expires_at: number;
}

/**
 * Single-writer mutex backed by Durable Object SQLite storage.
 * Exposes both RPC methods (`acquire`, `heartbeat`, `release`) and HTTP endpoints.
 */
export class WriterLockDO extends DurableObject<Env> {
  private initialized = false;

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS writer (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        token TEXT NOT NULL,
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.initialized = true;
  }

  private currentRow(): WriterRow | null {
    const cursor = this.ctx.storage.sql.exec(
      "SELECT singleton, token, owner, expires_at FROM writer WHERE singleton = 1",
    );
    const rows = cursor.toArray();
    const row = rows[0];
    if (!row) return null;
    const tokenVal = row["token"];
    const ownerVal = row["owner"];
    if (typeof tokenVal !== "string" || typeof ownerVal !== "string") return null;
    return {
      singleton: Number(row["singleton"]),
      token: tokenVal,
      owner: ownerVal,
      expires_at: Number(row["expires_at"]),
    };
  }

  async acquire(owner: string, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<LockAcquireResult> {
    this.ensureSchema();
    const now = Date.now();
    const existing = this.currentRow();
    if (existing && existing.expires_at > now) {
      return { ok: false, owner: existing.owner, expiresAt: existing.expires_at };
    }
    const token = LeaseSchema.parse(crypto.randomUUID());
    const expiresAt = now + ttlMs;
    this.ctx.storage.sql.exec(
      `INSERT INTO writer (singleton, token, owner, expires_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET token = excluded.token, owner = excluded.owner, expires_at = excluded.expires_at`,
      token,
      owner,
      expiresAt,
    );
    return { ok: true, token, expiresAt };
  }

  async heartbeat(token: string, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<LockHeartbeatResult> {
    this.ensureSchema();
    const now = Date.now();
    const existing = this.currentRow();
    if (!existing || existing.token !== token || existing.expires_at <= now) {
      return { ok: false };
    }
    const expiresAt = now + ttlMs;
    this.ctx.storage.sql.exec(
      "UPDATE writer SET expires_at = ? WHERE singleton = 1 AND token = ?",
      expiresAt,
      token,
    );
    return { ok: true, expiresAt };
  }

  async release(token: string): Promise<{ readonly ok: boolean }> {
    this.ensureSchema();
    const existing = this.currentRow();
    if (!existing || existing.token !== token) {
      return { ok: false };
    }
    this.ctx.storage.sql.exec("DELETE FROM writer WHERE singleton = 1 AND token = ?", token);
    return { ok: true };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST") {
      return Response.json({ error: "method-not-allowed" }, { status: 405 });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid-json" }, { status: 400 });
    }
    if (url.pathname === "/acquire") {
      const parsed = AcquireBodySchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: "invalid-request" }, { status: 400 });
      const result = await this.acquire(parsed.data.owner, parsed.data.ttlMs);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }
    if (url.pathname === "/heartbeat") {
      const parsed = HeartbeatBodySchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: "invalid-request" }, { status: 400 });
      const result = await this.heartbeat(parsed.data.token, parsed.data.ttlMs);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }
    if (url.pathname === "/release") {
      const parsed = ReleaseBodySchema.safeParse(body);
      if (!parsed.success) return Response.json({ error: "invalid-request" }, { status: 400 });
      const result = await this.release(parsed.data.token);
      return Response.json(result);
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }
}

const LockAcquireResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), token: z.string(), expiresAt: z.number() }),
  z.object({ ok: z.literal(false), owner: z.string(), expiresAt: z.number() }),
]);

const LockHeartbeatResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), expiresAt: z.number() }),
  z.object({ ok: z.literal(false) }),
]);

export class WriterLockClient {
  constructor(private readonly namespace: DurableObjectNamespace) {}

  private stub(): DurableObjectStub {
    return this.namespace.get(this.namespace.idFromName(LOCK_DO_NAME));
  }

  async acquire(owner: string, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<Lease> {
    const res = await this.stub().fetch("https://writer-lock.internal/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner, ttlMs }),
    });
    if (!res.ok && res.status !== 409) {
      await res.body?.cancel();
      throw new StorageError("busy", `Writer lock acquire HTTP ${res.status}`);
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      throw new StorageError("busy", "Writer lock acquire returned non-JSON response");
    }
    const data = LockAcquireResultSchema.parse(raw);
    if (!data.ok) {
      throw new StorageError("busy", `Writer lock held by ${data.owner}`);
    }
    return LeaseSchema.parse(data.token);
  }

  async heartbeat(token: Lease, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<void> {
    const res = await this.stub().fetch("https://writer-lock.internal/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, ttlMs }),
    });
    if (!res.ok && res.status !== 409) {
      await res.body?.cancel();
      throw new StorageError("busy", `Writer lock heartbeat HTTP ${res.status}`);
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      throw new StorageError("busy", "Writer lock heartbeat returned non-JSON response");
    }
    const data = LockHeartbeatResultSchema.parse(raw);
    if (!data.ok) {
      throw new StorageError("lease-lost", "Writer lease expired or lost");
    }
  }

  async release(token: Lease): Promise<void> {
    const res = await this.stub().fetch("https://writer-lock.internal/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    await res.body?.cancel();
  }
}

const JobKindSchema = z.enum(["daily", "publish", "reports", "backup", "recover"]);
export const JobSchema = z
  .object({
    key: z.string(),
    kind: JobKindSchema,
    status: z.enum(["running", "succeeded", "retryable", "failed"]),
    attempt: z.number().int(),
    lease: LeaseSchema,
    started_at: z.number(),
    finished_at: z.number().nullable(),
    error: z.string().nullable(),
    result: z.string().nullable(),
  })
  .readonly();
export type Job = z.infer<typeof JobSchema>;

const JobInputSchema = z
  .strictObject({
    key: z.string().min(1).max(240),
    kind: JobKindSchema,
  })
  .readonly();

const OutcomeSchema = z
  .discriminatedUnion("status", [
    z.strictObject({ status: z.literal("succeeded"), result: z.string().max(10_000) }),
    z.strictObject({ status: z.literal("retryable"), error: z.string().min(1).max(2000) }),
    z.strictObject({ status: z.literal("failed"), error: z.string().min(1).max(2000) }),
  ])
  .readonly();
export type JobOutcome = z.infer<typeof OutcomeSchema>;

const RevisionRowSchema = z.object({ revision: HashSchema, r2_key: z.string() });
const ArticleIndexRowSchema = z.object({
  id: ArticleIdSchema,
  slug: SlugSchema,
  revision: HashSchema,
  r2_key: z.string(),
  published_at: TimestampSchema,
});

const ApprovedSummarySchema = z
  .strictObject({
    id: ArticleIdSchema,
    slug: SlugSchema,
    revision: HashSchema,
    publishedAt: TimestampSchema,
    title: z.string(),
    tags: z.array(z.string()).readonly(),
    sourceIds: z.array(SourceIdSchema).readonly(),
  })
  .readonly();
export type ApprovedArticleSummary = z.infer<typeof ApprovedSummarySchema>;

const ApprovedSummaryShardSchema = z.record(z.string(), ApprovedSummarySchema);

function summaryShardKey(publishedAt: string): string {
  const year = /^\d{4}/.exec(publishedAt)?.[0] ?? "other";
  return `${APPROVED_INDEX_KEY_PREFIX}${year}`;
}

function summarizeArticle(article: Article, revision: Hash): ApprovedArticleSummary {
  return {
    id: article.id,
    slug: article.slug,
    revision,
    publishedAt: article.publishedAt,
    title: article.title,
    tags: [...article.tags],
    sourceIds: article.sources.map((s) => s.sourceId),
  };
}

function assertNever(value: never): never {
  throw new StorageError("invalid-transition", `Unknown variant: ${String(value)}`);
}

export class CfBlogStore {
  constructor(
    readonly db: D1Database,
    readonly media: R2Bucket,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  now(): number {
    return this.nowFn();
  }

  // --- KV Options ---

  async getKv<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const row = await this.db
      .prepare("SELECT value_json FROM kv_options WHERE key = ?")
      .bind(key)
      .first<{ value_json: string }>();
    if (!row) return null;
    return schema.parse(JSON.parse(row.value_json));
  }

  async setKv(key: string, value: unknown): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO kv_options (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(key, JSON.stringify(value), Math.floor(this.now() / 1000))
      .run();
  }

  // --- Sources ---

  async saveSource(input: unknown, signal?: AbortSignal): Promise<Source> {
    const source = SourceInputSchema.parse(input);
    const contentHash = await sha256Hex(source.content);
    const id = SourceIdSchema.parse(await sha256Hex(`${source.url}\n${contentHash}`));
    const existing = await this.getSource(id, signal);
    if (existing) return existing;
    const snapshot = SourceSchema.parse({ ...source, id, contentHash });
    const r2Key = `data/sources/${id}.json`;
    await withR2Retry(
      () =>
        this.media.put(r2Key, JSON.stringify(snapshot), {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
        }),
      signal,
    );
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO sources (id, url, content_hash, title, fetched_at, published_at, r2_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, source.url, contentHash, source.title, source.fetchedAt, source.publishedAt, r2Key)
      .run();
    return snapshot;
  }

  async getSource(id: SourceId, signal?: AbortSignal): Promise<Source | null> {
    const row = await this.db
      .prepare("SELECT id, r2_key FROM sources WHERE id = ?")
      .bind(id)
      .first<{ id: string; r2_key: string }>();
    if (!row) return null;
    const raw = await withR2Retry(async () => {
      const obj = await this.media.get(row.r2_key);
      if (!obj) throw new StorageError("missing", `Source snapshot missing in R2: ${row.r2_key}`);
      return obj.text();
    }, signal);
    const source = SourceSchema.parse(JSON.parse(raw));
    const computedContentHash = await sha256Hex(source.content);
    const computedId = SourceIdSchema.parse(
      await sha256Hex(`${source.url}\n${source.contentHash}`),
    );
    if (source.id !== id || computedContentHash !== source.contentHash || computedId !== id) {
      throw new StorageError("provenance", "Source snapshot integrity failed");
    }
    return source;
  }

  async listSources(signal?: AbortSignal): Promise<readonly Source[]> {
    const result = await this.db
      .prepare("SELECT id FROM sources ORDER BY fetched_at DESC, id")
      .all<{ id: string }>();
    return mapWithConcurrency(
      result.results,
      R2_CONCURRENCY,
      async (row) => {
        const id = SourceIdSchema.parse(row.id);
        const source = await this.getSource(id, signal);
        if (!source) throw new StorageError("missing", "Source disappeared");
        return source;
      },
      signal,
    );
  }

  // --- Drafts & Approved Articles ---

  async saveDraft(input: unknown, signal?: AbortSignal): Promise<Article> {
    const article = ArticleSchema.parse(input);
    const document = JSON.stringify(article);
    const revision = await sha256Hex(document);
    const r2Key = `data/drafts/${revision}.json`;
    await withR2Retry(
      () =>
        this.media.put(r2Key, document, {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
        }),
      signal,
    );
    await this.db
      .prepare(
        `INSERT INTO drafts (article_id, revision, r2_key, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET revision = excluded.revision, r2_key = excluded.r2_key, updated_at = excluded.updated_at`,
      )
      .bind(article.id, revision, r2Key, article.updatedAt)
      .run();
    return article;
  }

  async getDraft(id: ArticleId, signal?: AbortSignal): Promise<Article | null> {
    const row = await this.db
      .prepare("SELECT revision, r2_key FROM drafts WHERE article_id = ?")
      .bind(id)
      .first();
    if (!row) return null;
    const { revision, r2_key } = RevisionRowSchema.parse(row);
    return this.readArticleFromR2(r2_key, revision, signal);
  }

  async approve(input: unknown, signal?: AbortSignal): Promise<Article> {
    const article = ArticleSchema.parse(input);
    await this.checkProvenance(article, signal);
    const previous = await this.getArticle(article.id, signal);
    if (
      previous &&
      (previous.slug !== article.slug ||
        previous.publishedAt !== article.publishedAt ||
        Date.parse(previous.updatedAt) > Date.parse(article.updatedAt))
    ) {
      throw new StorageError(
        "conflict",
        "An update must preserve its URL and original publication date",
      );
    }
    const bodyHash = await sha256Hex(article.markdown);
    const collision = await this.db
      .prepare("SELECT id FROM articles WHERE (slug = ? OR body_hash = ?) AND id != ?")
      .bind(article.slug, bodyHash, article.id)
      .first<{ id: string }>();
    if (collision) {
      throw new StorageError("conflict", "Duplicate slug or article body");
    }
    const document = JSON.stringify(article);
    const revision = await sha256Hex(document);
    const r2Key = `data/approved/${revision}.json`;
    await withR2Retry(
      () =>
        this.media.put(r2Key, document, {
          httpMetadata: { contentType: "application/json; charset=utf-8" },
        }),
      signal,
    );
    await this.db
      .prepare(
        `INSERT INTO articles (id, slug, revision, body_hash, wp_post_id, published_at, updated_at, r2_key)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           revision = excluded.revision,
           body_hash = excluded.body_hash,
           updated_at = excluded.updated_at,
           r2_key = excluded.r2_key`,
      )
      .bind(
        article.id,
        article.slug,
        revision,
        bodyHash,
        article.publishedAt,
        article.updatedAt,
        r2Key,
      )
      .run();
    await this.upsertApprovedSummary(article, revision).catch(() => undefined);
    return article;
  }

  private async upsertApprovedSummary(article: Article, revision: Hash): Promise<void> {
    const key = summaryShardKey(article.publishedAt);
    const existingRow = await this.db
      .prepare("SELECT value_json FROM kv_options WHERE key = ?")
      .bind(key)
      .first<{ value_json: string }>();
    const shard: Record<string, ApprovedArticleSummary> = {};
    if (existingRow) {
      try {
        const parsed = ApprovedSummaryShardSchema.safeParse(JSON.parse(existingRow.value_json));
        if (parsed.success) Object.assign(shard, parsed.data);
      } catch {
        // Rebuilt lazily on next listApprovedSummaries call.
      }
    }
    shard[article.id] = summarizeArticle(article, revision);
    await this.setKv(key, shard);
  }

  private async checkProvenance(article: Article, signal?: AbortSignal): Promise<void> {
    if (Date.parse(article.updatedAt) > this.now() + CLOCK_SKEW_TOLERANCE_MS) {
      throw new StorageError("provenance", "Article dates cannot be in the future");
    }
    if (/<\/?[a-z][^>]*>|<!--|!\[|(?:javascript|data|vbscript)\s*:/i.test(article.markdown)) {
      throw new StorageError(
        "unsafe-content",
        "Raw HTML, images and unsafe URL schemes are forbidden",
      );
    }
    const citations = new Map<SourceId, Source>();
    for (const citation of article.sources) {
      const source = await this.getSource(citation.sourceId, signal);
      if (
        !source ||
        source.url !== citation.url ||
        source.contentHash !== citation.contentHash ||
        source.title !== citation.title ||
        source.fetchedAt !== citation.fetchedAt ||
        citations.has(source.id)
      ) {
        throw new StorageError("provenance", "Citation does not match a unique stored source");
      }
      citations.set(source.id, source);
    }
    const evidenced = new Set<SourceId>();
    for (const evidence of article.evidence) {
      const source = citations.get(evidence.sourceId);
      if (!source || !source.content.includes(evidence.quote)) {
        throw new StorageError("provenance", "Evidence must quote a cited snapshot verbatim");
      }
      evidenced.add(evidence.sourceId);
    }
    if (evidenced.size !== citations.size) {
      throw new StorageError("provenance", "Every citation needs evidence");
    }
  }

  private async readArticleFromR2(
    r2Key: string,
    revision: string,
    signal?: AbortSignal,
  ): Promise<Article> {
    const raw = await withR2Retry(async () => {
      const obj = await this.media.get(r2Key);
      if (!obj) throw new StorageError("missing", `Article revision is absent: ${r2Key}`);
      return obj.text();
    }, signal);
    if ((await sha256Hex(raw)) !== revision) {
      throw new StorageError("provenance", "Article revision integrity failed");
    }
    return ArticleSchema.parse(JSON.parse(raw));
  }

  async getArticle(id: ArticleId, signal?: AbortSignal): Promise<Article | null> {
    const row = await this.db
      .prepare("SELECT revision, r2_key FROM articles WHERE id = ?")
      .bind(id)
      .first();
    if (!row) return null;
    const { revision, r2_key } = RevisionRowSchema.parse(row);
    return this.readArticleFromR2(r2_key, revision, signal);
  }

  async countApprovedInRange(fromIso: string, toIso: string): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM articles WHERE published_at >= ? AND published_at < ?",
      )
      .bind(fromIso, toIso)
      .first<{ count: number }>();
    return row?.count ?? 0;
  }

  async listApproved(
    options: {
      readonly since?: string;
      readonly until?: string;
      readonly untilExclusive?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<readonly Article[]> {
    const conditions: string[] = [];
    const binds: string[] = [];
    if (options.since !== undefined) {
      conditions.push("published_at >= ?");
      binds.push(options.since);
    }
    if (options.until !== undefined) {
      conditions.push("published_at <= ?");
      binds.push(options.until);
    }
    if (options.untilExclusive !== undefined) {
      conditions.push("published_at < ?");
      binds.push(options.untilExclusive);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")} ` : "";
    const stmt = this.db.prepare(
      `SELECT revision, r2_key FROM articles ${where}ORDER BY published_at DESC, id`,
    );
    const result = binds.length > 0 ? await stmt.bind(...binds).all() : await stmt.all();
    return mapWithConcurrency(
      result.results,
      R2_CONCURRENCY,
      async (row) => {
        const { revision, r2_key } = RevisionRowSchema.parse(row);
        return this.readArticleFromR2(r2_key, revision, options.signal);
      },
      options.signal,
    );
  }

  /**
   * Year-sharded incremental metadata index over approved articles stored in D1 `kv_options`.
   * Reads R2 only for unindexed or changed revisions, keeping steady-state R2 calls at 0.
   */
  async listApprovedSummaries(signal?: AbortSignal): Promise<readonly ApprovedArticleSummary[]> {
    const [articleRowsRes, shardRowsRes] = await Promise.all([
      this.db
        .prepare(
          "SELECT id, slug, revision, r2_key, published_at FROM articles ORDER BY published_at DESC, id",
        )
        .all(),
      this.db
        .prepare("SELECT key, value_json FROM kv_options WHERE key LIKE ?")
        .bind(`${APPROVED_INDEX_KEY_PREFIX}%`)
        .all<{ key: string; value_json: string }>(),
    ]);

    const rows = articleRowsRes.results.map((r) => ArticleIndexRowSchema.parse(r));
    const shards = new Map<string, Record<string, ApprovedArticleSummary>>();
    for (const shardRow of shardRowsRes.results) {
      if (!shardRow.key.startsWith(APPROVED_INDEX_KEY_PREFIX)) continue;
      try {
        const parsed = ApprovedSummaryShardSchema.safeParse(JSON.parse(shardRow.value_json));
        if (parsed.success) {
          shards.set(shardRow.key, { ...parsed.data });
        }
      } catch {
        // Corrupted shard will be rebuilt from R2 below.
      }
    }

    const expectedByShard = new Map<string, Set<string>>();
    const missing: z.infer<typeof ArticleIndexRowSchema>[] = [];
    for (const row of rows) {
      const shardKey = summaryShardKey(row.published_at);
      let expected = expectedByShard.get(shardKey);
      if (!expected) {
        expected = new Set<string>();
        expectedByShard.set(shardKey, expected);
      }
      expected.add(row.id);

      const cached = shards.get(shardKey)?.[row.id];
      if (!cached || cached.revision !== row.revision) {
        missing.push(row);
      }
    }

    const dirtyShards = new Set<string>();
    if (missing.length > 0) {
      const fetched = await mapWithConcurrency(
        missing,
        R2_CONCURRENCY,
        async (row) => {
          const article = await this.readArticleFromR2(row.r2_key, row.revision, signal);
          return {
            shardKey: summaryShardKey(row.published_at),
            summary: summarizeArticle(article, row.revision),
          };
        },
        signal,
      );
      for (const { shardKey, summary } of fetched) {
        let shard = shards.get(shardKey);
        if (!shard) {
          shard = {};
          shards.set(shardKey, shard);
        }
        shard[summary.id] = summary;
        dirtyShards.add(shardKey);
      }
    }

    const emptyShardsToDelete: string[] = [];
    for (const [shardKey, shard] of shards) {
      const expected = expectedByShard.get(shardKey);
      for (const cachedId of Object.keys(shard)) {
        if (!expected?.has(cachedId)) {
          delete shard[cachedId];
          dirtyShards.add(shardKey);
        }
      }
      if (Object.keys(shard).length === 0) {
        dirtyShards.delete(shardKey);
        emptyShardsToDelete.push(shardKey);
      }
    }

    for (const shardKey of dirtyShards) {
      const shard = shards.get(shardKey);
      if (shard) await this.setKv(shardKey, shard);
    }
    for (const shardKey of emptyShardsToDelete) {
      await this.db.prepare("DELETE FROM kv_options WHERE key = ?").bind(shardKey).run();
    }

    return rows.map((row) => {
      const summary = shards.get(summaryShardKey(row.published_at))?.[row.id];
      if (!summary) {
        throw new StorageError("missing", `Approved article summary missing: ${row.id}`);
      }
      return summary;
    });
  }

  async recordArticlePostId(id: ArticleId, postId: number): Promise<void> {
    await this.db.prepare("UPDATE articles SET wp_post_id = ? WHERE id = ?").bind(postId, id).run();
  }

  async getArticlePostId(id: ArticleId): Promise<number | null> {
    const row = await this.db
      .prepare("SELECT wp_post_id FROM articles WHERE id = ?")
      .bind(id)
      .first<{ wp_post_id: number | null }>();
    if (row?.wp_post_id) return row.wp_post_id;
    const job = await this.getJob(`wordpress-post:${id}`);
    if (job?.status === "succeeded" && job.result) {
      const parsed = Number(job.result);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return null;
  }

  // --- Jobs ---

  async getJob(key: string): Promise<Job | null> {
    const row = await this.db.prepare("SELECT * FROM jobs WHERE key = ?").bind(key).first();
    return row ? JobSchema.parse(row) : null;
  }

  async claimJob(lease: Lease, input: z.infer<typeof JobInputSchema>): Promise<Job> {
    const job = JobInputSchema.parse(input);
    const previous = await this.getJob(job.key);
    if (previous && previous.kind !== job.kind) {
      throw new StorageError("conflict", "Job key belongs to another kind");
    }
    if (previous) {
      switch (previous.status) {
        case "succeeded":
          return previous;
        case "running":
          if (previous.lease === lease) break;
          throw new StorageError("busy", "Job is already running");
        case "failed":
          throw new StorageError(
            "invalid-transition",
            "Permanent failure requires a new operator job key",
          );
        case "retryable":
          break;
        default:
          return assertNever(previous.status);
      }
    }
    await this.db
      .prepare(
        `INSERT INTO jobs (key, kind, status, attempt, lease, started_at, finished_at, error, result)
         VALUES (?, ?, 'running', 1, ?, ?, NULL, NULL, NULL)
         ON CONFLICT(key) DO UPDATE SET
           status = 'running',
           attempt = jobs.attempt + 1,
           lease = excluded.lease,
           started_at = excluded.started_at,
           finished_at = NULL,
           error = NULL,
           result = NULL`,
      )
      .bind(job.key, job.kind, lease, this.now())
      .run();
    const claimed = await this.getJob(job.key);
    if (!claimed) throw new StorageError("missing", "Claimed job disappeared");
    return claimed;
  }

  async finishJob(lease: Lease, key: string, input: JobOutcome): Promise<Job> {
    const outcome = OutcomeSchema.parse(input);
    const job = await this.getJob(key);
    if (!job || job.lease !== lease) {
      throw new StorageError("invalid-transition", "Only the owning running job can finish");
    }
    switch (job.status) {
      case "running":
        break;
      case "succeeded":
      case "retryable":
      case "failed":
        throw new StorageError("invalid-transition", "Only the owning running job can finish");
      default:
        return assertNever(job.status);
    }
    let result: string | null = null;
    let error: string | null = null;
    switch (outcome.status) {
      case "succeeded":
        result = outcome.result;
        break;
      case "retryable":
      case "failed":
        error = outcome.error;
        break;
      default:
        return assertNever(outcome);
    }
    await this.db
      .prepare("UPDATE jobs SET status = ?, finished_at = ?, error = ?, result = ? WHERE key = ?")
      .bind(outcome.status, this.now(), error, result, key)
      .run();
    const finished = await this.getJob(key);
    if (!finished) throw new StorageError("missing", "Finished job disappeared");
    return finished;
  }

  /** Atomically record an idempotent publish flag (`trend:*`, `trend-pick:*`, `trend-rejected:*`). */
  async recordFlag(lease: Lease, key: string, result: string): Promise<void> {
    const parsedKey = JobInputSchema.parse({ key, kind: "publish" }).key;
    const parsedResult = z.string().max(10_000).parse(result);
    const previous = await this.getJob(parsedKey);
    if (previous) {
      if (previous.kind !== "publish") {
        throw new StorageError("conflict", "Job key belongs to another kind");
      }
      if (previous.status === "succeeded") return;
    }
    const now = this.now();
    await this.db
      .prepare(
        `INSERT INTO jobs (key, kind, status, attempt, lease, started_at, finished_at, error, result)
         VALUES (?, 'publish', 'succeeded', 1, ?, ?, ?, NULL, ?)
         ON CONFLICT(key) DO UPDATE SET
           status = 'succeeded',
           attempt = jobs.attempt + 1,
           lease = excluded.lease,
           finished_at = excluded.finished_at,
           error = NULL,
           result = excluded.result
         WHERE jobs.status != 'succeeded'`,
      )
      .bind(parsedKey, lease, now, now, parsedResult)
      .run();
  }

  async recoverJobs(lease: Lease): Promise<void> {
    await this.db
      .prepare(
        `UPDATE jobs
         SET status = 'retryable',
             finished_at = ?,
             error = 'Interrupted worker; resume using the same idempotency key'
         WHERE status = 'running' AND lease != ?`,
      )
      .bind(this.now(), lease)
      .run();
  }

  // --- Direct D1 Publishing (replaces WordPress REST) ---

  async publishPostToD1(
    lease: Lease,
    article: Article,
    body: PostBody,
  ): Promise<{ readonly postId: number; readonly updated: boolean }> {
    const key = `wordpress-post:${article.id}`;
    const mapping = await this.claimJob(lease, { key, kind: "publish" });
    const recorded =
      mapping.status === "succeeded" && mapping.result ? Number(mapping.result) : null;
    try {
      const result = await this.upsertPostRow({
        recordedId: recorded,
        ownerArticleId: article.id,
        slug: article.slug,
        title: body.title,
        excerpt: body.excerpt,
        contentHtml: body.content,
        categorySlug: article.category,
        featuredMediaId: body.featured_media ?? null,
        publishedAt: article.publishedAt,
        modifiedAt: article.updatedAt,
        tags: article.tags,
      });
      await this.recordArticlePostId(article.id, result.postId);
      if (!recorded) {
        await this.finishJob(lease, key, { status: "succeeded", result: String(result.postId) });
      }
      return result;
    } catch (error) {
      if (!recorded) {
        await this.finishJob(lease, key, {
          status: "retryable",
          error: error instanceof Error ? error.message.slice(0, 200) : "d1-publish-failed",
        });
      }
      throw error;
    }
  }

  async publishDigestToD1(
    lease: Lease,
    day: string,
    body: PostBody,
  ): Promise<{ readonly postId: number; readonly updated: boolean }> {
    const key = `wordpress-digest:${day}`;
    const mapping = await this.claimJob(lease, { key, kind: "publish" });
    const recorded =
      mapping.status === "succeeded" && mapping.result ? Number(mapping.result) : null;
    const nowIso = new Date(this.now()).toISOString();
    try {
      const result = await this.upsertPostRow({
        recordedId: recorded,
        ownerArticleId: null,
        slug: `digest-${day}`,
        title: body.title,
        excerpt: body.excerpt,
        contentHtml: body.content,
        categorySlug: "digest",
        featuredMediaId: body.featured_media ?? null,
        publishedAt: nowIso,
        modifiedAt: nowIso,
        tags: [],
      });
      if (!recorded) {
        await this.finishJob(lease, key, { status: "succeeded", result: String(result.postId) });
      }
      return result;
    } catch (error) {
      if (!recorded) {
        await this.finishJob(lease, key, {
          status: "retryable",
          error: error instanceof Error ? error.message.slice(0, 200) : "d1-digest-publish-failed",
        });
      }
      throw error;
    }
  }

  private async upsertPostRow(input: {
    readonly recordedId: number | null;
    readonly ownerArticleId: string | null;
    readonly slug: string;
    readonly title: string;
    readonly excerpt: string;
    readonly contentHtml: string;
    readonly categorySlug: string;
    readonly featuredMediaId: number | null;
    readonly publishedAt: string;
    readonly modifiedAt: string;
    readonly tags: readonly string[];
  }): Promise<{ readonly postId: number; readonly updated: boolean }> {
    let postId = input.recordedId;
    let updated = false;

    if (postId !== null) {
      const updateRes = await this.db
        .prepare(
          `UPDATE posts
           SET title = ?, excerpt = ?, content_html = ?, category_slug = ?,
               featured_media_id = COALESCE(?, featured_media_id),
               status = 'publish', modified_at = ?
           WHERE id = ? AND post_type = 'post' AND is_managed = 0`,
        )
        .bind(
          input.title,
          input.excerpt,
          input.contentHtml,
          input.categorySlug,
          input.featuredMediaId,
          input.modifiedAt,
          postId,
        )
        .run();
      if ((updateRes.meta.changes ?? 0) === 0) {
        throw new StorageError(
          "conflict",
          `Recorded post ${postId} is missing, non-post, or managed`,
        );
      }
      updated = true;
    } else {
      // Slug recovery: adopt an existing automated non-trashed post with the same slug;
      // never overwrite managed pages, retired 410 trash slugs, or another article's post.
      const existing = await this.db
        .prepare("SELECT id, post_type, status, is_managed FROM posts WHERE slug = ?")
        .bind(input.slug)
        .first<{ id: number; post_type: string; status: string; is_managed: number }>();

      if (existing) {
        if (
          existing.post_type !== "post" ||
          existing.is_managed !== 0 ||
          existing.status === "trash"
        ) {
          throw new StorageError(
            "conflict",
            `Slug conflict with managed or trashed content: ${input.slug}`,
          );
        }
        const ownerRow = await this.db
          .prepare("SELECT id FROM articles WHERE wp_post_id = ?")
          .bind(existing.id)
          .first<{ id: string }>();
        if (ownerRow && ownerRow.id !== input.ownerArticleId) {
          throw new StorageError(
            "conflict",
            `Slug ${input.slug} is owned by another article: ${ownerRow.id}`,
          );
        }
        postId = existing.id;
        updated = true;
        const recoveryRes = await this.db
          .prepare(
            `UPDATE posts
             SET title = ?, excerpt = ?, content_html = ?, category_slug = ?,
                 featured_media_id = COALESCE(?, featured_media_id),
                 status = 'publish', modified_at = ?
             WHERE id = ? AND post_type = 'post' AND is_managed = 0 AND status != 'trash'`,
          )
          .bind(
            input.title,
            input.excerpt,
            input.contentHtml,
            input.categorySlug,
            input.featuredMediaId,
            input.modifiedAt,
            postId,
          )
          .run();
        if ((recoveryRes.meta.changes ?? 0) === 0) {
          throw new StorageError("conflict", `Slug recovery update failed for ${input.slug}`);
        }
      } else {
        const inserted = await this.db
          .prepare(
            `INSERT INTO posts
             (slug, post_type, status, title, excerpt, content_html, category_slug,
              featured_media_id, comment_status, is_managed, is_password_protected,
              published_at, modified_at)
             VALUES (?, 'post', 'publish', ?, ?, ?, ?, ?, 'closed', 0, 0, ?, ?)
             RETURNING id`,
          )
          .bind(
            input.slug,
            input.title,
            input.excerpt,
            input.contentHtml,
            input.categorySlug,
            input.featuredMediaId,
            input.publishedAt,
            input.modifiedAt,
          )
          .first<{ id: number }>();
        if (!inserted) throw new StorageError("missing", "Failed to insert post row");
        postId = inserted.id;
      }
    }

    await this.syncPostTags(postId, input.tags);
    return { postId, updated };
  }

  private async syncPostTags(postId: number, tags: readonly string[]): Promise<void> {
    await this.db.prepare("DELETE FROM post_tags WHERE post_id = ?").bind(postId).run();
    for (const rawName of new Set(tags)) {
      const name = rawName.trim();
      if (!name) continue;
      const slug = await makeTagSlug(name);
      const existing = await this.db
        .prepare("SELECT id FROM tags WHERE lower(name) = lower(?) OR slug = ?")
        .bind(name, slug)
        .first<{ id: number }>();
      let tagId = existing?.id;
      if (tagId === undefined) {
        await this.db
          .prepare("INSERT OR IGNORE INTO tags (slug, name) VALUES (?, ?)")
          .bind(slug, name)
          .run();
        const created = await this.db
          .prepare("SELECT id FROM tags WHERE lower(name) = lower(?) OR slug = ?")
          .bind(name, slug)
          .first<{ id: number }>();
        tagId = created?.id;
      }
      if (tagId !== undefined) {
        await this.db
          .prepare("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)")
          .bind(postId, tagId)
          .run();
      }
    }
  }
}

async function makeTagSlug(name: string): Promise<string> {
  const normalized = name.normalize("NFKC").trim().toLowerCase();
  const ascii = normalized
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9가-힣-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (ascii.length > 0 && ascii.length <= 80) {
    return ascii;
  }
  const hash = await sha256Hex(normalized);
  return `tag-${hash.slice(0, 12)}`;
}
