import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { koreanTime, sendTelegram, telegramChat } from "./alerts";
import type { Settings } from "./config";
import { WorkerError } from "./http";

type Results = {
  readonly published: readonly string[];
  readonly failed: readonly { block: string; code: string }[];
};

const labels: Readonly<Record<string, string>> = {
  "housing-schedule": "청약 일정",
  "housing-scores": "당첨 가점",
  "loan-didimdol": "디딤돌대출 금리",
  "loan-jeonse": "전세자금대출 금리",
};

export async function reportOpenDataOutcomes(
  results: Results,
  env: Settings,
  observedAt: ReadonlyMap<string, number> = new Map(),
): Promise<void> {
  mkdirSync(env.BLOG_DATA_DIR, { recursive: true });
  using db = new Database(join(env.BLOG_DATA_DIR, "opendata-alerts.sqlite"), {
    create: true,
    strict: true,
  });
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS block_state (
      block TEXT PRIMARY KEY, observed_at INTEGER NOT NULL, last_success INTEGER, failure_code TEXT
    );
    CREATE TABLE IF NOT EXISTS pending_alert (
      id INTEGER PRIMARY KEY AUTOINCREMENT, block TEXT NOT NULL, message TEXT NOT NULL,
      claim TEXT, claimed_until INTEGER NOT NULL DEFAULT 0
    );`);

  const read = db.query<
    { observed_at: number; last_success: number | null; failure_code: string | null },
    [string]
  >("SELECT observed_at, last_success, failure_code FROM block_state WHERE block=?");
  const save = db.query(
    "INSERT OR REPLACE INTO block_state (block, observed_at, last_success, failure_code) VALUES (?, ?, ?, ?)",
  );
  const enqueue = db.query("INSERT INTO pending_alert (block, message) VALUES (?, ?)");
  const now = Date.now();
  function observe(block: string, code: string | null) {
    const at = observedAt.get(block) ?? now;
    const old = read.get(block);
    if (old && old.observed_at > at) return;
    const last = old?.last_success ?? null;
    const open = old?.failure_code ?? null;
    const label = labels[block] ?? block;
    if (code !== null && open === null) {
      enqueue.run(
        block,
        [
          `오늘의 온도 · ${label} 갱신 실패`,
          `발생  ${koreanTime(at)}`,
          `마지막 성공  ${last === null ? "기록 없음" : koreanTime(last)}`,
          `원인  ${code}`,
          "",
          `확인  blog-opendata 작업 로그 · ${block}`,
        ].join("\n"),
      );
    } else if (code === null && open !== null) {
      enqueue.run(
        block,
        [
          `오늘의 온도 · ${label} 복구`,
          `갱신 성공  ${koreanTime(at)}`,
          `이전 오류  ${open}`,
          `데이터 블록  ${block}`,
        ].join("\n"),
      );
    }
    save.run(block, at, code === null ? at : last, code === null ? null : (open ?? code));
  }
  db.transaction(() => {
    for (const block of results.published) observe(block, null);
    for (const { block, code } of results.failed) observe(block, code);
  }).immediate();

  const chat = telegramChat(env.TELEGRAM_DIR);
  if (!chat) return;
  const first = db.query<{ id: number; message: string }, [string]>(
    "SELECT id, message FROM pending_alert WHERE block=? ORDER BY id LIMIT 1",
  );
  const claim = db.query(
    "UPDATE pending_alert SET claim=?, claimed_until=? WHERE id=? AND claimed_until<=?",
  );
  const acknowledge = db.query("DELETE FROM pending_alert WHERE id=? AND claim=?");
  const release = db.query(
    "UPDATE pending_alert SET claim=NULL, claimed_until=0 WHERE id=? AND claim=?",
  );
  // Deliver in order within a block. A busy or failed destination must not consume another block's turn.
  const queued = db.query<{ block: string }, []>(
    "SELECT DISTINCT block FROM pending_alert ORDER BY block",
  );
  for (const { block } of queued.all()) {
    for (let sent = 0; sent < 2; sent++) {
      const next = first.get(block);
      if (!next) break;
      const token = crypto.randomUUID();
      const start = Date.now();
      if (!claim.run(token, start + 60_000, next.id, start).changes) break;
      try {
        await sendTelegram(chat, next.message, env);
      } catch (error) {
        release.run(next.id, token);
        console.error(
          `Public data alert not sent: ${block} ${error instanceof WorkerError ? error.code : "telegram-error"}`,
        );
        break;
      }
      acknowledge.run(next.id, token);
    }
  }
}
