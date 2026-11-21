import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Settings } from "./config";
import { requestBytes } from "./http";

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
  await requestBytes(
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
  writeFileSync(`${path}.tmp`, JSON.stringify(next));
  renameSync(`${path}.tmp`, path);
}

function telegramChat(dir: string) {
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
