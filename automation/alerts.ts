import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Settings } from "./config";
import { kstDay } from "./digest";
import { request, WorkerError } from "./http";
import { readRuns } from "./runlog";
import type { Run } from "./runlog";

// Scheduled commands report their outcome to the operator's Telegram chat (Secret blog-telegram,
// the same chat as the visitor report). An outage is told once when it starts, again only when
// its code changes, and once when a run succeeds; alerts.json on the data volume remembers it.
export type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail?: string };

// Another run holds the store; the pod retry or the next schedule settles it on its own.
const QUIET_CODES: ReadonlySet<string> = new Set(["storage-busy"]);

const OpenFailureSchema = z.strictObject({ code: z.string(), since: z.string() });
const StateSchema = z.record(z.string(), OpenFailureSchema);
type State = z.infer<typeof StateSchema>;

export async function reportOutcome(
  command: string,
  outcome: Outcome,
  env: Settings,
): Promise<void> {
  const chat = telegramChat(env.TELEGRAM_DIR);
  if (!chat) return;
  const path = join(env.BLOG_DATA_DIR, "alerts.json");
  const state: State = existsSync(path)
    ? StateSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    : {};
  const open = state[command];
  let text: string;
  let next: State;
  if (outcome.ok) {
    if (!open) return;
    text = `[오늘의 온도] ${command} 복구: ${open.since}부터 이어진 ${open.code} 실패가 끝났습니다.`;
    next = Object.fromEntries(Object.entries(state).filter(([name]) => name !== command));
  } else {
    if (QUIET_CODES.has(outcome.code) || open?.code === outcome.code) return;
    const since = open?.since ?? koreanTime(new Date());
    text = [
      `[오늘의 온도] ${command} 실패: ${outcome.code}`,
      ...(outcome.detail ? [outcome.detail] : []),
      "같은 실패는 다시 알리지 않고, 복구되면 알립니다.",
    ].join("\n");
    next = { ...state, [command]: { code: outcome.code, since } };
  }
  // Remember the alert only after Telegram took it, so a failed send is tried on the next run.
  await sendTelegram(chat, text, env);
  writeFileSync(`${path}.tmp`, JSON.stringify(next));
  renameSync(`${path}.tmp`, path);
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
  /** Model calls a fallback model answered. */
  readonly fallbackAnswers: number;
  /** Requests to the primary model that timed out. */
  readonly primaryTimeouts: number;
  readonly slowestCallMs: number;
};

/** The Korean day's daily runs (one per pod, so a retried hour counts each attempt). */
export function summarizeRuns(runs: readonly Run[], day: string): RunSummary {
  const daily = runs.filter((run) => run.command === "daily" && kstDay(run.at) === day);
  const events = daily.flatMap((run) => run.events);
  const calls = events.filter((event) => event.status === "timing");
  const modelCalls = calls.filter((event) => event.call?.includes(".md"));
  return {
    day,
    runs: daily.length,
    succeeded: daily.filter((run) => run.status === "succeeded").length,
    skipped: daily.filter((run) => run.status === "skipped").length,
    failed: daily.filter((run) => run.status === "failed").length,
    failures: tally(daily.flatMap((run) => (run.status === "failed" ? [run.code] : []))),
    rejections: tally(
      events
        .filter((event) => event.code === "candidate-rejected" || event.code === "phase-rejected")
        .map((event) => event.cause),
    ),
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

/** Sends the day's run summary to the operator's chat; a day without recorded runs sends nothing. */
export async function reportRuns(day: string, env: Settings): Promise<void> {
  const chat = telegramChat(env.TELEGRAM_DIR);
  if (!chat) return;
  const summary = summarizeRuns(readRuns(env.BLOG_DATA_DIR), day);
  if (!summary.runs) return;
  const list = (counts: Readonly<Record<string, number>>) =>
    Object.entries(counts)
      .toSorted(([, a], [, b]) => b - a)
      .map(([code, count]) => `${code} ${count}`)
      .join(", ");
  const rejected = Object.values(summary.rejections).reduce((sum, count) => sum + count, 0);
  await sendTelegram(
    chat,
    [
      `[오늘의 온도] ${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일 발행 실행 ${summary.runs}회: 성공 ${summary.succeeded}, 건너뜀 ${summary.skipped}, 실패 ${summary.failed}`,
      ...(summary.failed ? [`실패: ${list(summary.failures)}`] : []),
      ...(rejected ? [`탈락한 후보 ${rejected}건: ${list(summary.rejections)}`] : []),
      `보조 모델 응답 ${summary.fallbackAnswers}회, 주 모델 시간 초과 ${summary.primaryTimeouts}회, 가장 느린 호출 ${Math.round(summary.slowestCallMs / 1000)}초`,
    ].join("\n"),
    env,
  );
}

type Chat = NonNullable<ReturnType<typeof telegramChat>>;

export async function sendTelegram(chat: Chat, text: string, env: Settings): Promise<void> {
  const reply = await request(
    `${env.TELEGRAM_API_URL.replace(/\/$/, "")}/bot${chat.token}/sendMessage`,
    { timeout: 10_000, maxBytes: 100_000, signal: AbortSignal.timeout(15_000) },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chat.id,
        text,
        disable_web_page_preview: true,
        ...(chat.thread ? { message_thread_id: Number(chat.thread) } : {}),
      }),
    },
  );
  try {
    z.object({ ok: z.literal(true) }).parse(JSON.parse(reply));
  } catch {
    throw new WorkerError("telegram-unconfirmed", true);
  }
}

export function telegramChat(dir: string) {
  const value = (name: string) => {
    const file = join(dir, name);
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  };
  const token = value("TELEGRAM_BOT_TOKEN");
  const id = value("TELEGRAM_CHAT_ID");
  return token && id ? { token, id, thread: value("TELEGRAM_THREAD_ID") } : null;
}

function koreanTime(date: Date): string {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}
