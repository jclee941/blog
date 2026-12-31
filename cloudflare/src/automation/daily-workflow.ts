import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import type { Env } from "../types";
import { kstDay, reportOutcome } from "./alerts";
import { pingIndexNow, purgeEdgeCache, submitGscSitemap } from "./discovery";
import { parseSettings } from "./env";
import type { WorkerSettings } from "./env";
import { localFailure, WorkerError, workerFailure } from "./http";
import { generateArticleImages } from "./images";
import type { ArticleImages } from "./markdown";
import { renderPostHtml } from "./markdown";
import { generateLongEnough, recentTags } from "./model";
import { bindRunCollector, record, saveRunToD1 } from "./runlog";
import type { RunEvent } from "./runlog";
import {
  ArticleIdSchema,
  ArticleSchema,
  LeaseSchema,
  sha256Hex,
  SourceSchema,
  StorageError,
  UNINDEXED_CATEGORIES,
} from "./schema";
import type { Article, ArticleId, Lease, Source } from "./schema";
import { CfBlogStore, isTransientStorageError, WriterLockClient } from "./storage";
import { emitDefectWebhook } from "./t3-defect-webhook";
import type { T3DefectFinding } from "./t3-defect-webhook";
import {
  prepareAndEnrichCandidate,
  rejectTrend,
  rememberTrend,
  screenTopicCandidates,
  sharedFailureCodes,
} from "./trends";
import type { TopicCandidate, TrendPick } from "./trends";
import { checkPublicContent, validateArticle } from "./validate";

export interface DailyWorkflowParams {
  readonly dryRun?: boolean;
  readonly forceNew?: boolean;
  readonly key?: string;
}

export const LEASE_TTL_MS = 1_800_000;
const MAX_OUTPUT_ATTEMPTS = 3;
const HUB_MIN_POSTS = 5;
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

function publicationPeriod(instant: Date, unit: WorkerSettings["PUBLISH_PERIOD"]): string {
  return unit === "day" ? kstDay(instant) : instant.toISOString().slice(0, 13);
}

function periodBoundsUtc(
  period: string,
  unit: WorkerSettings["PUBLISH_PERIOD"],
): { readonly fromIso: string; readonly toIso: string } {
  if (unit === "day") {
    const startMs = Date.parse(`${period}T00:00:00+09:00`);
    return {
      fromIso: new Date(startMs).toISOString(),
      toIso: new Date(startMs + 86_400_000).toISOString(),
    };
  }
  const startMs = Date.parse(`${period}:00:00.000Z`);
  return {
    fromIso: new Date(startMs).toISOString(),
    toIso: new Date(startMs + 3_600_000).toISOString(),
  };
}

async function computeDailyId(period: string, operatorKey?: string): Promise<ArticleId> {
  const timestamp = period.replace("T", "-");
  if (operatorKey === undefined) {
    return ArticleIdSchema.parse(`daily-${timestamp}`);
  }
  const hash = await sha256Hex(operatorKey);
  return ArticleIdSchema.parse(`daily-${timestamp}-${hash.slice(0, 12)}`);
}

const WORKER_ERROR_CODE_RE = /^(?:WorkerError:\s*)?([a-z0-9][a-z0-9-]{1,63})(?:\s+\([\s\S]*\))?$/;
const STORAGE_ERROR_CODE_RE =
  /^(?:StorageError:\s*)?(busy|lease-lost|conflict|missing|invalid-transition|provenance|unsafe-content):/;

export function classifyFailureCode(error: unknown): string {
  const failure = workerFailure(error);
  if (failure) return failure.code;
  if (error instanceof StorageError) return `storage-${error.code}`;
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return "http-timeout-or-cancelled";
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      error.name === "WorkflowTimeoutError" ||
      message.startsWith("TimeoutError:") ||
      message.startsWith("AbortError:") ||
      message.startsWith("WorkflowTimeoutError:")
    ) {
      return "http-timeout-or-cancelled";
    }
    if (
      error.name === "WorkerError" ||
      error.name === "NonRetryableError" ||
      message.startsWith("WorkerError:")
    ) {
      const match = WORKER_ERROR_CODE_RE.exec(message);
      if (match?.[1]) return match[1];
    }
    if (error.name === "StorageError" || message.startsWith("StorageError:")) {
      const match = STORAGE_ERROR_CODE_RE.exec(message);
      if (match?.[1]) return `storage-${match[1]}`;
    }
    if (isTransientStorageError(error)) {
      return "storage-transient";
    }
  }
  return "worker-operational-failure";
}

