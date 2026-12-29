import { z } from "zod";
import type { Env } from "../types";
import { kstDay, reportOutcome, reportRuns } from "./alerts";
import { purgeEdgeCache } from "./discovery";
import { parseSettings } from "./env";
import { WorkerError } from "./http";
import type { PostBody } from "./markdown";
import { bindRunCollector, pruneRunsInD1, saveRunToD1 } from "./runlog";
import { CATEGORY_NAMES, escapeHtml, StorageError } from "./schema";
import type { Article, Lease } from "./schema";
import { CfBlogStore, WriterLockClient } from "./storage";
import { trendPick } from "./trends";

export { kstDay };

export const MIN_DIGEST_ARTICLES = 3;
const TOP_ENTRIES = 3;

type DigestEntry = {
  readonly article: Article;
  readonly link: string;
  readonly media: number;
  readonly traffic: number;
};

export function renderDigestHtml(day: string, entries: readonly DigestEntry[]): PostBody {
  const label = `${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일`;
  const link = (e: DigestEntry) =>
    `<a href="${escapeHtml(e.link)}">${escapeHtml(e.article.title)}</a>`;
  const ranked = entries
    .filter((e) => e.traffic > 0)
    .sort((a, b) => b.traffic - a.traffic)
    .slice(0, TOP_ENTRIES);
  const ranking = ranked.length
    ? `<h2>오늘 가장 많이 찾은 소식</h2>\n<ol>\n${ranked.map((e) => `<li>${link(e)}</li>`).join("\n")}\n</ol>\n`
    : "";

  const groups = new Map<Article["category"], DigestEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.article.category);
    if (list) list.push(entry);
    else groups.set(entry.article.category, [entry]);
  }
  const sections = [...groups]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([category, items]) => {
      const list = items
        .map((e) => `<li>${link(e)}<br>${escapeHtml(e.article.description)}</li>`)
        .join("\n");
      const more = `<p><a href="/category/${category}/">${CATEGORY_NAMES[category]} 글 더 보기</a></p>`;
      return `<h2>${CATEGORY_NAMES[category]}</h2>\n<ul>\n${list}\n</ul>\n${more}`;
    });

  const cover = entries
    .filter((e) => e.media > 0)
    .reduce<DigestEntry | undefined>(
      (top, e) => (!top || e.traffic > top.traffic ? e : top),
      undefined,
    );

  return {
    title: `오늘의 온도 하루 정리 - ${label}`,
    excerpt: `${label}에 실린 글 ${entries.length}편을 분야별로 모았습니다.`,
    content: `<p>${label}에 실린 글 ${entries.length}편을 분야별로 모았습니다. 놓친 소식이 있다면 제목을 눌러 이어 읽어 보세요.</p>\n${ranking}${sections.join("\n")}\n`,
    ...(cover ? { featured_media: cover.media } : {}),
  };
}

/**
 * Publishes the evening digest post when >= 3 articles exist for `day` (KST),
 * prunes old runs (>30d), and sends the evening Slack run summary.
 */
