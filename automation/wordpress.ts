import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Article, ArticleId, BlogStore, Lease } from "../src/core";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";
import { renderPost } from "./render";
import type { PostBody } from "./render";
import { articleImages } from "./images";

const IdSchema = z.number().int().positive();
const TermsSchema = z.array(z.object({ id: IdSchema, name: z.string(), slug: z.string() }));
const CreatedSchema = z.object({ id: IdSchema });
const PostSchema = z.object({ id: IdSchema, slug: z.string(), author: IdSchema });
const PostLinkSchema = z.object({
  link: HttpUrlSchema,
  featured_media: z.number().int().nonnegative().default(0),
});
const DIGEST_CATEGORY = { name: "하루 정리", slug: "digest" } as const;
export const CATEGORY_NAMES = {
  "developer-tools": "개발 도구",
  "server-operation": "서버 운영",
  automation: "자동화",
  entertainment: "연예",
  sports: "스포츠",
  economy: "경제",
  society: "사회",
  tech: "IT·과학",
  life: "생활·문화",
} as const satisfies Record<Article["category"], string>;
type CategoryTerm = { readonly name: string; readonly slug: string };
type PostFields = PostBody & {
  readonly status: "publish";
  readonly categories: readonly number[];
  readonly tags: readonly number[];
};
/** Where a post lives: its recorded-id job key, the slug to adopt or create, its creation date. */
type PostTarget = { readonly key: string; readonly slug: string; readonly date: string };
// Every status a live post can hold; trashed posts lose their slug in WordPress.
const POST_STATUSES = "publish,future,draft,pending,private";
const MAX_RESPONSE_BYTES = 5_000_000;

/** One authenticated REST call: GET without a body, POST with JSON or multipart form data. */
export type WordPressCall = (path: string, body?: unknown) => Promise<unknown>;
export type PublishContext = {
  readonly store: BlogStore;
  readonly lease: Lease;
  readonly call: WordPressCall;
  readonly env: Settings;
  readonly signal: AbortSignal;
};

/** `namespace` is the REST namespace under /wp-json: core's, or `blog/v1` for the site's own routes. */
export function connect(env: Settings, signal: AbortSignal, namespace = "wp/v2"): WordPressCall {
  if (!env.WP_USER || !env.WP_APP_PASSWORD) throw new WorkerError("wordpress-not-configured");
  const authorization = `Basic ${Buffer.from(`${env.WP_USER}:${env.WP_APP_PASSWORD}`).toString("base64")}`;
  const base = `${env.WP_BASE_URL.replace(/\/$/, "")}/wp-json/${namespace}`;
  const policy = { timeout: env.HTTP_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal };
  return async (path, body) => {
    try {
      const text = await request(
        `${base}${path}`,
        policy,
        body === undefined
          ? { headers: { Authorization: authorization } }
          : body instanceof FormData
            ? { method: "POST", headers: { Authorization: authorization }, body }
            : {
                method: "POST",
                headers: { Authorization: authorization, "Content-Type": "application/json" },
                body: JSON.stringify(body),
              },
      );
      return JSON.parse(text);
    } catch (error) {
      // 401: the credential is wrong. 403: it works but the account may not do this (for
      // example an author creating a category). Both are permanent until someone fixes WordPress.
      if (error instanceof WorkerError && error.code === "http-401")
        throw new WorkerError("wordpress-auth-failed");
      if (error instanceof WorkerError && error.code === "http-403")
        throw new WorkerError("wordpress-forbidden");
      throw error;
    }
  };
}

const postKey = (id: ArticleId) => `wordpress-post:${id}`;

/** WordPress post id recorded for an article, or null when it was never published. */
export function publishedPost(store: BlogStore, id: ArticleId): number | null {
  const job = store.jobs.get(postKey(id));
  return job?.status === "succeeded" ? IdSchema.parse(Number(job.result)) : null;
}

/**
 * Creates or updates the article's post. The post id is recorded as a succeeded job, so a
 * refresh updates the same post; an unrecorded create is found again by slug before posting.
 */
