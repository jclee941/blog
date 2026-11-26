import { z } from "zod";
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

function localFailure(error: unknown, signal: AbortSignal, modelCall: boolean): WorkerError {
  signal.throwIfAborted();
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return new WorkerError("invalid-external-data");
  if (
    !(error instanceof WorkerError) ||
    GLOBAL_FAILURES.has(error.code) ||
    (modelCall && MODEL_CONFIGURATION_FAILURES.has(error.code))
  )
    throw error;
  return error;
}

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
    const { code } = localFailure(error, context.signal, classifying);
    phaseFailed = true;
    console.warn(
      JSON.stringify({
        status: "warning",
        code: "phase-rejected",
        articleId: id,
        phase,
        cause: code,
      }),
    );
  });
  for await (const candidate of candidates) {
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
      const failure = localFailure(error, context.signal, generating);
      rejected.push({ keyword: candidate.keyword, code: failure.code });
      // A later candidate may still publish, which leaves no other trace of this rejection.
      console.warn(
        JSON.stringify({
          status: "warning",
          code: "candidate-rejected",
          articleId: id,
          keyword: candidate.keyword,
          cause: failure.code,
        }),
      );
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
