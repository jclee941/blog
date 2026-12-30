import { z } from "zod";
import type { WorkerSettings } from "./env";
import { sustainedFeedIssues } from "./feeds";
import type { FeedHealthIssue } from "./feeds";
import { request, WorkerError } from "./http";
import { readRunsFromD1, record } from "./runlog";
import type { RunEvent, RunRecord } from "./runlog";
import { CATEGORY_NAMES } from "./schema";
import { clearDefectCooldown, emitDefectWebhook } from "./t3-defect-webhook";

const KST_OFFSET_MS = 9 * 3_600_000;

/** Korean calendar day (YYYY-MM-DD) of an instant. */
export function kstDay(instant: Date | string | number): string {
  const ms = typeof instant === "number" ? instant : new Date(instant).getTime();
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export const koreanTime = (ms: number): string =>
  `${new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ")} KST`;

export type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail?: string };

const QUIET_CODES: ReadonlySet<string> = new Set(["storage-busy"]);

const OpenFailureSchema = z.strictObject({ code: z.string(), since: z.string() });
type OpenFailure = z.infer<typeof OpenFailureSchema>;

const jobLabels: Readonly<Record<string, string>> = {
  daily: "정기 발행",
  digest: "하루 정리",
  visitors: "방문 보고서",
  "daily-model": "주 모델 요청",
};

export type SlackChannel = {
  readonly token: string;
  readonly channel: string;
  readonly thread: string;
};

export function slackChannel(settings: WorkerSettings): SlackChannel | null {
  const token = settings.SLACK_BOT_TOKEN?.trim() ?? "";
  const channel = settings.SLACK_CHANNEL_ID?.trim() ?? "";
  return token && channel
    ? { token, channel, thread: settings.SLACK_THREAD_TS?.trim() ?? "" }
    : null;
}

export function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function sendSlack(
  target: SlackChannel,
  text: string,
  settings: WorkerSettings,
): Promise<void> {
  const reply = await request(
    `${settings.SLACK_API_URL.replace(/\/$/, "")}/chat.postMessage`,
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

export async function reportOutcome(
  db: D1Database,
  command: string,
  outcome: Outcome,
  settings: WorkerSettings,
): Promise<void> {
  const label = jobLabels[command] ?? command;

  const emitT3Outcome = async (): Promise<void> => {
    if (outcome.ok) {
      await clearDefectCooldown(db, `${command}:job:`).catch(() => undefined);
      return;
    }
    if (QUIET_CODES.has(outcome.code)) return;
    await emitDefectWebhook(db, settings, {
      source: "worker_job",
      severity: "critical",
      command,
      code: outcome.code,
      defectKey: `${command}:job:${outcome.code}`,
      summary: outcome.detail
        ? `${label} 실패 (${outcome.code}): ${outcome.detail}`
        : `${label} 실패 (${outcome.code})`,
      findings: [
        {
          scope: command,
          stage: "job",
          code: outcome.code,
          detail: outcome.detail ?? `${label} 실행 실패`,
        },
      ],
    }).catch(() => undefined);
  };

  const target = slackChannel(settings);
  if (!target) {
    await emitT3Outcome();
    return;
  }

  let slackError: unknown = null;
  try {
    const kvKey = `alerts-${encodeURIComponent(command)}`;
    const row = await db
      .prepare("SELECT value_json FROM kv_options WHERE key = ?")
      .bind(kvKey)
      .first<{ value_json: string }>();
    const open = row ? OpenFailureSchema.nullable().parse(JSON.parse(row.value_json)) : null;
    const now = koreanTime(Date.now());
    let text: string | null = null;
    let next: OpenFailure | null = null;

    if (outcome.ok) {
      if (open) {
        text = [
          `오늘의 온도 · ${label} 복구`,
          `복구  ${now}`,
          `발생  ${open.since}`,
          `이전 오류  ${open.code}`,
        ].join("\n");
        next = null;
      }
    } else if (!QUIET_CODES.has(outcome.code) && open?.code !== outcome.code) {
      const since = open?.since ?? now;
      text = [
        `오늘의 온도 · ${label} 실패`,
        `발생  ${since}`,
        `원인  ${outcome.code}`,
        ...(outcome.detail ? [outcome.detail] : []),
        "",
        command === "daily-model"
          ? "확인  주 모델 설정과 제공 중인 모델 목록"
          : command === "digest"
            ? "확인  Cloudflare Worker(blog) digest 로그"
            : `확인  blog-${command} 작업 로그`,
      ].join("\n");
      next = { code: outcome.code, since };
    }

    if (text !== null) {
      await sendSlack(target, text, settings);
      await db
        .prepare(
          `INSERT INTO kv_options (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(kvKey, JSON.stringify(next), Math.floor(Date.now() / 1000))
        .run();
    }
  } catch (error) {
    slackError = error;
  } finally {
    await emitT3Outcome();
  }

  if (slackError !== null) {
    throw slackError;
  }
}

const imageRoles: Readonly<Record<NonNullable<RunEvent["role"]> | "unknown", string>> = {
  featured: "대표 이미지",
  body: "본문 이미지 1",
  "body-2": "본문 이미지 2",
  unknown: "이미지(위치 미상)",
};
const imageStages = { lookup: "조회", generation: "생성", upload: "업로드" } as const;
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
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export type RunSummary = {
  readonly day: string;
  readonly runs: number;
  readonly succeeded: number;
  readonly skipped: number;
  readonly failed: number;
  readonly failures: Readonly<Record<string, number>>;
  readonly rejections: Readonly<Record<string, number>>;
  readonly imageFailures: readonly ImageFailure[];
  readonly fallbackAnswers: number;
  readonly primaryTimeouts: number;
  readonly slowestCallMs: number;
};

export function summarizeRuns(runs: readonly RunRecord[], day: string): RunSummary {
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

export async function reportRuns(
  db: D1Database,
  day: string,
  settings: WorkerSettings,
  signal?: AbortSignal,
): Promise<void> {
  const target = slackChannel(settings);
  if (!target) return;
  const sinceIso = new Date(Date.parse(`${day}T00:00:00+09:00`)).toISOString();
  const runs = await readRunsFromD1(db, sinceIso);
  const summary = summarizeRuns(runs, day);
  if (!summary.runs) return;

  const causes = (counts: Readonly<Record<string, number>>, unit: string) =>
    Object.entries(counts)
      .sort(([, a], [, b]) => b - a)
      .map(([code, count]) => `• ${code}  ${count}${unit}`);
  const rejected = Object.values(summary.rejections).reduce((sum, count) => sum + count, 0);
  const missing = summary.imageFailures.reduce((sum, { count }) => sum + count, 0);
  const imageSummary = summary.imageFailures.slice(0, 5).map(({ role, stage, cause, count }) => {
    const reason = cause.replace(/^http-(\d{3})$/, "HTTP $1");
    return `• ${imageRoles[role]} ${imageStages[stage]} 실패 ${count}건 · ${reason}`;
  });

  let issues: readonly FeedHealthIssue[] = [];
  try {
    issues = await sustainedFeedIssues(db);
  } catch {
    record({ status: "warning", code: "feed-health-unavailable" }, signal);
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
    settings,
  );
}