export function isRetryableFailure(error: unknown, attempt: number): boolean {
  if (error instanceof WorkerError && error.transient) return true;
  const code = classifyFailureCode(error);
  return (
    code === "http-timeout-or-cancelled" ||
    code === "http-network-or-redirect" ||
    code === "http-429" ||
    /^http-5\d\d$/.test(code) ||
    code === "all-candidates-transient" ||
    code === "remaining-candidates-transient" ||
    code === "storage-busy" ||
    code === "storage-lease-lost" ||
    code === "storage-transient" ||
    (OUTPUT_FAILURES.has(code) && attempt < MAX_OUTPUT_ATTEMPTS)
  );
}

function wrapStepError(error: unknown, attempt: number): unknown {
  if (isRetryableFailure(error, attempt) || error instanceof NonRetryableError) {
    return error;
  }
  const code = classifyFailureCode(error);
  return Object.assign(new NonRetryableError(`WorkerError: ${code}`), { code });
}

type AcquireStepOutput =
  | { readonly action: "replay"; readonly result: string; readonly lease: string }
  | {
      readonly action: "resume-publish";
      readonly lease: string;
      readonly jobKey: string;
      readonly articleJson: string;
      readonly attempt: number;
    }
  | {
      readonly action: "run";
      readonly lease: string;
      readonly jobKey: string;
      readonly articleId: string;
      readonly attempt: number;
    };

type CandidateCollectOutput =
  | {
      readonly ok: false;
      readonly transient: boolean;
      readonly code: string;
      readonly events: RunEvent[];
    }
  | {
      readonly ok: true;
      readonly pickJson: string;
      readonly sourcesJson: string;
      readonly researchBrief: string | null;
      readonly events: RunEvent[];
    };

type CandidateGenerateOutput =
  | {
      readonly ok: false;
      readonly transient: boolean;
      readonly code: string;
      readonly events: RunEvent[];
    }
  | { readonly ok: true; readonly articleJson: string; readonly events: RunEvent[] };

