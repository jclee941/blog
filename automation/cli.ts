import { CommandSchema, failureCode, PermanentJobFailure, run } from "./worker";
import { settings } from "./config";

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

try {
  const forceNew = process.argv.includes("--force-new");
  const args = process.argv.filter((arg) => arg !== "--force-new");
  const command = CommandSchema.parse(args[2]);
  const articleId = args[3];
  // migrate-existing <article-id> <wordpress-slug>; other commands take an operator job key.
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
      ...(extra ? (command === "migrate-existing" ? { slug: extra } : { key: extra }) : {}),
      ...(forceNew ? { forceNew } : {}),
    },
    settings(),
  );
  console.log(JSON.stringify({ status: "succeeded", command, result }));
} catch (error) {
  const code = failureCode(error);
  if (code === "worker-operational-failure") {
    console.error(`Worker error: ${operationalDiagnostic(error)}`);
  }
  console.error(JSON.stringify({ status: "failed", code }));
  // Keep in sync with the daily and digest CronJobs' podFailurePolicy.
  process.exitCode = error instanceof PermanentJobFailure ? 42 : 1;
}
