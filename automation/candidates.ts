import type { Article, ArticleId } from "../src/core";
import type { collect } from "./collect";
import { WorkerError } from "./http";
import { chooseTopics, rejectTrend } from "./trends";
import type { TrendContext, TrendPick } from "./trends";
import { validateArticle } from "./validate";

type Rejection = { readonly keyword: string; readonly code: string };
type WriteArticle = (
  sources: Awaited<ReturnType<typeof collect>>,
  topic: TrendPick,
) => Promise<Article>;

// Configuration/credentials shared by every candidate. WordPress failures normally occur outside
// selection, but must propagate if preparation ever reports one. Zod, StorageError and other
// non-WorkerError failures always propagate. An aborted shared signal always propagates its reason.
const GLOBAL_FAILURES: ReadonlySet<string> = new Set([
  "model-not-configured",
  "wordpress-not-configured",
  "wordpress-auth-failed",
  "wordpress-forbidden",
  "new-articles-disabled",
  "daily-limit-reached",
]);
// Only generation uses the shared model endpoint: 401/403 mean credentials/permissions,
// 404/405 mean endpoint configuration and 415 means our fixed JSON content type is unsupported.
// These same HTTP codes from a publisher/decoder remain local to that candidate.
const MODEL_CONFIGURATION_FAILURES: ReadonlySet<string> = new Set([
  "http-401",
  "http-403",
  "http-404",
  "http-405",
  "http-415",
]);

export class CandidateFailures extends WorkerError {
  constructor(readonly rejected: readonly Rejection[]) {
    super("all-candidates-transient", true);
  }
}

type Selection =
  | { readonly status: "ready"; readonly article: Article; readonly pick: TrendPick }
  | { readonly status: "skipped"; readonly rejected: readonly Rejection[] };

export async function selectArticle(
  context: TrendContext,
  id: ArticleId,
  write: WriteArticle,
): Promise<Selection> {
  const rejected: Rejection[] = [];
  let allTransient = true;
  for await (const candidate of chooseTopics(context, id)) {
    let generating = false;
    try {
      const chosen = await candidate.prepare();
      if (!chosen) continue;
      generating = true;
      const article = await write(chosen.sources, chosen.pick);
      generating = false;
      await validateArticle(
        article,
        { store: context.store, config: chosen.pick.config, env: context.env },
        context.signal,
      );
      return { status: "ready", article, pick: chosen.pick };
    } catch (error) {
      context.signal.throwIfAborted();
      if (
        !(error instanceof WorkerError) ||
        GLOBAL_FAILURES.has(error.code) ||
        (generating && MODEL_CONFIGURATION_FAILURES.has(error.code))
      )
        throw error;
      rejected.push({ keyword: candidate.keyword, code: error.code });
      allTransient &&= error.transient;
      // A retry under the same key must be allowed to try transient candidates again.
      if (!error.transient) rejectTrend(context, candidate.keyword, id);
    }
  }
  if (rejected.length && allTransient) throw new CandidateFailures(rejected);
  return { status: "skipped", rejected };
}
