import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Settings } from "./config";
import { storyTokens } from "./feeds";

const POLICY =
  /정책|정부|복지|부처|신청|지원|시행|제도|급여|바우처|보조금|연금|휴직|청약|세금|공제|보험료/u;
const COMMON = new Set(
  "정부 정책 지원 신청 발표 추진 실시 확대 제공 제도 안내 시행 대상 신규 올해 내년 전국 이번 관련 시작 모집 접수".split(
    " ",
  ),
);
const terms = (title: string) => new Set(storyTokens(title).filter((word) => !COMMON.has(word)));
const years = (title: string) => new Set(title.match(/(?:19|20)\d{2}(?=년|\b)/gu));
type Headline = { readonly title: string; readonly url: string };

/** An optional primary source must identify the same event in at least one individual headline. */
export async function matchingPolicyRelease(
  env: Settings,
  official: ReadonlySet<string>,
  keyword: string,
  news: readonly Headline[],
): Promise<Headline | undefined> {
  const titles = [keyword, ...news.map((item) => item.title)];
  if (!official.size || !titles.some((title) => POLICY.test(title))) return undefined;
  const path = join(env.BLOG_DATA_DIR, "feeds.sqlite");
  if (!(await Bun.file(path).exists())) return undefined;
  using db = new Database(path, { readonly: true });
  const since = Date.now() - Math.min(env.NEWS_MAX_AGE_HOURS, env.FEED_WINDOW_HOURS) * 3600000;
  const placeholders = [...official].map(() => "?").join(", ");
  const releases = db
    .query<Headline, (string | number)[]>(
      `SELECT title, url FROM feed_items WHERE published_at >= ? AND outlet IN (${placeholders}) ORDER BY published_at DESC, url`,
    )
    .all(since, ...official);
  const headlines = titles.map((title) => ({ tokens: terms(title), years: years(title) }));
  let best: Headline | undefined;
  let bestScore = 0;
  for (const release of releases) {
    const tokens = terms(release.title);
    const releaseYears = years(release.title);
    let score = 0;
    for (const headline of headlines) {
      if (releaseYears.size && headline.years.size && releaseYears.isDisjointFrom(headline.years))
        continue;
      const shared = tokens.intersection(headline.tokens).size;
      // Generic policy words, a year alone or matches spread across different stories cannot qualify.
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