export async function publishDigest(
  env: Env,
  day = kstDay(new Date()),
  signal: AbortSignal = AbortSignal.timeout(120_000),
): Promise<{
  readonly status: "succeeded" | "skipped";
  readonly postId?: number;
  readonly code?: string;
  readonly articles?: number;
}> {
  const started = Date.now();
  const collector = bindRunCollector(signal);
  const settings = parseSettings(env);
  const store = new CfBlogStore(env.DB, env.MEDIA);
  const lock = new WriterLockClient(env.WRITER_LOCK);
  const key = `digest:${day}`;
  let lease: Lease | null = null;
  let claimed = false;

  try {
    lease = await lock.acquire(key, 120_000);

    const existingJob = await store.getJob(key);
    if (existingJob?.status === "succeeded") {
      return parseExistingDigestResult(existingJob.result ?? "");
    }

    const job = await store.claimJob(lease, { key, kind: "publish" });
    if (job.status === "succeeded") {
      return parseExistingDigestResult(job.result ?? "");
    }
    claimed = true;

    const dayStartMs = Date.parse(`${day}T00:00:00+09:00`);
    const dayStartUtc = new Date(dayStartMs).toISOString();
    const nextDayStartUtc = new Date(dayStartMs + 86_400_000).toISOString();
    const approved = await store.listApproved({
      since: dayStartUtc,
      untilExclusive: nextDayStartUtc,
      signal,
    });
    const todayArticles = approved
      .filter((a) => kstDay(a.publishedAt) === day)
      .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));

    const entries: DigestEntry[] = [];
    for (const article of todayArticles) {
      signal.throwIfAborted();
      const postId = await store.getArticlePostId(article.id);
      if (postId === null) continue;
      const postRow = await env.DB.prepare(
        "SELECT slug, featured_media_id FROM posts WHERE id = ? AND status = 'publish' AND post_type = 'post'",
      )
        .bind(postId)
        .first<{ slug: string; featured_media_id: number | null }>();
      if (!postRow) continue;
      const pick = await trendPick(store, article.id);
      entries.push({
        article,
        link: `/${postRow.slug}/`,
        media: postRow.featured_media_id ?? 0,
        traffic: pick?.traffic ?? 0,
      });
    }

    if (entries.length < MIN_DIGEST_ARTICLES) {
      const skipped = {
        status: "skipped" as const,
        code: "too-few-articles",
        articles: entries.length,
      };
      await store.finishJob(lease, key, { status: "succeeded", result: JSON.stringify(skipped) });
      await saveRunToD1(env.DB, {
        at: new Date().toISOString(),
        command: "digest",
        status: "skipped",
        code: "too-few-articles",
        ms: Date.now() - started,
        events: collector.events(),
      });
      await finalizeDigestEvening(env, day, settings, signal);
      await reportOutcome(env.DB, "digest", { ok: true }, settings);
      return skipped;
    }

    const digestBody = renderDigestHtml(day, entries);
    const { postId } = await store.publishDigestToD1(lease, day, digestBody);
    await store.finishJob(lease, key, { status: "succeeded", result: String(postId) });

    if (env.STAGING_MODE !== "true") {
      const siteUrl = env.SITE_URL.replace(/\/$/, "");
      await purgeEdgeCache([
        `${siteUrl}/digest-${day}/`,
        `${siteUrl}/category/digest/`,
        `${siteUrl}/category/digest/feed/`,
      ]);
    }

    await saveRunToD1(env.DB, {
      at: new Date().toISOString(),
      command: "digest",
      status: "succeeded",
      post: postId,
      ms: Date.now() - started,
      events: collector.events(),
    });
    await finalizeDigestEvening(env, day, settings, signal);
    await reportOutcome(env.DB, "digest", { ok: true }, settings);
    return { status: "succeeded", postId, articles: entries.length };
  } catch (error) {
    const code =
      error instanceof WorkerError
        ? error.code
        : error instanceof StorageError
          ? `storage-${error.code}`
          : "digest-failed";
    if (claimed && lease) {
      await store
        .finishJob(lease, key, { status: "retryable", error: code })
        .catch(() => undefined);
    }
    await saveRunToD1(env.DB, {
      at: new Date().toISOString(),
      command: "digest",
      status: "failed",
      code,
      ms: Date.now() - started,
      events: collector.events(),
    }).catch(() => undefined);
    await reportOutcome(env.DB, "digest", { ok: false, code }, settings).catch(() => undefined);
    throw error;
  } finally {
    if (lease) {
      await lock.release(lease).catch(() => undefined);
    }
  }
}

async function finalizeDigestEvening(
  env: Env,
  day: string,
  settings: ReturnType<typeof parseSettings>,
  signal?: AbortSignal,
): Promise<void> {
  await pruneRunsInD1(env.DB).catch(() => undefined);
  await reportRuns(env.DB, day, settings, signal).catch((error) => {
    console.error(
      "Evening run summary failed:",
      error instanceof Error ? error.message : String(error),
    );
  });
}

const DigestSkipSchema = z.object({
  status: z.literal("skipped"),
  code: z.string().optional(),
  articles: z.number().optional(),
});

function parseExistingDigestResult(raw: string): {
  readonly status: "succeeded" | "skipped";
  readonly postId?: number;
  readonly code?: string;
  readonly articles?: number;
} {
  const num = Number(raw);
  if (Number.isInteger(num) && num > 0) {
    return { status: "succeeded", postId: num };
  }
  try {
    const parsed = DigestSkipSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return {
        status: "skipped",
        ...(parsed.data.code ? { code: parsed.data.code } : {}),
        ...(typeof parsed.data.articles === "number" ? { articles: parsed.data.articles } : {}),
      };
    }
  } catch {
    // ignore
  }
  return { status: "skipped" };
}
