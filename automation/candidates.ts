import type { Article, ArticleId } from "../src/core";
import { localFailure } from "./boundary";
import type { collect } from "./collect";
import { WorkerError } from "./http";
import { record } from "./runlog";
import { chooseTopics, rejectTrend } from "./trends";
import type { TrendContext, TrendPick } from "./trends";
import { validateArticle } from "./validate";

type Rejection = { readonly keyword: string; readonly code: string };
type WriteArticle = (
  sources: Awaited<ReturnType<typeof collect>>,
  topic: TrendPick,
  researchBrief?: string | null,
) => Promise<Article>;

// Configuration/credentials shared by every candidate. WordPress failures normally occur outside
// selection, but must propagate if preparation ever reports one.
const GLOBAL_FAILURES: ReadonlySet<string> = new Set([
  "model-not-configured",
  "wordpress-not-configured",
  "wordpress-auth-failed",
  "wordpress-forbidden",
  "new-articles-disabled",
  "daily-limit-reached",
]);
// On the shared model endpoint, 401/403 mean credentials/permissions,
// 404/405 mean endpoint configuration and 415 means our fixed JSON content type is unsupported.
// These same HTTP codes from a publisher/decoder remain local to that candidate.
const MODEL_CONFIGURATION_FAILURES: ReadonlySet<string> = new Set([
  "http-401",
  "http-403",
  "http-404",
  "http-405",
  "http-415",
]);
const MODEL_CALL_FAILURES = GLOBAL_FAILURES.union(MODEL_CONFIGURATION_FAILURES);

/** What a candidate or phase cannot route around: model configuration only from a model call. */
const shared = (modelCall: boolean) => (modelCall ? MODEL_CALL_FAILURES : GLOBAL_FAILURES);

class CandidateFailures extends WorkerError {
  constructor(
    readonly rejected: readonly Rejection[],
    allTransient: boolean,
  ) {
    super(allTransient ? "all-candidates-transient" : "remaining-candidates-transient", true);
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
  let transientCount = 0;
  let phaseFailed = false;
  const candidates = chooseTopics(context, id, (phase, error, classifying) => {
    const { code } = localFailure(error, context.signal, shared(classifying));
    phaseFailed = true;
    record({ status: "warning", code: "phase-rejected", articleId: id, phase, cause: code });
  });
  for await (const candidate of candidates) {
    let generating = false;
    try {
      const prepared = await candidate.prepare();
      if (!prepared) continue;
      generating = true;
      const chosen = await prepared.enrich();
      const article = await write(chosen.sources, chosen.pick, chosen.researchBrief);
      generating = false;
      await validateArticle(
        article,
        { store: context.store, config: chosen.pick.config, env: context.env },
        context.signal,
      );
      return { status: "ready", article, pick: chosen.pick };
    } catch (error) {
      const failure = localFailure(error, context.signal, shared(generating));
      rejected.push({ keyword: candidate.keyword, code: failure.code });
      // A later candidate may still publish, which leaves no other trace of this rejection.
      record({
        status: "warning",
        code: "candidate-rejected",
        articleId: id,
        keyword: candidate.keyword,
        cause: failure.code,
      });
      // A retry under the same key must be allowed to try transient candidates again.
      if (failure.transient || (generating && failure.code.startsWith("http-"))) transientCount++;
      else rejectTrend(context, candidate.keyword, id);
    }
  }
  // Even when some candidates were rejected permanently, another candidate may recover
  // on the next pod. The permanent rejections are already excluded from that attempt.
  if (phaseFailed || transientCount)
    throw new CandidateFailures(rejected, transientCount === rejected.length);
  return { status: "skipped", rejected };
}
