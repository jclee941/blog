import { z } from "zod";
import { ArticleIdSchema, BlogStore, StorageError, digest } from "../src/core";
import type { Lease } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { collect } from "./collect";
import { generateLongEnough, recentTags } from "./model";
import { checkPublicContent, validateArticle } from "./validate";
import { connect, publishPost } from "./wordpress";
import { rememberTrend, trendPick } from "./trends";
import { selectArticle } from "./candidates";
import { kstDay, publishDigest } from "./digest";
import { workerFailure } from "./boundary";
import { WorkerError } from "./http";
import { collectFeeds } from "./feeds";
import { publishOpenData } from "./opendata";
import { summarizeRuns } from "./alerts";
import { beginRun, readRuns, record } from "./runlog";

export const CommandSchema = z.enum([
  "daily",
  "digest",
  "publish",
  "refresh",
  "feeds",
  "opendata",
  "runs",
]);
export class PermanentJobFailure extends WorkerError {
  constructor(
    code: string,
    override readonly cause?: unknown,
  ) {
    super(code);
  }
}
// A daily key may spend this many attempts on unusable model output before it fails for good.
const MAX_OUTPUT_ATTEMPTS = 3;
const HOUR_PREFIX_LENGTH = 13;
const LEASE_POLL_MS = 1000;
const OUTPUT_FAILURES: ReadonlySet<string> = new Set([
  "article-too-short",
  "invalid-external-data",
  "invalid-model-output",
  "model-empty-response",
  "model-output-truncated",
  "model-changed-identity",
  "model-invalid-slug",
  "secret-in-output",
  "unsafe-markdown",
  "internal-metadata-in-output",
  "unsupported-link",
  "missing-citation-link",
  "unsupported-evidence",
  "section-without-evidence-link",
  "excluded-category",
]);
type Command = z.infer<typeof CommandSchema>;
type RunInput = {
  readonly command: Command;
  readonly articleId?: string;
  readonly key?: string;
  /** daily only, with an operator key: write a new post even when this period's limit is used. */
  readonly forceNew?: boolean;
  /** digest and runs: the Korean calendar day (YYYY-MM-DD) to summarize; defaults to today. */
  readonly day?: string;
};
/**
 * A scheduled command's own time limit (a trends daily counts its lease wait against it). Its Job's
 * activeDeadlineSeconds leaves SHUTDOWN_MS more to record the attempt, alert and release the lease
 * (tests/infra/config-contract.test.ts).
 */
