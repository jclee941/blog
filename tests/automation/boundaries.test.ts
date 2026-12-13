import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { z } from "zod";
import { BlogStore } from "../../src/core";
import type { Settings } from "../../automation/config";
import { collectFeeds, feedClusters } from "../../automation/feeds";
import type { CandidateKind } from "../../automation/trends";
import { PermanentJobFailure, run } from "../../automation/worker";
import { dailyJob, fixture } from "./fixture";

// One phase's broken dependency must cost that phase's topic, never the run: an untyped failure
// that escaped a boundary ended daily runs for good four times before (#17, #22, #109, #110), and
// then again through feeds.sqlite. FAULTS is keyed by every CandidateKind, so a new topic provider
// does not type-check until its own faults are listed here.

const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;
// Article text past the 500,000 characters a stored source may hold.
const OVERSIZED = `<article><p>${"가 ".repeat(260_000)}</p></article>`;
const HOUR = 3600000;
const STORY = { a: "새 관측 위성 발사 성공", b: "관측 위성 발사 성공적 마무리" };

type Scenario = Awaited<ReturnType<typeof fixture>> & {
  readonly env: Settings;
  readonly base: string;
};
type Phase = {
  /** The topic the phase offers, and the news pages a post about it cites. */
  readonly keyword: string;
  readonly pages: readonly string[];
  readonly offer: (s: Scenario) => void | Promise<unknown>;
  /** Whose topic publishes when this phase fails: Google News is screened only after the others. */
  readonly survivor: CandidateKind | null;
};
type Fault = {
  /** Breaks the phase's dependency once its topic is in place. */
  readonly inject: (s: Scenario) => void | Promise<unknown>;
  /** The cause recorded for the phase or its topic; null when the phase must keep working. */
  readonly cause: string | null;
};

const rss = (title: string, url: string, hoursAgo: number) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title><item><title>${title}</title><link>${url}</link><pubDate>${new Date(Date.now() - hoursAgo * HOUR).toUTCString()}</pubDate></item></channel></rss>`;
const feedsPath = (s: Scenario) => join(s.env.BLOG_DATA_DIR, "feeds.sqlite");

const PHASES: Record<CandidateKind, Phase> = {
  trends: {
    keyword: "청년 월세 지원 신청",
    pages: ["t1", "t2"],
    offer(s) {
      const { keyword, pages } = PHASES.trends;
      const items = pages.map(
        (page) =>
          `<ht:news_item><ht:news_item_title>${keyword} 소식</ht:news_item_title><ht:news_item_url>${s.base}news/${page}</ht:news_item_url></ht:news_item>`,
      );
      s.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel><item><title>${keyword}</title><ht:approx_traffic>1000+</ht:approx_traffic>${items.join("")}</item></channel></rss>`;
      for (const page of pages) s.state.news[page] = PAGE;
    },
    survivor: "feeds",
  },
  feeds: {
    keyword: STORY.a,
    pages: ["a", "b"],
    offer(s) {
      s.state.news["feed-a.xml"] = rss(STORY.a, `${s.base}news/a`, 1);
      s.state.news["feed-b.xml"] = rss(STORY.b, `${s.base}news/b`, 2);
      for (const page of PHASES.feeds.pages) s.state.news[page] = PAGE;
      // Bounded by the test timeout: a wall-clock signal fails a slow but healthy collection.
      return collectFeeds(s.env, new AbortController().signal);
    },
    survivor: "trends",
  },
  "google-news": {
    keyword: "새로운 우주 관측 장비 공개",
    pages: ["g1", "g2"],
    offer(s) {
      const { keyword, pages } = PHASES["google-news"];
      const links = pages.map(
        (page, index) =>
          `<li><a href="${s.base}rss/articles/${page}?oc=5">${keyword} ${page}</a> <font>언론사 ${index}</font></li>`,
      );
      s.google.feed = `<rss><channel><item><title>${keyword}</title><description><![CDATA[<ol>${links.join("")}</ol>]]></description></item></channel></rss>`;
      for (const page of pages) {
        s.google.publishers[page] = `${s.base}news/${page}`;
        s.state.news[page] = PAGE;
      }
    },
    survivor: null,
  },
};

