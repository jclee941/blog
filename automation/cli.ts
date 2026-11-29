import { CommandSchema, failureCode, PermanentJobFailure, run } from "./worker";
import { settings, type Settings } from "./config";
import { WorkerError } from "./http";
import { reportOutcome, type Outcome } from "./alerts";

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

// Only the scheduled commands alert; publish and refresh are run by an operator who sees the result.
async function alert(env: Settings | undefined, command: string | undefined, outcome: Outcome) {
  if (!env || (command !== "daily" && command !== "digest")) return;
  try {
    await reportOutcome(command, outcome, env);
  } catch (error) {
    console.error(`Alert not sent: ${failureCode(error)}`);
  }
}

let env: Settings | undefined;
let command: Parameters<typeof run>[0]["command"] | undefined;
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
  env = settings();
  const articleId = args[3];
  // digest [YYYY-MM-DD] [key]: the Korean day to summarize, today when omitted.
  // daily <ignored> <key> [--force-new]: --force-new writes a post despite this period's limit.
  const extra = args[4];
  if (forceNew && (command !== "daily" || !extra)) {
    throw new TypeError("--force-new needs 'daily <ignored> <operator-key>'");
  }
  if ((command === "publish" || command === "refresh") && !articleId) {
    throw new TypeError("Article ID required");
  }
  const result = await run(
    {
      command,
      ...(articleId ? (command === "digest" ? { day: articleId } : { articleId }) : {}),
      ...(extra ? { key: extra } : {}),
      ...(forceNew ? { forceNew } : {}),
    },
    env,
    stop.signal,
  );
  await alert(env, command, { ok: true });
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
  await alert(env, command, { ok: false, code, ...(diagnostic ? { detail: diagnostic } : {}) });
  console.error(JSON.stringify({ status: "failed", code }));
  // Keep in sync with the daily and digest CronJobs' podFailurePolicy.
  process.exitCode = error instanceof PermanentJobFailure ? 42 : 1;
}
