import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { Env } from "../types";
import {
  ArticleSchema,
  HashSchema,
  LeaseSchema,
  SourceIdSchema,
  SourceInputSchema,
  SourceSchema,
  StorageError,
  sha256Hex,
} from "./schema";
import type { Article, ArticleId, Lease, Source, SourceId } from "./schema";
import type { PostBody } from "./markdown";

const DEFAULT_LEASE_TTL_MS = 180_000;
const LOCK_DO_NAME = "writer-lock-singleton";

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
    const data = LockAcquireResultSchema.parse(await res.json());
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
    const data = LockHeartbeatResultSchema.parse(await res.json());
    if (!data.ok) {
      throw new StorageError("lease-lost", "Writer lease expired or lost");
    }
  }

  async release(token: Lease): Promise<void> {
    await this.stub().fetch("https://writer-lock.internal/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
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

  async saveSource(input: unknown): Promise<Source> {
    const source = SourceInputSchema.parse(input);
    const contentHash = await sha256Hex(source.content);
    const id = SourceIdSchema.parse(await sha256Hex(`${source.url}\n${contentHash}`));
    const existing = await this.getSource(id);
    if (existing) return existing;
    const snapshot = SourceSchema.parse({ ...source, id, contentHash });
    const r2Key = `data/sources/${id}.json`;
    await this.media.put(r2Key, JSON.stringify(snapshot), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO sources (id, url, content_hash, title, fetched_at, published_at, r2_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, source.url, contentHash, source.title, source.fetchedAt, source.publishedAt, r2Key)
      .run();
    return snapshot;
  }

  async getSource(id: SourceId): Promise<Source | null> {
    const row = await this.db
      .prepare("SELECT id, r2_key FROM sources WHERE id = ?")
      .bind(id)
      .first<{ id: string; r2_key: string }>();
    if (!row) return null;
    const obj = await this.media.get(row.r2_key);
    if (!obj) throw new StorageError("missing", `Source snapshot missing in R2: ${row.r2_key}`);
    const raw = await obj.text();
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

  async listSources(): Promise<readonly Source[]> {
    const result = await this.db
      .prepare("SELECT id FROM sources ORDER BY fetched_at DESC, id")
      .all<{ id: string }>();
    const sources: Source[] = [];
    for (const row of result.results) {
      const id = SourceIdSchema.parse(row.id);
      const source = await this.getSource(id);
      if (!source) throw new StorageError("missing", "Source disappeared");
      sources.push(source);
    }
    return sources;
  }

  // --- Drafts & Approved Articles ---

  async saveDraft(input: unknown): Promise<Article> {
    const article = ArticleSchema.parse(input);
    const document = JSON.stringify(article);
    const revision = await sha256Hex(document);
    const r2Key = `data/drafts/${revision}.json`;
    await this.media.put(r2Key, document, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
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

  async getDraft(id: ArticleId): Promise<Article | null> {
    const row = await this.db
      .prepare("SELECT revision, r2_key FROM drafts WHERE article_id = ?")
      .bind(id)
      .first();
    if (!row) return null;
    const { revision, r2_key } = RevisionRowSchema.parse(row);
    return this.readArticleFromR2(r2_key, revision);
  }

  async approve(input: unknown): Promise<Article> {
    const article = ArticleSchema.parse(input);
    await this.checkProvenance(article);
    const previous = await this.getArticle(article.id);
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
    await this.media.put(r2Key, document, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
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
    return article;
  }

  private async checkProvenance(article: Article): Promise<void> {
    if (Date.parse(article.updatedAt) > this.now()) {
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
      const source = await this.getSource(citation.sourceId);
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

  private async readArticleFromR2(r2Key: string, revision: string): Promise<Article> {
    const obj = await this.media.get(r2Key);
    if (!obj) throw new StorageError("missing", `Article revision is absent: ${r2Key}`);
    const raw = await obj.text();
    if ((await sha256Hex(raw)) !== revision) {
      throw new StorageError("provenance", "Article revision integrity failed");
    }
    return ArticleSchema.parse(JSON.parse(raw));
  }

  async getArticle(id: ArticleId): Promise<Article | null> {
    const row = await this.db
      .prepare("SELECT revision, r2_key FROM articles WHERE id = ?")
      .bind(id)
      .first();
    if (!row) return null;
    const { revision, r2_key } = RevisionRowSchema.parse(row);
    return this.readArticleFromR2(r2_key, revision);
  }

  async listApproved(): Promise<readonly Article[]> {
    const result = await this.db
      .prepare("SELECT revision, r2_key FROM articles ORDER BY published_at DESC, id")
      .all();
    const articles: Article[] = [];
    for (const row of result.results) {
      const { revision, r2_key } = RevisionRowSchema.parse(row);
      articles.push(await this.readArticleFromR2(r2_key, revision));
    }
    return articles;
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
        const created = await this.db
          .prepare("INSERT INTO tags (slug, name) VALUES (?, ?) RETURNING id")
          .bind(slug, name)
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
