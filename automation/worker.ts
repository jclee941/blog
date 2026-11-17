import { z } from "zod";
import { ArticleIdSchema, BlogStore, SlugSchema, StorageError, digest } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { collect } from "./collect";
import { generateLongEnough } from "./model";
import { checkPublicContent, validateArticle } from "./validate";
import { connect, publishPost, publishedPost } from "./wordpress";
import { chooseTopics, rejectTrend, rememberTrend, trendPick } from "./trends";
import { WorkerError } from "./http";

export const CommandSchema = z.enum(["daily", "publish", "refresh", "migrate-existing"]);
// A daily key may spend this many attempts on unusable model output before it fails for good.
const MAX_OUTPUT_ATTEMPTS = 3;
const PERIOD_LENGTH = { day: 10, hour: 13 } as const;
const OUTPUT_FAILURES: ReadonlySet<string> = new Set([
  "article-too-short",
  "invalid-external-data",
  "model-empty-response",
  "model-changed-identity",
  "model-invalid-slug",
  "secret-in-output",
  "unsafe-markdown",
  "internal-metadata-in-output",
  "unsupported-link",
  "missing-citation-link",
  "unsupported-evidence",
  "section-without-evidence-link",
]);
export type Command = z.infer<typeof CommandSchema>;
export type RunInput = {
  readonly command: Command;
  readonly articleId?: string;
  readonly key?: string;
  /** daily only, with an operator key: write a new post even when this period's limit is used. */
  readonly forceNew?: boolean;
  /** migrate-existing only: WordPress slug for an article whose stored slug is not reader-friendly. */
  readonly slug?: string;
};
export async function run(input: RunInput, env: Settings): Promise<string> {
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  const period = new Date().toISOString().slice(0, PERIOD_LENGTH[env.PUBLISH_PERIOD]);
  const key =
    input.key ??
    (input.command === "daily"
      ? `daily:${period}`
      : `${input.command}:${input.articleId ?? crypto.randomUUID()}`);
  const lease = store.acquire(key);
  const cancellation = new AbortController();
  // Leave five minutes for the Job to shut down before its 3000-second deadline.
  const signal =
    input.command === "daily" && env.TOPIC_MODE === "trends"
      ? AbortSignal.any([cancellation.signal, AbortSignal.timeout(2700000)])
      : cancellation.signal;
  let leaseFailure: unknown;
  const timer = setInterval(() => {
    try {
      store.heartbeat(lease);
    } catch (error) {
      leaseFailure = error;
      cancellation.abort();
    }
  }, 60000);
  let claimed = false;
  let attempt = 1;
  try {
    const job = store.jobs.claim(lease, {
      key,
      kind: input.command === "daily" ? "daily" : "publish",
    });
    if (job.status === "succeeded") return job.result ?? "";
    claimed = true;
    attempt = job.attempt;
    // Fails before any source or model call when publisher credentials are absent.
    const wordpress = {
      store,
      lease,
      call: connect(env, signal),
      env,
      signal,
    };
    let result: string;
    switch (input.command) {
      case "daily":
      case "refresh":
      case "publish": {
        const id = ArticleIdSchema.parse(
          input.command === "daily" ? dailyId(period, input.key) : input.articleId,
        );
        // A trend article keeps the news sources chosen for it, on retry and on refresh.
        let trend = trendPick(store, id);
        let config =
          trend?.config ?? SourcesSchema.parse(await Bun.file(env.SOURCE_CONFIG_PATH).json());
        const previous = store.content.getArticle(id);
        if (input.command === "refresh" && !previous) throw new WorkerError("article-not-found");
        // A refresh needs its own durable draft identity: the original article's
        // older draft cannot stand in for generation that failed before saving.
        const draftId =
          input.command === "refresh" ? ArticleIdSchema.parse(`refresh-${digest(key)}`) : id;
        const draft = store.content.getDraft(draftId);
        let validated = false;
        let article = draft ? { ...draft, id } : input.command === "refresh" ? null : previous;
        if (!article && (input.command === "refresh" || input.command === "daily")) {
          if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
          if (!previous && env.MAX_NEW_ARTICLES === 0) {
            throw new WorkerError("new-articles-disabled");
          }
          // The scheduled key already allows one run per period; an operator key must not add a
          // second post unless the operator says so.
          if (
            !previous &&
            input.command === "daily" &&
            input.key !== undefined &&
            !input.forceNew &&
            publishedInPeriod(store, period) >= env.MAX_NEW_ARTICLES
          ) {
            throw new WorkerError("daily-limit-reached");
          }
          const write = async (found: Awaited<ReturnType<typeof collect>>, topic: typeof trend) => {
            const sources = found.map((s) => store.content.saveSource(lease, s));
            const used = new Set(
              store.content
                .listApproved()
                .filter((a) => a.id !== id)
                .flatMap((a) => a.sources.map((s) => s.sourceId)),
            );
            const eligible = sources.filter((s) => !used.has(s.id));
            if (!eligible.length) throw new WorkerError("no-new-source-revisions");
            return generateLongEnough(
              { id, sources: eligible, previous, trend: topic },
              env,
              signal,
            );
          };
          if (input.command === "daily" && !trend && env.TOPIC_MODE === "trends") {
            const context = { store, lease, env, signal };
            // A trend whose article stays short or unlinked is rejected; try the next trend.
            // The rejections are reported, so a skipped hour says why it published nothing.
            const rejected: { keyword: string; code: string }[] = [];
            for await (const chosen of chooseTopics(context, id)) {
              try {
                article = await write(chosen.sources, chosen.pick);
              } catch (error) {
                if (
                  !(error instanceof WorkerError) ||
                  ![
                    "article-too-short",
                    "section-without-evidence-link",
                    "no-new-source-revisions",
                  ].includes(error.code)
                )
                  throw error;
                rejectTrend(context, chosen.pick.keyword, id);
                rejected.push({ keyword: chosen.pick.keyword, code: error.code });
                continue;
              }
              trend = chosen.pick;
              config = chosen.pick.config;
              rememberTrend(context, chosen.pick, id);
              break;
            }
            if (!article) {
              result = JSON.stringify({ status: "skipped", code: "no-eligible-trend", rejected });
              break;
            }
          } else {
            article = await write(await collect(config, env, signal), trend);
          }
          // A rejected draft is not persisted, so its retry makes a fresh model call.
          // A transient link-check failure says nothing about the draft: keep it.
          try {
            await validateArticle(article, { store, config, env }, signal);
            validated = true;
          } catch (error) {
            if (error instanceof WorkerError && error.transient) {
              store.content.saveDraft(lease, { ...article, id: draftId });
            }
            throw error;
          }
          store.content.saveDraft(lease, { ...article, id: draftId });
        }
        if (!article) throw new WorkerError("draft-not-found");
        if (input.command === "refresh") store.content.saveDraft(lease, article);
        if (!validated) await validateArticle(article, { store, config, env }, signal);
        if (leaseFailure) throw leaseFailure;
        store.content.approve(lease, article);
        result = String(await publishPost(article, wordpress));
        break;
      }
      case "migrate-existing": {
        // Publishes approved articles that have no recorded post; recorded ones are left alone.
        const id = input.articleId === undefined ? null : ArticleIdSchema.parse(input.articleId);
        const slug = input.slug === undefined ? undefined : SlugSchema.parse(input.slug);
        const articles = id ? [store.content.getArticle(id)] : store.content.listApproved();
        const published: string[] = [];
        for (const article of articles) {
          if (!article) throw new WorkerError("article-not-found");
          if (publishedPost(store, article.id) !== null) continue;
          checkPublicContent(article, env);
          published.push(`${article.id}:${await publishPost(article, wordpress, slug)}`);
        }
        result = JSON.stringify({ published, skipped: articles.length - published.length });
        break;
      }
      default:
        return assertNever(input.command);
    }
    if (leaseFailure) throw leaseFailure;
    store.jobs.finish(lease, key, { status: "succeeded", result });
    return result;
  } catch (error) {
    if (claimed && !leaseFailure)
      store.jobs.finish(lease, key, {
        status: isRetryable(error, attempt) ? "retryable" : "failed",
        error: failureCode(error),
      });
    throw error;
  } finally {
    clearInterval(timer);
    cancellation.abort();
    store.release(lease);
  }
}
// An operator key asks for a deliberate new run, so it gets its own article instead of
// resuming the period's scheduled article. Hyphens keep hourly ids inside ArticleIdSchema.
function dailyId(period: string, operatorKey: string | undefined): string {
  const timestamp = period.replace("T", "-");
  return operatorKey === undefined
    ? `daily-${timestamp}`
    : `daily-${timestamp}-${digest(operatorKey).slice(0, 12)}`;
}
function publishedInPeriod(store: BlogStore, period: string): number {
  return store.content.listApproved().filter((a) => a.publishedAt.startsWith(period)).length;
}
function isRetryable(error: unknown, attempt: number): boolean {
  if (error instanceof WorkerError && error.transient) return true;
  return OUTPUT_FAILURES.has(failureCode(error)) && attempt < MAX_OUTPUT_ATTEMPTS;
}
export function failureCode(error: unknown): string {
  if (error instanceof WorkerError) return error.code;
  if (error instanceof StorageError) return `storage-${error.code}`;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "invalid-external-data";
  return "worker-operational-failure";
}
function assertNever(value: never): never {
  throw new WorkerError(`unsupported-command-${String(value)}`);
}