const FAULTS: Record<CandidateKind, Readonly<Record<string, Fault>>> = {
  trends: {
    "Trends RSS that is not XML": {
      inject(s) {
        s.state.feed = "<rss><channel><item>";
      },
      cause: "invalid-external-data",
    },
    "Trends RSS of another shape": {
      inject(s) {
        s.state.feed = "<feed><entry/></feed>";
      },
      cause: "invalid-external-data",
    },
    "news pages too long to store": {
      inject(s) {
        for (const page of PHASES.trends.pages) s.state.news[page] = OVERSIZED;
      },
      cause: "invalid-external-data",
    },
  },
  feeds: {
    "feeds.sqlite that is not a database": {
      inject: (s) => Bun.write(feedsPath(s), "not a database"),
      cause: "feeds-database-unavailable",
    },
    "feeds.sqlite with damaged pages": {
      async inject(s) {
        // The first page (header and schema) still reads; every table and index page is garbage.
        const bytes = await Bun.file(feedsPath(s)).bytes();
        bytes.fill(0xa5, 4096);
        await Bun.write(feedsPath(s), bytes);
      },
      cause: "feeds-database-unavailable",
    },
    "feeds.sqlite of the previous schema in the feeds job's open write transaction": {
      inject(s) {
        // A feeds job of the image before feed_health writes while this image's daily reads: a
        // reader that created the missing table waited on that write and failed as locked.
        const writer = new Database(feedsPath(s), { strict: true });
        writer.run("DROP TABLE feed_health");
        writer.run("BEGIN IMMEDIATE");
        writer.run("UPDATE feed_items SET fetched_at = fetched_at + 1");
        onTestFinished(() => {
          writer.run("ROLLBACK");
          writer.close();
        });
      },
      cause: null,
    },
    "feeds.sqlite locked by an exclusive connection": {
      inject(s) {
        // An exclusive connection keeps even a read-only WAL reader out: past its busy timeout the
        // phase gives up, and the next run reads the file again.
        const holder = new Database(feedsPath(s), { strict: true });
        holder.run("PRAGMA locking_mode = EXCLUSIVE");
        holder.query("SELECT count(*) FROM feed_items").get();
        onTestFinished(() => holder.close());
      },
      cause: "feeds-database-busy",
    },
    "feeds.json that is not JSON": {
      inject: (s) => Bun.write(s.env.FEED_CONFIG_PATH, "{"),
      cause: "invalid-external-data",
    },
  },
  "google-news": {
    "section feeds that are not XML": {
      inject(s) {
        s.google.feed = "<rss><channel><item>";
      },
      cause: "invalid-external-data",
    },
    "publisher links that do not decode": {
      inject(s) {
        s.google.malformed = [...PHASES["google-news"].pages];
      },
      cause: "invalid-external-data",
    },
  },
};

/** A trends daily where Trends, the feed database and Google News offer only `offered` topics. */
async function scenario(offered: readonly CandidateKind[]): Promise<Scenario> {
  const f = await fixture();
  const base = f.server.url.toString();
  const list = join(f.root, "feeds.json");
  await Bun.write(
    list,
    JSON.stringify({
      feeds: [
        { url: `${base}news/feed-a.xml`, outlet: "가신문", category: "economy" },
        { url: `${base}news/feed-b.xml`, outlet: "나일보", category: "economy" },
      ],
    }),
  );
  const env: Settings = {
    ...f.env,
    TOPIC_MODE: "trends",
    FEED_CONFIG_PATH: list,
    FEED_TOPICS: true,
    GOOGLE_NEWS_FALLBACK: true,
  };
  const s = { ...f, env, base };
  s.state.feed = "<rss><channel><title>Trends</title></channel></rss>";
  for (const kind of offered) await PHASES[kind].offer(s);
  return s;
}

const WarningSchema = z.object({
  code: z.string(),
  phase: z.string().optional(),
  keyword: z.string().optional(),
  cause: z.string().optional(),
});

const isKind = (key: string): key is CandidateKind => Object.hasOwn(PHASES, key);
const CASES = Object.keys(FAULTS)
  .filter(isKind)
  .flatMap((kind) =>
    Object.entries(FAULTS[kind]).map(([name, fault]) => [kind, name, fault] as const),
  );

test.each(CASES)("%s: %s costs only that phase's topic", async (kind, _name, fault) => {
  const { survivor, keyword } = PHASES[kind];
  const s = await scenario(survivor ? [kind, survivor] : [kind]);
  // Healthy, this phase's topic is written first; only the fault may hand the run to another.
  s.state.modelLasting = [keyword];
  await fault.inject(s);
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());

  const failure = await run({ command: "daily" }, s.env).then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).not.toBeInstanceOf(PermanentJobFailure);
  expect(dailyJob(s.env.BLOG_DATA_DIR)?.status).toBeOneOf(["succeeded", "retryable"]);
  using store = new BlogStore({ root: s.env.BLOG_DATA_DIR });
  const causes = warning.mock.calls
    .map(([line]) => WarningSchema.parse(JSON.parse(String(line))))
    .filter(
      (event) =>
        (event.code === "phase-rejected" && event.phase === kind) ||
        (event.code === "candidate-rejected" && event.keyword === keyword),
    )
    .map((event) => event.cause);
  expect(causes).toEqual(fault.cause === null ? [] : [fault.cause]);
  const written = fault.cause === null ? kind : survivor;
  expect(store.content.listApproved().map((a) => a.sources.map((source) => source.url))).toEqual(
    written ? [PHASES[written].pages.map((page) => `${s.base}news/${page}`)] : [],
  );
});

test("a feed database the feeds job has not created or filled reads as no clusters", async () => {
  const s = await scenario([]);
  expect(feedClusters(s.env)).toEqual([]);
  // Only the feeds job creates the file and its schema; a reader never writes it.
  expect(await Bun.file(feedsPath(s)).exists()).toBe(false);
  mkdirSync(s.env.BLOG_DATA_DIR, { recursive: true });
  await Bun.write(feedsPath(s), "");
  expect(feedClusters(s.env)).toEqual([]);
  expect(Bun.file(feedsPath(s)).size).toBe(0);
});
