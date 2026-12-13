import { z } from "zod";
import { CommandSchema, failureCode, PermanentJobFailure, run } from "./worker";
import { settings, type Settings } from "./config";
import { WorkerError } from "./http";
import { reportOutcome, reportRuns, type Outcome } from "./alerts";
import { kstDay } from "./digest";
import { servedModels } from "./model";
import { pruneRuns, runEvents, saveRun } from "./runlog";

function operationalDiagnostic(error: unknown): string {
  const cause = error instanceof PermanentJobFailure ? error.cause : error;
  if (!(cause instanceof Error)) return "Non-Error thrown";
  const env = process.env;
  // Short values ("hour", "true", ports) are not secrets and would garble the message.
  const values = Object.values(env).filter(
    (value): value is string => value !== undefined && value.length >= 8,
  );
  const { WP_USER, WP_APP_PASSWORD, LLM_API_KEY } = env;
  if (WP_USER && WP_APP_PASSWORD) {
    values.push(Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString("base64"));
  }
  for (const value of [WP_USER, WP_APP_PASSWORD, LLM_API_KEY]) {
    if (value) values.push(new URLSearchParams({ value }).toString().slice("value=".length));
  }
  const patterns = [...new Set(values)]
    .sort((a, b) => b.length - a.length)
    .map((value) => RegExp.escape(value));
  const redacted = (text: string) =>
    patterns.length ? text.replace(new RegExp(patterns.join("|"), "g"), "[redacted]") : text;
  return `${redacted(cause.name)}: ${redacted(cause.message)}`.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * Every pod of a Job starts with the same environment, so a missing or invalid setting fails each
 * retry alike: a permanent failure that names the keys, never their values.
 */
function configuration(): Settings {
  try {
    return settings();
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const keys = [...new Set(error.issues.map(({ path }) => path.join(".")))].join(", ");
    const code = "invalid-configuration";
    throw new PermanentJobFailure(code, new WorkerError(code, false, keys));
  }
}

async function alert(env: Settings, name: string, outcome: Outcome) {
  try {
    await reportOutcome(name, outcome, env);
  } catch (error) {
    console.error(`Alert not sent: ${failureCode(error)}`);
  }
}

/**
 * A run can publish while the gateway refuses LLM_MODEL (a renamed id answers 400) because a
 * fallback model writes instead. That outage is reported once, with the ids served now; null
 * when the primary model was not asked or only timed out.
 */
async function primaryModel(env: Settings): Promise<Outcome | null> {
  const asked = runEvents().filter(
    (event) =>
      event.status === "timing" && event.call?.includes(".md") && !event.call.includes("@"),
  );
  const refused = asked.find(
    ({ outcome = "" }) =>
      /^http-4\d\d$/.test(outcome) && !["http-408", "http-429"].includes(outcome),
  );
  if (!refused) return asked.some((event) => event.outcome === "ok") ? { ok: true } : null;
  let served: string;
  try {
    served = (await servedModels(env, AbortSignal.timeout(20_000))).join(", ");
  } catch (error) {
    served = `목록 조회 실패(${failureCode(error)})`;
  }
  return {
    ok: false,
    code: `primary-model-${refused.outcome}`,
    detail:
      `LLM_MODEL=${env.LLM_MODEL} 요청이 거절되어 보조 모델이 글을 썼습니다. 제공 중인 모델: ${served}`.slice(
        0,
        900,
      ),
  };
}

/**
 * What follows a finished run. Only the scheduled commands alert and leave a record; publish and
 * refresh are run by an operator who sees the result.
 */
async function settle(outcome: Outcome, result?: string) {
  if (!env) return;
  if (command === "daily") {
    try {
      saveRun(env.BLOG_DATA_DIR, {
        at: new Date(began).toISOString(),
        command,
        ms: Date.now() - began,
        ...(outcome.ok
          ? { status: result?.startsWith('{"status":"skipped"') ? "skipped" : "succeeded" }
          : { status: "failed", code: outcome.code }),
        ...(outcome.ok && result && /^\d+$/.test(result) ? { post: Number(result) } : {}),
      });
    } catch (error) {
      console.error(`Run not recorded: ${failureCode(error)}`);
    }
  }
  if (command === "daily" || command === "digest") await alert(env, command, outcome);
  if (command === "daily" && outcome.ok) {
    const primary = await primaryModel(env);
    if (primary) await alert(env, "daily-model", primary);
  }
  if (command === "digest") {
    try {
      pruneRuns(env.BLOG_DATA_DIR, Date.now());
      await reportRuns(day ?? kstDay(new Date()), env);
    } catch (error) {
      console.error(`Run summary not sent: ${failureCode(error)}`);
    }
  }
}

const began = Date.now();
let env: Settings | undefined;
let command: Parameters<typeof run>[0]["command"] | undefined;
let day: string | undefined;
// Kubernetes ends a Job past its deadline with SIGTERM, then SIGKILL 30 s later. Cancelling the run
// lets it record the attempt and release the writer lease; a killed run would hold the lease until
// it expires (15 min) and fail the next schedule as storage-busy (2026-11-27 18:10 and 19:10 KST).
const stop = new AbortController();
process.once("SIGTERM", () => {
  stop.abort();
});
try {
  const forceNew = process.argv.includes("--force-new");
  const args = process.argv.filter((arg) => arg !== "--force-new");
  command = CommandSchema.parse(args[2]);
  env = configuration();
  const articleId = args[3];
  // digest [YYYY-MM-DD] [key], runs [YYYY-MM-DD]: the Korean day to summarize, today when omitted.
  // daily <ignored> <key> [--force-new]: --force-new writes a post despite this period's limit.
  const extra = args[4];
  if (forceNew && (command !== "daily" || !extra)) {
    throw new TypeError("--force-new needs 'daily <ignored> <operator-key>'");
  }
  if ((command === "publish" || command === "refresh") && !articleId) {
    throw new TypeError("Article ID required");
  }
  if (command === "digest" || command === "runs") day = articleId;
  const result = await run(
    {
      command,
      ...(day ? { day } : articleId ? { articleId } : {}),
      ...(extra ? { key: extra } : {}),
      ...(forceNew ? { forceNew } : {}),
    },
    env,
    stop.signal,
  );
  await settle({ ok: true }, result);
  console.log(JSON.stringify({ status: "succeeded", command, result }));
} catch (error) {
  const code = failureCode(error);
  const cause = error instanceof PermanentJobFailure ? error.cause : error;
  const diagnostic =
    // A Zod or JSON failure names only its code; the message says which field or token broke.
    code === "worker-operational-failure" ||
    (code === "invalid-external-data" && !(cause instanceof WorkerError)) ||
    (cause instanceof WorkerError && cause.detail)
      ? operationalDiagnostic(error)
      : undefined;
  if (diagnostic) console.error(`Worker error: ${diagnostic}`);
  await settle({ ok: false, code, ...(diagnostic ? { detail: diagnostic } : {}) });
  console.error(JSON.stringify({ status: "failed", code }));
  // Keep in sync with the daily and digest CronJobs' podFailurePolicy.
  process.exitCode = error instanceof PermanentJobFailure ? 42 : 1;
}