export class DailyArticleWorkflow extends WorkflowEntrypoint<Env, DailyWorkflowParams> {
  override async run(
    event: Readonly<WorkflowEvent<DailyWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<Record<string, unknown>> {
    const startedAt =
      event.timestamp instanceof Date && Number.isFinite(event.timestamp.getTime())
        ? event.timestamp.getTime()
        : Date.now();
    const dryRun = Boolean(event.payload?.dryRun);
    const forceNew = Boolean(event.payload?.forceNew);
    const operatorKey = event.payload?.key?.trim() || undefined;
    const settings = parseSettings(this.env);
    const lock = new WriterLockClient(this.env.WRITER_LOCK);
    const store = new CfBlogStore(this.env.DB, this.env.MEDIA);

    let acquiredLease: Lease | null = null;
    let claimedJobKey: string | null = null;
    let currentAttempt = 1;
    let runFinished = false;
    const aggregatedEvents: RunEvent[] = [];

    try {
      const acquired = await step.do(
        "acquire-lock",
        {
          retries: { limit: 3, delay: "15 seconds", backoff: "linear" },
          timeout: "2 minutes",
        },
        async (): Promise<AcquireStepOutput> => {
          const stepSignal = AbortSignal.timeout(100_000);
          bindRunCollector(stepSignal);
          const period = publicationPeriod(new Date(), settings.PUBLISH_PERIOD);
          const jobKey = operatorKey ?? `daily:${period}`;
          const lease = await lock.acquire(jobKey, LEASE_TTL_MS);
          let claimedInStep = false;
          let stepAttempt = 1;

          try {
            if (dryRun) {
              const articleId = await computeDailyId(
                period,
                operatorKey ?? `dryrun-${event.instanceId}`,
              );
              return { action: "run", lease, jobKey, articleId, attempt: 1 };
            }

            await store.recoverJobs(lease);
            const previousJob = await store.getJob(jobKey);
            if (previousJob?.kind === "daily" && previousJob.status === "failed") {
              throw new WorkerError("job-already-failed");
            }
            const job = await store.claimJob(lease, { key: jobKey, kind: "daily" });
            if (job.status === "succeeded") {
              return { action: "replay", result: job.result ?? "", lease };
            }
            claimedInStep = true;
            stepAttempt = job.attempt;

            const articleId = await computeDailyId(period, operatorKey);
            const previous = await store.getArticle(articleId, stepSignal);
            if (previous) {
              checkPublicContent(previous, settings);
              return {
                action: "resume-publish",
                lease,
                jobKey,
                articleJson: JSON.stringify(previous),
                attempt: job.attempt,
              };
            }

            if (!settings.LLM_API_KEY) throw new WorkerError("model-not-configured");
            if (settings.MAX_NEW_ARTICLES === 0) throw new WorkerError("new-articles-disabled");

            if (operatorKey !== undefined && !forceNew) {
              const { fromIso, toIso } = periodBoundsUtc(period, settings.PUBLISH_PERIOD);
              const countInPeriod = await store.countApprovedInRange(fromIso, toIso);
              if (countInPeriod >= settings.MAX_NEW_ARTICLES) {
                throw new WorkerError("daily-limit-reached");
              }
            }

            return { action: "run", lease, jobKey, articleId, attempt: job.attempt };
          } catch (error) {
            if (claimedInStep && !dryRun) {
              const code = classifyFailureCode(error);
              const retryable = isRetryableFailure(error, stepAttempt);
              await store
                .finishJob(lease, jobKey, {
                  status: retryable ? "retryable" : "failed",
                  error: code,
                })
                .catch(() => undefined);
            }
            await lock.release(lease).catch(() => undefined);
            throw wrapStepError(error, stepAttempt);
          }
        },
      );

      acquiredLease = LeaseSchema.parse(acquired.lease);
      if (acquired.action === "replay") {
        runFinished = true;
        return { status: "replayed", result: acquired.result };
      }

      claimedJobKey = dryRun ? null : acquired.jobKey;
      currentAttempt = acquired.attempt;

      let chosenArticle: Article | null = null;
      let chosenPick: TrendPick | null = null;
      let updating = false;

      if (acquired.action === "resume-publish") {
        chosenArticle = ArticleSchema.parse(JSON.parse(acquired.articleJson));
        updating = true;
      } else {
        const articleId = ArticleIdSchema.parse(acquired.articleId);
        const leaseForSteps = acquiredLease;

        const screened = await step.do(
          "screen-topics",
          {
            retries: { limit: 1, delay: "10 seconds" },
            timeout: "3 minutes",
          },
          async () => {
            const signal = AbortSignal.timeout(150_000);
            const collector = bindRunCollector(signal);
            await lock.heartbeat(leaseForSteps, LEASE_TTL_MS);
            try {
              const result = await screenTopicCandidates(
                {
                  store,
                  lease: leaseForSteps,
                  settings,
                  bucket: this.env.MEDIA,
                  signal,
                },
                articleId,
              );
              return {
                candidatesJson: JSON.stringify(result.candidates),
                phaseFailed: result.phaseFailed,
                events: [...collector.events()],
              };
            } catch (error) {
              throw wrapStepError(error, currentAttempt);
            }
          },
        );
        aggregatedEvents.push(...screened.events);

        const parsedCandidates: unknown = JSON.parse(screened.candidatesJson);
        const candidates = z
          .array(z.custom<TopicCandidate>((v) => typeof v === "object" && v !== null))
          .parse(parsedCandidates);
        const rejected: { keyword: string; code: string }[] = [];
        let transientCount = 0;

        for (let idx = 0; idx < candidates.length; idx++) {
          const candidate = candidates[idx];
          if (!candidate) continue;

          const collected = await step.do(
            `collect-and-research-${idx}`,
            {
              retries: { limit: 1, delay: "5 seconds" },
              timeout: "15 minutes",
            },
            async (): Promise<CandidateCollectOutput> => {
              const signal = AbortSignal.timeout(840_000);
              const collector = bindRunCollector(signal);
              await lock.heartbeat(leaseForSteps, LEASE_TTL_MS);
              let researching = false;
              try {
                const enriched = await prepareAndEnrichCandidate(candidate, {
                  store,
                  settings,
                  bucket: this.env.MEDIA,
                  signal,
                  onDeepResearchStart: () => {
                    researching = true;
                  },
                });
                if (!enriched) {
                  record(
                    {
                      status: "warning",
                      code: "candidate-rejected",
                      articleId,
                      keyword: candidate.keyword,
                      cause: "insufficient-sources",
                    },
                    collector,
                  );
                  return {
                    ok: false,
                    transient: false,
                    code: "insufficient-sources",
                    events: [...collector.events()],
                  };
                }
                const savedSources: Source[] = [];
                for (const raw of enriched.sources) {
                  savedSources.push(await store.saveSource(raw, signal));
                }
                const approvedSummaries = await store.listApprovedSummaries(signal);
                const used = new Set(
                  approvedSummaries.filter((a) => a.id !== articleId).flatMap((a) => a.sourceIds),
                );
                const eligible = savedSources.filter((s) => !used.has(s.id));
                if (!eligible.length) {
                  record(
                    {
                      status: "warning",
                      code: "candidate-rejected",
                      articleId,
                      keyword: candidate.keyword,
                      cause: "no-new-source-revisions",
                    },
                    collector,
                  );
                  if (!dryRun) {
                    await rejectTrend(
                      { store, lease: leaseForSteps },
                      candidate.keyword,
                      articleId,
                    );
                  }
                  return {
                    ok: false,
                    transient: false,
                    code: "no-new-source-revisions",
                    events: [...collector.events()],
                  };
                }
                return {
                  ok: true,
                  pickJson: JSON.stringify(enriched.pick),
                  sourcesJson: JSON.stringify(eligible),
                  researchBrief: enriched.researchBrief,
                  events: [...collector.events()],
                };
              } catch (error) {
                try {
                  const failure = localFailure(error, signal, sharedFailureCodes(researching));
                  record(
                    {
                      status: "warning",
                      code: "candidate-rejected",
                      articleId,
                      keyword: candidate.keyword,
                      cause: failure.code,
                    },
                    collector,
                  );
                  if (!failure.transient && !dryRun) {
                    await rejectTrend(
                      { store, lease: leaseForSteps },
                      candidate.keyword,
                      articleId,
                    );
                  }
                  return {
                    ok: false,
                    transient: failure.transient,
                    code: failure.code,
                    events: [...collector.events()],
                  };
                } catch (fatal) {
                  throw wrapStepError(fatal, currentAttempt);
                }
              }
            },
          );
          aggregatedEvents.push(...collected.events);

          if (!collected.ok) {
            if (collected.code !== "insufficient-sources") {
              rejected.push({ keyword: candidate.keyword, code: collected.code });
              if (collected.transient) transientCount++;
            }
            continue;
          }

          const parsedPick: unknown = JSON.parse(collected.pickJson);
          const pick = z
            .custom<TrendPick>((v) => typeof v === "object" && v !== null)
            .parse(parsedPick);
          const parsedSources: unknown = JSON.parse(collected.sourcesJson);
          const eligibleSources = z.array(SourceSchema).parse(parsedSources);

          const generated = await step.do(
            `generate-and-validate-${idx}`,
            {
              retries: { limit: 1, delay: "5 seconds" },
              timeout: "10 minutes",
            },
            async (): Promise<CandidateGenerateOutput> => {
              const signal = AbortSignal.timeout(540_000);
              const collector = bindRunCollector(signal);
              await lock.heartbeat(leaseForSteps, LEASE_TTL_MS);
              try {
                const approvedSummaries = await store.listApprovedSummaries(signal);
                const article = await generateLongEnough(
                  {
                    id: articleId,
                    sources: eligibleSources,
                    previous: null,
                    trend: { keyword: pick.keyword, traffic: pick.traffic },
                    existingTags: recentTags(approvedSummaries, Date.now()),
                    ...(collected.researchBrief ? { researchBrief: collected.researchBrief } : {}),
                  },
                  settings,
                  this.env.MEDIA,
                  signal,
                );
                await validateArticle(article, { store, config: pick.config, settings }, signal);
                if (!dryRun) {
                  await store.saveDraft(article, signal);
                }
                return {
                  ok: true,
                  articleJson: JSON.stringify(article),
                  events: [...collector.events()],
                };
              } catch (error) {
                try {
                  const failure = localFailure(error, signal, sharedFailureCodes(true));
                  const transient = failure.transient || failure.code.startsWith("http-");
                  record(
                    {
                      status: "warning",
                      code: "candidate-rejected",
                      articleId,
                      keyword: candidate.keyword,
                      cause: failure.code,
                    },
                    collector,
                  );
                  if (!transient && !dryRun) {
                    await rejectTrend(
                      { store, lease: leaseForSteps },
                      candidate.keyword,
                      articleId,
                    );
                  }
                  return {
                    ok: false,
                    transient,
                    code: failure.code,
                    events: [...collector.events()],
                  };
                } catch (fatal) {
                  throw wrapStepError(fatal, currentAttempt);
                }
              }
            },
          );
          aggregatedEvents.push(...generated.events);

          if (!generated.ok) {
            rejected.push({ keyword: candidate.keyword, code: generated.code });
            if (generated.transient) transientCount++;
            continue;
          }

          chosenArticle = ArticleSchema.parse(JSON.parse(generated.articleJson));
          chosenPick = pick;
          break;
        }

        if (!chosenArticle) {
          if (screened.phaseFailed || transientCount > 0) {
            throw new WorkerError(
              transientCount === rejected.length
                ? "all-candidates-transient"
                : "remaining-candidates-transient",
              true,
            );
          }
          const skippedResult = {
            status: "skipped",
            code: "no-eligible-trend",
            rejected,
          };
          if (!dryRun && claimedJobKey) {
            const jobKeyForSkip = claimedJobKey;
            await step.do("record-skipped", async () => {
              const current = await store.getJob(jobKeyForSkip);
              if (current?.status === "running") {
                await store.finishJob(leaseForSteps, jobKeyForSkip, {
                  status: "succeeded",
                  result: JSON.stringify(skippedResult),
                });
              }
              await saveRunToD1(this.env.DB, {
                at: new Date().toISOString(),
                command: "daily",
                status: "skipped",
                code: "no-eligible-trend",
                ms: Date.now() - startedAt,
                events: aggregatedEvents,
              });
            });
            runFinished = true;
            await step
              .do("notify-skipped", async () => {
                try {
                  await reportOutcome(this.env.DB, "daily", { ok: true }, settings);
                } finally {
                  if (rejected.length > 0) {
                    const counts = new Map<string, number>();
                    for (const item of rejected) {
                      counts.set(item.code, (counts.get(item.code) ?? 0) + 1);
                    }
                    const ranked = [...counts.entries()].sort(([, a], [, b]) => b - a);
                    const topCode = ranked[0]?.[0] ?? "no-eligible-trend";
                    const findings: T3DefectFinding[] = ranked.map(([cause, count]) => ({
                      scope: "daily",
                      stage: "candidate-selection",
                      code: cause,
                      detail: `후보 탈락 원인 ${cause} (${count}건)`,
                      count,
                    }));
                    await emitDefectWebhook(this.env.DB, settings, {
                      source: "content_qa",
                      severity: "warning",
                      command: "daily",
                      code: topCode,
                      defectKey: `daily:candidate-rejected:${topCode}`,
                      summary: `정기 발행 후보 전체 탈락 ${rejected.length}건 (대표 원인: ${topCode})`,
                      findings,
                    });
                  }
                }
              })
              .catch((err) => {
                console.error(
                  "notify-skipped warning:",
                  err instanceof Error ? err.message : String(err),
                );
              });
          } else {
            runFinished = true;
          }
          return skippedResult;
        }
      }

      const finalArticle = chosenArticle;
      const finalPick = chosenPick;
      const leaseForPublish = acquiredLease;

      const imageStep = await step.do(
        "generate-images",
        {
          retries: { limit: 1, delay: "5 seconds" },
          timeout: "5 minutes",
        },
        async (): Promise<{
          readonly images: ArticleImages | null;
          readonly events: RunEvent[];
        }> => {
          if (dryRun) return { images: null, events: [] };
          const signal = AbortSignal.timeout(270_000);
          const collector = bindRunCollector(signal);
          await lock.heartbeat(leaseForPublish, LEASE_TTL_MS);
          const generated = await generateArticleImages(finalArticle, {
            env: this.env,
            settings,
            signal,
            updating,
          });
          return { images: generated ?? null, events: [...collector.events()] };
        },
      );
      aggregatedEvents.push(...imageStep.events);
      const images = imageStep.images;

      if (dryRun) {
        runFinished = true;
        return {
          status: "dry-run",
          keyword: finalPick?.keyword ?? null,
          slug: finalArticle.slug,
          title: finalArticle.title,
          category: finalArticle.category,
          tags: finalArticle.tags,
          sources: finalArticle.sources.length,
        };
      }

      const published = await step.do(
        "publish-and-finish",
        {
          retries: { limit: 2, delay: "10 seconds" },
          timeout: "2 minutes",
        },
        async () => {
          const signal = AbortSignal.timeout(100_000);
          await lock.heartbeat(leaseForPublish, LEASE_TTL_MS);
          await store.approve(finalArticle, signal);
          const body = renderPostHtml(finalArticle, images ?? undefined);
          const { postId } = await store.publishPostToD1(leaseForPublish, finalArticle, body);

          const finalEvents: RunEvent[] = [...aggregatedEvents];
          if (finalPick) {
            await rememberTrend({ store, lease: leaseForPublish }, finalPick, finalArticle.id);
            finalEvents.push({ status: "pick", keyword: finalPick.keyword });
          }

          if (claimedJobKey) {
            const current = await store.getJob(claimedJobKey);
            if (current?.status === "running") {
              await store.finishJob(leaseForPublish, claimedJobKey, {
                status: "succeeded",
                result: String(postId),
              });
            }
          }

          await saveRunToD1(this.env.DB, {
            at: new Date().toISOString(),
            command: "daily",
            status: "succeeded",
            post: postId,
            ms: Math.max(0, Date.now() - startedAt),
            events: finalEvents,
          });

          return {
            status: "succeeded" as const,
            postId,
            slug: finalArticle.slug,
            title: finalArticle.title,
            category: finalArticle.category,
          };
        },
      );

      // Publishing and job completion are durable; post-publish notifications are non-fatal.
      runFinished = true;

      await step
        .do(
          "notify-after-publish",
          {
            retries: { limit: 1, delay: "10 seconds" },
            timeout: "1 minute",
          },
          async () => {
            if (this.env.STAGING_MODE !== "true") {
              const siteUrl = this.env.SITE_URL.replace(/\/$/, "");
              const postUrl = `${siteUrl}/${finalArticle.slug}/`;
              const categoryUrl = `${siteUrl}/category/${finalArticle.category}/`;
              const hubUrls = await findHubTagUrls(this.env.DB, published.postId, siteUrl);
              const purgeUrls = [
                `${siteUrl}/`,
                categoryUrl,
                postUrl,
                ...hubUrls,
                `${siteUrl}/wp-sitemap.xml`,
                `${siteUrl}/sitemap.xml`,
                `${siteUrl}/feed/`,
              ];
              await purgeEdgeCache(purgeUrls);
              if (!UNINDEXED_CATEGORIES.has(finalArticle.category)) {
                const notifySignal = AbortSignal.timeout(20_000);
                bindRunCollector(notifySignal);
                await pingIndexNow(
                  this.env,
                  [postUrl, categoryUrl, ...hubUrls],
                  true,
                  `post:${published.postId}`,
                  notifySignal,
                );
                await submitGscSitemap(this.env, "/wp-sitemap.xml", notifySignal);
              }
            }
            try {
              await reportOutcome(this.env.DB, "daily", { ok: true }, settings);
            } finally {
              const imageFailureEvents = aggregatedEvents.filter(
                (ev) =>
                  ev.status === "warning" &&
                  (ev.code === "article-image-lookup-failed" ||
                    ev.code === "article-image-generation-failed" ||
                    ev.code === "article-image-upload-failed"),
              );
              if (imageFailureEvents.length > 0) {
                const first = imageFailureEvents[0];
                const topCode = first?.cause ?? first?.code ?? "article-image-failed";
                const findings: T3DefectFinding[] = imageFailureEvents.map((ev) => ({
                  scope: ev.role ?? "unknown",
                  stage: ev.code ?? "image",
                  code: ev.cause ?? ev.code ?? "unknown",
                  detail: `${finalArticle.slug} · ${ev.role ?? "unknown"} ${ev.code ?? "image"} (${ev.cause ?? "unknown"})`,
                }));
                await emitDefectWebhook(this.env.DB, settings, {
                  source: "content_qa",
                  severity: "warning",
                  command: "daily",
                  code: topCode,
                  defectKey: `daily:image:${topCode}`,
                  summary: `기사 이미지 처리 실패 ${imageFailureEvents.length}건 (${finalArticle.slug}, ${topCode})`,
                  findings,
                });
              }
            }
          },
        )
        .catch((err) => {
          console.error(
            "notify-after-publish warning:",
            err instanceof Error ? err.message : String(err),
          );
        });

      return published;
    } catch (error) {
      const code = classifyFailureCode(error);
      if (!dryRun && !runFinished) {
        const leaseForFail = acquiredLease;
        const jobKeyForFail = claimedJobKey;
        const retryable = isRetryableFailure(error, currentAttempt);
        await step
          .do("record-failure", async () => {
            if (leaseForFail && jobKeyForFail) {
              await store
                .finishJob(leaseForFail, jobKeyForFail, {
                  status: retryable ? "retryable" : "failed",
                  error: code,
                })
                .catch(() => undefined);
            }
            await saveRunToD1(this.env.DB, {
              at: new Date().toISOString(),
              command: "daily",
              status: "failed",
              code,
              ms: Math.max(0, Date.now() - startedAt),
              events: aggregatedEvents,
            }).catch(() => undefined);
            await reportOutcome(this.env.DB, "daily", { ok: false, code }, settings).catch(
              () => undefined,
            );
          })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      if (acquiredLease) {
        const leaseToRelease = acquiredLease;
        await step
          .do("release-lock", async () => {
            await lock.release(leaseToRelease);
          })
          .catch(() => undefined);
      }
    }
  }
}

async function findHubTagUrls(
  db: D1Database,
  postId: number,
  siteUrl: string,
): Promise<readonly string[]> {
  const excluded = [...UNINDEXED_CATEGORIES];
  const placeholders = excluded.map(() => "?").join(", ");
  const result = await db
    .prepare(
      `SELECT t.slug
       FROM post_tags pt
       JOIN tags t ON t.id = pt.tag_id
       WHERE pt.post_id = ?
         AND (
           SELECT COUNT(*)
           FROM post_tags pt2
           JOIN posts p ON p.id = pt2.post_id
           WHERE pt2.tag_id = t.id
             AND p.post_type = 'post'
             AND p.status = 'publish'
             AND p.is_password_protected = 0
             AND (p.category_slug IS NULL OR p.category_slug NOT IN (${placeholders}))
         ) >= ?`,
    )
    .bind(postId, ...excluded, HUB_MIN_POSTS)
    .all<{ slug: string }>();
  return result.results.map((r) => `${siteUrl}/tag/${encodeURIComponent(r.slug)}/`);
}
