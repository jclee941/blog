import type { WorkerSettings } from "./env";
import { storyTokens } from "./feeds";

const POLICY =
  /정책|정부|복지|부처|신청|지원|시행|제도|급여|바우처|보조금|연금|휴직|청약|세금|공제|보험료/u;
const COMMON = new Set(
  "정부 정책 지원 신청 발표 추진 실시 확대 제공 제도 안내 시행 대상 신규 올해 내년 전국 이번 관련 시작 모집 접수".split(
    " ",
  ),
);
const terms = (title: string) => new Set(storyTokens(title).filter((word) => !COMMON.has(word)));
const years = (title: string) => new Set(title.match(/(?:19|20)\d{2}(?=년|\b)/gu) ?? []);

export type Headline = { readonly title: string; readonly url: string };

function isDisjoint(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return false;
  }
  return true;
}

function intersectionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count++;
  }
  return count;
}

/** An optional primary source must identify the same event in at least one individual headline. */
export async function matchingPolicyRelease(
  db: D1Database,
  settings: WorkerSettings,
  official: ReadonlySet<string>,
  keyword: string,
  news: readonly Headline[],
): Promise<Headline | undefined> {
  const titles = [keyword, ...news.map((item) => item.title)];
  if (!official.size || !titles.some((title) => POLICY.test(title))) return undefined;

  const since =
    Date.now() - Math.min(settings.NEWS_MAX_AGE_HOURS, settings.FEED_WINDOW_HOURS) * 3_600_000;
  const outlets = [...official];
  const placeholders = outlets.map(() => "?").join(", ");
  const result = await db
    .prepare(
      `SELECT title, url FROM feed_items WHERE published_at >= ? AND outlet IN (${placeholders}) ORDER BY published_at DESC, url`,
    )
    .bind(since, ...outlets)
    .all<Headline>();

  const headlines = titles.map((title) => ({ tokens: terms(title), years: years(title) }));
  let best: Headline | undefined;
  let bestScore = 0;
  for (const release of result.results) {
    const tokens = terms(release.title);
    const releaseYears = years(release.title);
    let score = 0;
    for (const headline of headlines) {
      if (releaseYears.size && headline.years.size && isDisjoint(releaseYears, headline.years)) {
        continue;
      }
      const shared = intersectionSize(tokens, headline.tokens);
      const ratio = shared / Math.max(tokens.size, headline.tokens.size, 1);
      if (shared >= 3 && ratio >= 0.6) score = Math.max(score, ratio);
    }
    if (score > bestScore) {
      bestScore = score;
      best = release;
    } else if (score === bestScore) {
      best = undefined;
    }
  }
  return best;
}
