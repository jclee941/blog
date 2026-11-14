import { z } from "zod";
import { ArticleIdSchema, BlogStore, StorageError, digest } from "../src/core";
import type { Lease, ReleaseId } from "../src/core";
import { SourcesSchema } from "./config";
import type { Settings } from "./config";
import { collect } from "./collect";
import { generate } from "./model";
import { validateArticle } from "./validate";
import { buildIdentity, buildSite, releaseIdentity } from "./build";
import { ingestReports } from "./reports";
import { WorkerError } from "./http";

export const CommandSchema = z.enum([
  "daily",
  "publish",
  "refresh",
  "reports",
  "backup",
  "recover",
  "rebuild",
]);
// A daily key may spend this many attempts on unusable model output before it fails for good.
const MAX_OUTPUT_ATTEMPTS = 3;
const OUTPUT_FAILURES: ReadonlySet<string> = new Set([
  "invalid-external-data",
  "model-empty-response",
  "model-changed-identity",
  "secret-in-output",
  "unsafe-markdown",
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
};
export async function run(input: RunInput, env: Settings): Promise<string> {
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  const day = new Date().toISOString().slice(0, 10);
  const key =
    input.key ??
    (input.command === "daily" || input.command === "reports"
      ? `${input.command}:${day}`
      : `${input.command}:${input.articleId ?? crypto.randomUUID()}`);
  const lease = store.acquire(key);
  const cancellation = new AbortController();
  let leaseFailure: unknown;
  const timer = setInterval(() => {
    try {
      store.heartbeat(lease);
    } catch (error) {
      leaseFailure = error;
      cancellation.abort();
    }
  }, 60000);
  const kind =
    input.command === "refresh" || input.command === "rebuild" ? "publish" : input.command;
  let claimed = false;
  let attempt = 1;
  try {
    const job = store.jobs.claim(lease, { key, kind });
    if (job.status === "succeeded") return job.result ?? "";
    claimed = true;
    attempt = job.attempt;
    let result: string;
    switch (input.command) {
      case "daily":
      case "refresh":
      case "publish": {
        const config = SourcesSchema.parse(await Bun.file(env.SOURCE_CONFIG_PATH).json());
        const id = ArticleIdSchema.parse(
          input.command === "daily" ? `daily-${day}` : input.articleId,
        );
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
          const fetched = await collect(config, env, cancellation.signal);
          const sources = fetched.map((s) => store.content.saveSource(lease, s));
          const used = new Set(
            store.content
              .listApproved()
              .filter((a) => a.id !== id)
              .flatMap((a) => a.sources.map((s) => s.sourceId)),
          );
          const eligible = sources.filter((s) => !used.has(s.id));
          if (!eligible.length) throw new WorkerError("no-new-source-revisions");
          article = await generate(
            {
              id,
              sources: eligible,
              previous,
            },
            env,
            cancellation.signal,
          );
          // A rejected draft is not persisted, so its retry makes a fresh model call.
          // A transient link-check failure says nothing about the draft: keep it.
          try {
            await validateArticle(article, { store, config, env }, cancellation.signal);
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
        if (!validated) await validateArticle(article, { store, config, env }, cancellation.signal);
        if (leaseFailure) throw leaseFailure;
        store.content.approve(lease, article);
        result = await publishRelease(store, lease, cancellation.signal);
        break;
      }
      case "rebuild": {
        // Deploy/config changes: same approved articles, current code and env. No model or source calls.
        const active = store.releases.active();
        const current = await buildIdentity();
        if (active && (await releaseIdentity(env.BLOG_DATA_DIR, active.id)) === current) {
          result = active.id;
          break;
        }
        result = await publishRelease(store, lease, cancellation.signal);
        break;
      }
      case "reports":
        result = await ingestReports({ store, lease }, env, cancellation.signal);
        break;
      case "backup":
        result = store.backup(lease);
        break;
      case "recover":
        result = store.releases.recover(lease)?.id ?? "initial-site";
        break;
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
async function publishRelease(
  store: BlogStore,
  lease: Lease,
  signal: AbortSignal,
): Promise<ReleaseId> {
  const build = store.releases.begin(lease);
  await buildSite(build, signal);
  store.releases.prepare(lease, build.id);
  store.releases.promote(lease, build.id);
  return build.id;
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
