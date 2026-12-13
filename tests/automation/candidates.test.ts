import { expect, onTestFinished, spyOn, test } from "bun:test";
import { ArticleIdSchema, BlogStore, StorageError } from "../../src/core";
import { selectArticle } from "../../automation/candidates";
import { settings } from "../../automation/config";
import { WorkerError } from "../../automation/http";
import { failureCode, run } from "../../automation/worker";
import { dailyKey, fixture, REQUIRED_ENV } from "./fixture";

const A = "새로운 우주 관측 장비";
const B = "프로농구 경기 소식";
const PAGE = `<article><p>${"예약 작업은 동시 실행을 제어해야 합니다. ".repeat(20)}</p></article>`;

async function candidatesFixture() {
  const f = await fixture();
  f.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel>${[
    [A, "a", "1000"],
    [B, "b", "500"],
  ]
    .map(
      ([keyword, prefix, traffic]) =>
        `<item><title>${keyword}</title><ht:approx_traffic>${traffic}+</ht:approx_traffic>${[1, 2].map((i) => `<ht:news_item><ht:news_item_title>${keyword}</ht:news_item_title><ht:news_item_url>${f.server.url}news/${prefix}${i}</ht:news_item_url></ht:news_item>`).join("")}</item>`,
    )
    .join("")}</channel></rss>`;
  f.state.news = { a1: PAGE, a2: PAGE, b1: PAGE, b2: PAGE };
  return { ...f, env: { ...f.env, TOPIC_MODE: "trends" as const } };
}

test.each(["generation", "validation"] as const)(
  "a candidate's %s redirect failure allows the next candidate to publish",
  async (stage) => {
    const f = await candidatesFixture();
    switch (stage) {
      case "generation":
        f.state.generationStatus[A] = 302;
        break;
      case "validation":
        f.state.newsAfterGeneration["a1"] = {
          after: 1,
          response: "https://example.invalid/refused",
        };
        break;
      default:
        assertNever(stage);
    }
    await run({ command: "daily" }, f.env);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
      `${f.server.url}news/b1`,
      `${f.server.url}news/b2`,
    ]);
    expect(f.wp.posts).toHaveLength(1);
  },
);

test.each(["preparation", "generation", "validation"] as const)(
  "transient-only %s failures keep the scheduled job retryable and candidates reusable",
  async (stage) => {
    const f = await candidatesFixture();
    switch (stage) {
      case "preparation":
        f.state.news = { a1: 503, a2: 503, b1: 503, b2: 503 };
        break;
      case "generation":
        f.state.generationStatus = { [A]: 503, [B]: 503 };
        break;
      case "validation":
        f.state.newsAfterGeneration = {
          a1: { after: 1, response: 503 },
          b1: { after: 2, response: 503 },
        };
        break;
      default:
        assertNever(stage);
    }
    const failure = await run({ command: "daily" }, f.env).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "all-candidates-transient", transient: true });
    expect(failure).toHaveProperty("rejected", [
      { keyword: A, code: "http-503" },
      { keyword: B, code: "http-503" },
    ]);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.jobs.get(dailyKey())).toMatchObject({ status: "retryable" });
    f.state.news = { a1: PAGE, a2: PAGE, b1: PAGE, b2: PAGE };
    f.state.generationStatus = {};
    f.state.newsAfterGeneration = {};
    await run({ command: "daily" }, f.env);
    expect(f.wp.posts).toHaveLength(1);
  },
);

test("a permanent source rejection does not discard another candidate's transient retry", async () => {
  const f = await candidatesFixture();
  f.state.news["a1"] = 403;
  f.state.generationStatus[B] = 503;
  const failure = await run({ command: "daily" }, f.env).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: "remaining-candidates-transient",
    transient: true,
    rejected: [
      { keyword: A, code: "http-403" },
      { keyword: B, code: "http-503" },
    ],
  });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())?.status).toBe("retryable");
  f.state.news["a1"] = PAGE;
  f.state.generationStatus = {};
  await run({ command: "daily" }, f.env);
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", attempt: 2 });
  expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
    `${f.server.url}news/b1`,
    `${f.server.url}news/b2`,
  ]);
});

test.each([401, 403, 404, 405, 415])(
  "shared model credential or endpoint error %s propagates instead of exhausting candidates",
  async (status) => {
    const f = await candidatesFixture();
    f.state.generationStatus[A] = status;
    const failure = await run({ command: "daily" }, f.env).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: `http-${status}`,
    });
    expect(f.state.generationCount).toBe(1);
  },
);

test("a source's forbidden response is local to its candidate", async () => {
  const f = await candidatesFixture();
  f.state.newsAfterGeneration["a1"] = { after: 1, response: 403 };
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts).toHaveLength(1);
});

function googleNewsFeed(
  f: Awaited<ReturnType<typeof candidatesFixture>>,
  topics: [string, string][],
) {
  f.google.feed = `<rss><channel>${topics
    .map(
      ([headline, prefix]) =>
        `<item><title>${headline}</title><description><![CDATA[<ol>${[1, 2]
          .map(
            (i) =>
              `<li><a href="${f.server.url}rss/articles/${prefix}${i}?oc=5">${headline}</a><font>언론사 ${i}</font></li>`,
          )
          .join("")}</ol>]]></description></item>`,
    )
    .join("")}</channel></rss>`;
  for (const [, prefix] of topics) {
    for (const i of [1, 2])
      f.google.publishers[`${prefix}${i}`] = `${f.server.url}news/${prefix}${i}`;
  }
}

test("an invalid Trends safety reply leaves the job retryable and allows Google News to publish", async () => {
  const f = await candidatesFixture();
  const env = { ...f.env, GOOGLE_NEWS_FALLBACK: true };
  f.state.invalidClassificationFor = A;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());

  const failure = await run({ command: "daily" }, env).catch((error: unknown) => error);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "retryable",
    result: null,
    error: "all-candidates-transient",
  });
  expect(failure).toMatchObject({ transient: true });
  expect(f.google.sections).toHaveLength(6);
  expect(f.wp.posts).toHaveLength(0);
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    expect.objectContaining({
      code: "phase-rejected",
      phase: "trends",
      cause: "invalid-model-output",
    }),
  ]);

  googleNewsFeed(f, [[B, "b"]]);
  const result = await run({ command: "daily" }, env);
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", attempt: 2, result });
  expect(f.wp.posts.map(({ id }) => String(id))).toEqual([result]);
});

test("a Google News cluster publishes in the same run after an invalid Trends safety reply", async () => {
  const f = await candidatesFixture();
  f.state.invalidClassificationFor = A;
  googleNewsFeed(f, [[B, "b"]]);
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());

  const result = await run({ command: "daily" }, { ...f.env, GOOGLE_NEWS_FALLBACK: true });
  expect(f.wp.posts.map(({ id }) => String(id))).toEqual([result]);
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    expect.objectContaining({ code: "phase-rejected", phase: "trends" }),
  ]);
});

test("invalid candidate preparation data is recorded without failing the daily job", async () => {
  const f = await candidatesFixture();
  // The feed parses the finite count before applying the traffic multiplier. The pick rejects Infinity.
  f.state.feed = f.state.feed.replace("1000+", `${"9".repeat(308)}M+`);
  f.state.news["b1"] = 403;

  const result = await run({ command: "daily" }, f.env);
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [
      { keyword: A, code: "invalid-external-data" },
      { keyword: B, code: "http-403" },
    ],
  });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", result });
  expect(f.wp.posts).toHaveLength(0);
});

test("model gateway HTTP 400 leaves exhausted candidates reusable on a retry", async () => {
  const f = await candidatesFixture();
  f.state.generationStatus = { [A]: 400, [B]: 400 };

  const failure = await run({ command: "daily" }, f.env).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: "all-candidates-transient",
    transient: true,
    rejected: [
      { keyword: A, code: "http-400" },
      { keyword: B, code: "http-400" },
    ],
  });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "retryable",
    result: null,
    error: "all-candidates-transient",
  });
  expect(f.wp.posts).toHaveLength(0);

  f.state.generationStatus = {};
  const result = await run({ command: "daily" }, f.env);
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", attempt: 2, result });
  expect(f.wp.posts.map(({ id }) => String(id))).toEqual([result]);
});

test("a Google News candidate generation failure allows its next cluster to publish", async () => {
  const f = await candidatesFixture();
  f.state.feed = "<rss><channel><title>Empty Trends</title></channel></rss>";
  googleNewsFeed(f, [
    [A, "a"],
    [B, "b"],
  ]);
  f.state.generationStatus[A] = 302;
  await run({ command: "daily" }, { ...f.env, GOOGLE_NEWS_FALLBACK: true });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
    `${f.server.url}news/b1`,
    `${f.server.url}news/b2`,
  ]);
});

test("a citation redirected within its domain is reachable during candidate validation", async () => {
  const f = await candidatesFixture();
  f.state.feed = f.state.feed.replaceAll("127.0.0.1", "localhost");
  f.state.newsAfterGeneration["a1"] = {
    after: 1,
    response: `${f.server.url}news/a2`.replace("127.0.0.1", "localhost"),
  };
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts).toHaveLength(1);
  expect(f.state.generationCount).toBe(1);
});

test.each([
  ["economy", { [B]: "economy", [A]: "tech" }, "b"],
  ["none", { [B]: "economy", [A]: "tech" }, "a"],
  ["economy", { [A]: "tech", [B]: "sports" }, "a"],
] as const)(
  "priority %s with classifier categories %o publishes the candidate from news/%s",
  async (priority, categories, prefix) => {
    const f = await candidatesFixture();
    f.state.modelCategories = categories;
    await run({ command: "daily" }, { ...f.env, TOPIC_PRIORITY: priority });
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
      `${f.server.url}news/${prefix}1`,
      `${f.server.url}news/${prefix}2`,
    ]);
  },
);

test.each([
  [["entertainment", "sports"], { [A]: "entertainment", [B]: "tech" }, "b"],
  [["entertainment", "sports"], { [A]: "sports", [B]: "economy" }, "b"],
  [[], { [A]: "entertainment", [B]: "tech" }, "a"],
] as const)(
  "excluded categories %o with classifier categories %o publish the candidate from news/%s",
  async (exclude, categories, prefix) => {
    const f = await candidatesFixture();
    f.state.modelCategories = categories;
    await run(
      { command: "daily" },
      { ...f.env, TOPIC_PRIORITY: "none", TOPIC_EXCLUDE: [...exclude] },
    );
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
      `${f.server.url}news/${prefix}1`,
      `${f.server.url}news/${prefix}2`,
    ]);
  },
);

function assertNever(value: never): never {
  throw new Error(`unexpected test stage ${String(value)}`);
}

test.each(["abort", "storage"] as const)(
  "%s failures propagate their original reason without trying another candidate",
  async (mode) => {
    const f = await candidatesFixture();
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    const lease = store.acquire("propagation");
    const cancellation = new AbortController();
    const reason =
      mode === "abort"
        ? new DOMException("cancelled", "AbortError")
        : new StorageError("busy", "lease failure");
    let writes = 0;
    try {
      const failure = await selectArticle(
        { store, lease, env: f.env, signal: cancellation.signal },
        ArticleIdSchema.parse("propagation"),
        async () => {
          writes++;
          switch (mode) {
            case "abort":
              cancellation.abort(reason);
              throw new WorkerError("http-timeout-or-cancelled", true);
            case "storage":
              throw reason;
            default:
              return assertNever(mode);
          }
        },
      ).catch((error: unknown) => error);
      expect(failure).toBe(reason);
      expect(failureCode(failure)).toBe(
        mode === "abort" ? "http-timeout-or-cancelled" : "storage-busy",
      );
      expect(writes).toBe(1);
    } finally {
      store.release(lease);
    }
  },
);

test("TOPIC_REQUIRE_LASTING selects only lasting candidates and skips quiet days cleanly", async () => {
  const f = await candidatesFixture();
  f.state.modelLasting = [B];
  await run({ command: "daily" }, { ...f.env, TOPIC_REQUIRE_LASTING: true });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved().flatMap((a) => a.sources.map((s) => s.url))).toEqual([
    `${f.server.url}news/b1`,
    `${f.server.url}news/b2`,
  ]);

  const quiet = await candidatesFixture();
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const skipped = await run(
    { command: "daily" },
    { ...quiet.env, TOPIC_REQUIRE_LASTING: true, GOOGLE_NEWS_FALLBACK: false },
  );
  expect(JSON.parse(skipped)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [],
  });
  expect(quiet.wp.posts).toHaveLength(0);
  expect(quiet.state.generationCount).toBe(0);
});

test("writer output in an excluded category is rejected before publishing", async () => {
  const f = await candidatesFixture();
  f.state.trendCategory = "tech";
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const result = await run(
    { command: "daily" },
    { ...f.env, TOPIC_EXCLUDE: ["entertainment", "sports", "tech", "life"] },
  );
  expect(JSON.parse(result)).toEqual({
    status: "skipped",
    code: "no-eligible-trend",
    rejected: [
      { keyword: A, code: "excluded-category" },
      { keyword: B, code: "excluded-category" },
    ],
  });
  expect(warning.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
    expect.objectContaining({ code: "candidate-rejected", keyword: A, cause: "excluded-category" }),
  );
  expect(f.wp.posts).toHaveLength(0);
});

test("TOPIC_EXCLUDE rejects configurations that exclude every category", () => {
  expect(() =>
    settings({ ...REQUIRED_ENV, TOPIC_EXCLUDE: "entertainment,sports,economy,society,tech,life" }),
  ).toThrow("TOPIC_EXCLUDE must leave at least one category enabled");
});