export const RUN_BUDGET_MS = { daily: 2_700_000, feeds: 600_000, opendata: 600_000 } as const;
export const SHUTDOWN_MS = 300_000;
/** The Korean calendar day (`day`) or UTC hour (`hour`) keying a scheduled daily run. */
export function publicationPeriod(instant: Date, unit: Settings["PUBLISH_PERIOD"]): string {
  return unit === "day" ? kstDay(instant) : instant.toISOString().slice(0, HOUR_PREFIX_LENGTH);
}
/** `stop` ends the run early (the CLI aborts it on SIGTERM); the writer lease is still released. */
export async function run(input: RunInput, env: Settings, stop?: AbortSignal): Promise<string> {
  beginRun();
  const stops = stop ? [stop] : [];
  // Feed collection keeps its own database and never contends for the writer lease.
  if (input.command === "feeds") {
    return JSON.stringify(
      await collectFeeds(
        env,
        AbortSignal.any([...stops, AbortSignal.timeout(RUN_BUDGET_MS.feeds)]),
      ),
    );
  }
  // Public data blocks go from data.go.kr straight to WordPress: no store, no lease, no model.
  if (input.command === "opendata") {
    return JSON.stringify(
      await publishOpenData(
        env,
        AbortSignal.any([...stops, AbortSignal.timeout(RUN_BUDGET_MS.opendata)]),
      ),
    );
  }
  const day = z.iso.date().parse(input.day ?? kstDay(new Date()));
  // Reads the run records only: no lease, no model, no WordPress.
  if (input.command === "runs") {
    return JSON.stringify(summarizeRuns(readRuns(env.BLOG_DATA_DIR), day));
  }
  const started = Date.now();
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  const period = publicationPeriod(new Date(), env.PUBLISH_PERIOD);
  const key =
    input.key ??
    (input.command === "daily"
      ? `daily:${period}`
      : input.command === "digest"
        ? `digest:${day}`
        : `${input.command}:${input.articleId ?? crypto.randomUUID()}`);
  const lease = await acquireWhenFree(store, key, env.LEASE_WAIT_MS, stop);
  const cancellation = new AbortController();
  // The budget ends the run while its Job still has time to shut down; time spent waiting for the
  // lease counts against the run.
  const signal = AbortSignal.any([
    cancellation.signal,
    ...stops,
    ...(input.command === "daily" && env.TOPIC_MODE === "trends"
      ? [AbortSignal.timeout(Math.max(1, RUN_BUDGET_MS.daily - (Date.now() - started)))]
      : []),
  ]);
  let leaseFailure: unknown;
  const timer = setInterval(() => {
    try {
      store.heartbeat(lease);
    } catch (error) {
      leaseFailure = error;
      cancellation.abort(error);
    }
  }, 60000);
  let claimed = false;
  let attempt = 1;
  try {
    const kind = input.command === "daily" ? "daily" : "publish";
    const previousJob = store.jobs.get(key);
    if (previousJob?.kind === kind && previousJob.status === "failed") {
      throw new PermanentJobFailure("job-already-failed");
    }
    const job = store.jobs.claim(lease, { key, kind });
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
    command: switch (input.command) {
      case "daily":
      case "refresh":
      case "publish": {
        const id = ArticleIdSchema.parse(
          input.command === "daily" ? dailyId(period, input.key) : input.articleId,
        );
        const previous = store.content.getArticle(id);
        if (input.command === "refresh" && !previous) throw new WorkerError("article-not-found");
        if (input.command === "daily" && previous) {
          // Approval follows source validation and precedes WordPress. Resume publishing that
          // exact revision: a source going stale or offline cannot undo completed validation.
          checkPublicContent(previous, env);
          result = String(await publishPost(previous, wordpress));
          break;
        }
        // A trend article keeps the news sources chosen for it, on retry and on refresh.
        let trend = trendPick(store, id);
        let config =
          trend?.config ?? SourcesSchema.parse(await Bun.file(env.SOURCE_CONFIG_PATH).json());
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
            publishedInPeriod(store, period, env.PUBLISH_PERIOD) >= env.MAX_NEW_ARTICLES
          ) {
            throw new WorkerError("daily-limit-reached");
          }
          const write = async (
            found: Awaited<ReturnType<typeof collect>>,
            topic: typeof trend,
            researchBrief?: string | null,
          ) => {
            const sources = found.map((s) => store.content.saveSource(lease, s));
            const approved = store.content.listApproved();
            const used = new Set(
              approved.filter((a) => a.id !== id).flatMap((a) => a.sources.map((s) => s.sourceId)),
            );
            const eligible = sources.filter((s) => !used.has(s.id));
            if (!eligible.length) throw new WorkerError("no-new-source-revisions");
            return generateLongEnough(
              {
                id,
                sources: eligible,
                previous,
                trend: topic,
                existingTags: recentTags(approved, Date.now()),
                ...(researchBrief ? { researchBrief } : {}),
              },
              env,
              signal,
            );
          };
          if (input.command === "daily" && !trend && env.TOPIC_MODE === "trends") {
            const context = { store, lease, env, signal };
            const selected = await selectArticle(context, id, write);
            switch (selected.status) {
              case "skipped":
                result = JSON.stringify({
                  status: "skipped",
                  code: "no-eligible-trend",
                  rejected: selected.rejected,
                });
                break command;
              case "ready":
                article = selected.article;
                trend = selected.pick;
                config = selected.pick.config;
                validated = true;
                rememberTrend(context, selected.pick, id);
                record({ status: "pick", keyword: selected.pick.keyword });
                break;
              default:
                assertNever(selected);
            }
          } else {
            article = await write(await collect(config, env, signal), trend);
          }
          // A rejected draft is not persisted, so its retry makes a fresh model call.
          // A transient link-check failure says nothing about the draft: keep it.
          try {
            if (!validated) {
              await validateArticle(article, { store, config, env }, signal);
              validated = true;
            }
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
      case "digest":
        result = await publishDigest(day, wordpress);
        break;
      default:
        return assertNever(input.command);
    }
    if (leaseFailure) throw leaseFailure;
    store.jobs.finish(lease, key, { status: "succeeded", result });
    return result;
  } catch (error) {
    if (claimed && !leaseFailure) {
      const status = isRetryable(error, attempt) ? "retryable" : "failed";
      const code = failureCode(error);
      store.jobs.finish(lease, key, { status, error: code });
      // Tell the CLI to stop pod retries only after the terminal outcome is durable.
      if (status === "failed") throw new PermanentJobFailure(code, error);
    }
    throw error;
  } finally {
    clearInterval(timer);
    cancellation.abort();
    store.release(lease);
  }
}
async function acquireWhenFree(
  store: BlogStore,
  owner: string,
  waitMs: number,
  stop: AbortSignal | undefined,
): Promise<Lease> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return store.acquire(owner);
    } catch (error) {
      const left = deadline - Date.now();
      if (!(error instanceof StorageError && error.code === "busy") || left <= 0 || stop?.aborted)
        throw error;
      await Bun.sleep(Math.min(LEASE_POLL_MS, left));
    }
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
function publishedInPeriod(
  store: BlogStore,
  period: string,
  unit: Settings["PUBLISH_PERIOD"],
): number {
  return store.content
    .listApproved()
    .filter((a) => publicationPeriod(new Date(a.publishedAt), unit) === period).length;
}
function isRetryable(error: unknown, attempt: number): boolean {
  if (error instanceof WorkerError && error.transient) return true;
  const code = failureCode(error);
  return (
    code === "http-timeout-or-cancelled" ||
    code === "storage-busy" ||
    code === "storage-lease-lost" ||
    (OUTPUT_FAILURES.has(code) && attempt < MAX_OUTPUT_ATTEMPTS)
  );
}
export function failureCode(error: unknown): string {
  const failure = workerFailure(error);
  if (failure) return failure.code;
  if (error instanceof StorageError) return `storage-${error.code}`;
  if (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
    return "http-timeout-or-cancelled";
  return "worker-operational-failure";
}
function assertNever(value: never): never {
  throw new WorkerError(`unsupported-command-${String(value)}`);
}
