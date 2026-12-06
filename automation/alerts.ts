import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Settings } from "./config";
import { kstDay } from "./digest";
import { request, WorkerError } from "./http";
import { sustainedFeedIssues } from "./feeds";
import { readRuns, record } from "./runlog";
import type { Run, RunEvent } from "./runlog";
import { CATEGORY_NAMES } from "./wordpress";

// Scheduled commands report their outcome to the operator's Slack channel (Secret blog-slack,
// the same channel as the visitor report). An outage is told once when it starts, again only when
// its code changes, and once when a run succeeds; each command keeps its own state on the data volume.
export type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail?: string };

// Another run holds the store; the pod retry or the next schedule settles it on its own.
const QUIET_CODES: ReadonlySet<string> = new Set(["storage-busy"]);

const OpenFailureSchema = z.strictObject({ code: z.string(), since: z.string() });
const StateSchema = z.record(z.string(), OpenFailureSchema);
type OpenFailure = z.infer<typeof OpenFailureSchema>;

const jobLabels: Readonly<Record<string, string>> = {
  daily: "정기 발행",
  digest: "하루 정리",
  "daily-model": "주 모델 요청",
};

function openFailure(path: string, dir: string, command: string): OpenFailure | null {
  if (existsSync(path)) {
    return OpenFailureSchema.nullable().parse(JSON.parse(readFileSync(path, "utf8")));
  }
  // Older workers kept every command in one file. A saved null masks a recovered legacy outage.
  const legacy = join(dir, "alerts.json");
  if (!existsSync(legacy)) return null;
  return StateSchema.parse(JSON.parse(readFileSync(legacy, "utf8")))[command] ?? null;
}

export async function reportOutcome(
  command: string,
  outcome: Outcome,
  env: Settings,
): Promise<void> {
  const target = slackChannel(env.SLACK_DIR);
  if (!target) return;
  const path = join(env.BLOG_DATA_DIR, `alerts-${encodeURIComponent(command)}.json`);
  const open = openFailure(path, env.BLOG_DATA_DIR, command);
  const label = jobLabels[command] ?? command;
  const now = koreanTime(Date.now());
  let text: string;
  let next: OpenFailure | null;
  if (outcome.ok) {
    if (!open) return;
    text = [
      `오늘의 온도 · ${label} 복구`,
      `복구  ${now}`,
      `발생  ${open.since}`,
      `이전 오류  ${open.code}`,
    ].join("\n");
    next = null;
  } else {
    if (QUIET_CODES.has(outcome.code) || open?.code === outcome.code) return;
    const since = open?.since ?? now;
    text = [
      `오늘의 온도 · ${label} 실패`,
      `발생  ${since}`,
      `원인  ${outcome.code}`,
      ...(outcome.detail ? [outcome.detail] : []),
      "",
      command === "daily-model"
        ? "확인  주 모델 설정과 제공 중인 모델 목록"
        : `확인  blog-${command} 작업 로그`,
    ].join("\n");
    next = { code: outcome.code, since };
  }
  // Remember the alert only after Slack took it, so a failed send is tried on the next run.
  await sendSlack(target, text, env);
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(next));
  renameSync(temp, path);
}

const imageRoles = {
  featured: "대표 이미지",
  body: "본문 이미지 1",
  "body-2": "본문 이미지 2",
  unknown: "이미지(위치 미상)",
};
const imageStages = { lookup: "조회", generation: "생성", upload: "업로드" };
const imageFailureCodes = new Map<string, keyof typeof imageStages>([
  ["article-image-lookup-failed", "lookup"],
  ["article-image-generation-failed", "generation"],
  ["article-image-upload-failed", "upload"],
]);
type ImageFailure = {
  readonly role: NonNullable<RunEvent["role"]> | "unknown";
  readonly stage: keyof typeof imageStages;
  readonly cause: string;
  readonly count: number;
};

/** Only the final warning means that publication omitted an image, after any provider retries. */
function imageFailures(events: readonly RunEvent[]): ImageFailure[] {
  const groups = new Map<string, ImageFailure>();
  for (const event of events) {
    if (event.status !== "warning" || !event.code) continue;
    const stage = imageFailureCodes.get(event.code);
    if (!stage) continue;
    const role = event.role ?? "unknown";
    const cause = event.cause && /^[a-z0-9-]{1,64}$/.test(event.cause) ? event.cause : "unknown";
    const key = `${role}:${stage}:${cause}`;
    groups.set(key, { role, stage, cause, count: (groups.get(key)?.count ?? 0) + 1 });
  }
  return [...groups.values()].toSorted((a, b) => b.count - a.count);
}

export type RunSummary = {
  readonly day: string;
  readonly runs: number;
  readonly succeeded: number;
  readonly skipped: number;
  readonly failed: number;
  /** Failed runs per failure code. */
  readonly failures: Readonly<Record<string, number>>;
  /** Rejected candidates and phases per cause. */
  readonly rejections: Readonly<Record<string, number>>;
  readonly imageFailures: readonly ImageFailure[];
  /** Model calls a fallback model answered. */
  readonly fallbackAnswers: number;
  /** Requests to the primary model that timed out. */
  readonly primaryTimeouts: number;
  readonly slowestCallMs: number;
};