export async function publishPost(article: Article, context: PublishContext): Promise<number> {
  const { call } = context;
  const target = { key: postKey(article.id), slug: article.slug, date: article.publishedAt };
  return savePost(context, target, async (updating) => {
    const tags: number[] = [];
    for (const tag of article.tags) tags.push(await tagId(call, tag));
    return {
      ...renderPost(article, await articleImages(article, { ...context, updating })),
      status: "publish",
      categories: [
        await categoryId(call, { name: CATEGORY_NAMES[article.category], slug: article.category }),
      ],
      tags,
    };
  });
}

/** Creates or updates the digest post of one Korean calendar day (YYYY-MM-DD). */
export async function publishDigestPost(
  context: PublishContext,
  day: string,
  body: PostBody,
): Promise<number> {
  const target = {
    key: `wordpress-digest:${day}`,
    slug: `digest-${day}`,
    date: new Date().toISOString(),
  };
  return savePost(context, target, async () => ({
    ...body,
    status: "publish",
    categories: [await categoryId(context.call, DIGEST_CATEGORY)],
    tags: [],
  }));
}

/** Public link and featured image of a post, or null when the post no longer exists. */
export async function postLink(call: WordPressCall, id: number) {
  try {
    return PostLinkSchema.parse(await call(`/posts/${id}?context=edit`));
  } catch (error) {
    if (error instanceof WorkerError && error.code === "http-404") return null;
    throw error;
  }
}

async function savePost(
  context: PublishContext,
  target: PostTarget,
  build: (updating: boolean) => Promise<PostFields>,
): Promise<number> {
  const { store, lease, call } = context;
  const { key, slug } = target;
  const mapping = store.jobs.claim(lease, { key, kind: "publish" });
  const recorded = mapping.status === "succeeded" ? IdSchema.parse(Number(mapping.result)) : null;
  try {
    let existing: z.infer<typeof PostSchema> | undefined;
    if (!recorded) {
      const me = CreatedSchema.parse(await call("/users/me")).id;
      [existing] = z
        .array(PostSchema)
        .parse(
          await call(
            `/posts?context=edit&status=${POST_STATUSES}&slug=${encodeURIComponent(slug)}`,
          ),
        );
      if (existing && existing.author !== me) throw new WorkerError("wordpress-slug-conflict");
    }
    const fields = await build(recorded !== null || existing !== undefined);
    if (recorded) {
      CreatedSchema.parse(await call(`/posts/${recorded}`, fields));
      return recorded;
    }
    const id = existing
      ? CreatedSchema.parse(await call(`/posts/${existing.id}`, fields)).id
      : CreatedSchema.parse(
          await call("/posts", { ...fields, slug, date_gmt: target.date.slice(0, 19) }),
        ).id;
    store.jobs.finish(lease, key, { status: "succeeded", result: String(id) });
    return id;
  } catch (error) {
    // The mapping is bookkeeping, never a terminal state: the caller's job owns the outcome.
    if (!recorded) {
      store.jobs.finish(lease, key, {
        status: "retryable",
        error: error instanceof WorkerError ? error.code : "wordpress-publish-failed",
      });
    }
    throw error;
  }
}

async function categoryId(call: WordPressCall, category: CategoryTerm): Promise<number> {
  const { name, slug } = category;
  const match = TermsSchema.parse(await call("/categories?per_page=100")).find(
    (term) => term.slug === slug || decode(term.name) === name,
  );
  return match?.id ?? CreatedSchema.parse(await call("/categories", { name, slug })).id;
}

async function tagId(call: WordPressCall, name: string): Promise<number> {
  const wanted = name.toLowerCase();
  const match = TermsSchema.parse(
    await call(`/tags?per_page=100&search=${encodeURIComponent(name)}`),
  ).find((term) => decode(term.name).toLowerCase() === wanted);
  return match?.id ?? CreatedSchema.parse(await call("/tags", { name })).id;
}

/** WordPress returns term names HTML-escaped. */
function decode(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&amp;", "&");
}