/** The Korean day's daily runs (one per pod, so a retried hour counts each attempt). */
export function summarizeRuns(runs: readonly Run[], day: string): RunSummary {
  const daily = runs.filter((run) => run.command === "daily" && kstDay(run.at) === day);
  const succeeded = daily.filter((run) => run.status === "succeeded");
  const events = daily.flatMap((run) => run.events);
  const calls = events.filter((event) => event.status === "timing");
  const modelCalls = calls.filter((event) => event.call?.includes(".md"));
  return {
    day,
    runs: daily.length,
    succeeded: succeeded.length,
    skipped: daily.filter((run) => run.status === "skipped").length,
    failed: daily.filter((run) => run.status === "failed").length,
    failures: tally(daily.flatMap((run) => (run.status === "failed" ? [run.code] : []))),
    rejections: tally(
      events
        .filter((event) => event.code === "candidate-rejected" || event.code === "phase-rejected")
        .map((event) => event.cause),
    ),
    imageFailures: imageFailures(succeeded.flatMap((run) => run.events)),
    fallbackAnswers: modelCalls.filter(
      (event) => event.call?.includes("@") && event.outcome === "ok",
    ).length,
    primaryTimeouts: modelCalls.filter(
      (event) => !event.call?.includes("@") && event.outcome === "http-timeout-or-cancelled",
    ).length,
    slowestCallMs: Math.max(0, ...calls.map((event) => event.ms ?? 0)),
  };
}

function tally(codes: readonly (string | undefined)[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const code of codes) {
    const name = code ?? "unknown";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** Sends the day's run summary to the operator's channel; a day without recorded runs sends nothing. */
export async function reportRuns(day: string, env: Settings): Promise<void> {
  const target = slackChannel(env.SLACK_DIR);
  if (!target) return;
  const summary = summarizeRuns(readRuns(env.BLOG_DATA_DIR), day);
  if (!summary.runs) return;
  const causes = (counts: Readonly<Record<string, number>>, unit: string) =>
    Object.entries(counts)
      .toSorted(([, a], [, b]) => b - a)
      .map(([code, count]) => `• ${code}  ${count}${unit}`);
  const rejected = Object.values(summary.rejections).reduce((sum, count) => sum + count, 0);
  const missing = summary.imageFailures.reduce((sum, { count }) => sum + count, 0);
  const imageSummary = summary.imageFailures.slice(0, 5).map(({ role, stage, cause, count }) => {
    const reason = cause.replace(/^http-(\d{3})$/, "HTTP $1");
    return `• ${imageRoles[role]} ${imageStages[stage]} 실패 ${count}건 · ${reason}`;
  });
  let issues: ReturnType<typeof sustainedFeedIssues> = [];
  try {
    issues = sustainedFeedIssues(env);
  } catch {
    record({ status: "warning", code: "feed-health-unavailable" });
  }
  const categoryLabels: Readonly<Record<string, string>> = CATEGORY_NAMES;
  const feedSummary = issues
    .slice(0, 5)
    .map(
      ({ id, outlet, category, code, streak }) =>
        `• ${outlet} · ${categoryLabels[category] ?? category} (${id.slice(0, 8)})\n  ${code === "stale" ? "기사 갱신 지연" : code} · ${streak}회 연속`,
    );
  await sendSlack(
    target,
    [
      `오늘의 온도 · ${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일 발행 요약`,
      `발행 실행 ${summary.runs}회`,
      `성공 ${summary.succeeded}회 · 건너뜀 ${summary.skipped}회 · 실패 ${summary.failed}회`,
      ...(summary.failed ? ["", "실패 원인", ...causes(summary.failures, "회")] : []),
      ...(rejected
        ? ["", `후보·단계 탈락 ${rejected}건`, ...causes(summary.rejections, "건")]
        : []),
      ...(missing ? ["", `이미지 실패 ${missing}건`, ...imageSummary] : []),
      ...(summary.imageFailures.length > imageSummary.length
        ? [`외 ${summary.imageFailures.length - imageSummary.length}개 유형`]
        : []),
      "",
      `보조 모델 응답 ${summary.fallbackAnswers}회 · 주 모델 시간 초과 ${summary.primaryTimeouts}회`,
      `가장 긴 호출 ${Math.round(summary.slowestCallMs / 1000)}초`,
      ...(issues.length ? ["", `지속 피드 문제 ${issues.length}개`, ...feedSummary] : []),
      ...(issues.length > feedSummary.length ? [`외 ${issues.length - feedSummary.length}개`] : []),
    ].join("\n"),
    env,
  );
}

type Channel = NonNullable<ReturnType<typeof slackChannel>>;

function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function sendSlack(target: Channel, text: string, env: Settings): Promise<void> {
  const reply = await request(
    `${env.SLACK_API_URL.replace(/\/$/, "")}/chat.postMessage`,
    { timeout: 10_000, maxBytes: 100_000, signal: AbortSignal.timeout(15_000) },
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: target.channel,
        text: escapeSlackText(text),
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
        ...(target.thread ? { thread_ts: target.thread } : {}),
      }),
    },
  );
  try {
    z.object({ ok: z.literal(true) }).parse(JSON.parse(reply));
  } catch {
    throw new WorkerError("slack-unconfirmed", true);
  }
}

export function slackChannel(dir: string) {
  const value = (name: string) => {
    const file = join(dir, name);
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  };
  const token = value("SLACK_BOT_TOKEN");
  const channel = value("SLACK_CHANNEL_ID");
  return token && channel ? { token, channel, thread: value("SLACK_THREAD_TS") } : null;
}

export const koreanTime = (ms: number) =>
  new Date(ms + 9 * 3600_000).toISOString().slice(0, 19).replace("T", " ") + " KST";
