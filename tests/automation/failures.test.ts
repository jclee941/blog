import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

test.each([
  ["invalid", "invalid-external-data", "retryable"],
  ["rate", "http-429", "retryable"],
  ["timeout", "http-timeout-or-cancelled", "retryable"],
  ["unsupported", "unsupported-source", "failed"],
] as const)("generation %s blocks publication with %s", async (mode, code, status) => {
  const f = await fixture();
  f.state.model = mode;
  const env = { ...f.env, LLM_TIMEOUT_MS: 50 };
  const error = await run({ command: "daily" }, env).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  const job = store.jobs.get(`daily:${new Date().toISOString().slice(0, 10)}`);
  expect({ status: job?.status, code: job?.error }).toEqual({ status, code });
  expect(store.releases.active()).toBeNull();
});

const dailyKey = () => `daily:${new Date().toISOString().slice(0, 10)}`;
const swallow = (error: unknown) => {
  if (!(error instanceof Error)) throw error;
};

test("invalid model output recovers on the next same-day run with one article", async () => {
  const f = await fixture();
  f.state.model = "invalid";
  await run({ command: "daily" }, f.env).catch(swallow);
  f.state.model = "valid";
  await run({ command: "daily" }, f.env);
  expect(f.state.generationCount).toBe(2);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({ status: "succeeded", attempt: 2 });
  expect(store.content.listApproved()).toHaveLength(1);
});

test("rejected Markdown is never persisted, so the retry generates afresh", async () => {
  const f = await fixture();
  f.state.markdown = "<script>alert(1)</script>";
  await run({ command: "daily" }, f.env).catch(swallow);
  f.state.markdown = "";
  await run({ command: "daily" }, f.env);
  expect(f.state.generationCount).toBe(2);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved()).toHaveLength(1);
});

test("invalid model output fails permanently once attempts are exhausted", async () => {
  const f = await fixture();
  f.state.model = "invalid";
  const statuses: (string | undefined)[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    await run({ command: "daily" }, f.env).catch(swallow);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    statuses.push(store.jobs.get(dailyKey())?.status);
  }
  f.state.model = "valid";
  await run({ command: "daily" }, f.env).catch(swallow);
  expect(statuses).toEqual(["retryable", "retryable", "failed", "failed"]);
  expect(f.state.generationCount).toBe(3);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved()).toEqual([]);
});

test.each([
  ["<script>alert(1)</script>", "unsafe-markdown"],
  ["## 내용\n[외부](https://example.com/unsupported)", "unsupported-link"],
  ["## 내용\n근거 없는 주장입니다.", "missing-citation-link"],
  ["## 내용\n[참고](javascript:alert%281%29)", "unsafe-markdown"],
  ["## 내용\nfixture-only-key", "secret-in-output"],
])("rejects generated executable or unsupported Markdown: %s", async (markdown, code) => {
  const f = await fixture();
  f.state.markdown = markdown;
  await run({ command: "daily" }, f.env).catch((error: unknown) => {
    if (!(error instanceof Error)) throw error;
  });
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(`daily:${new Date().toISOString().slice(0, 10)}`)?.error).toBe(code);
  expect(store.content.listApproved()).toEqual([]);
});

test("missing model credentials fail explicitly before collecting or generating", async () => {
  const f = await fixture();
  const { LLM_API_KEY: _credential, ...env } = f.env;
  const error = await run({ command: "daily" }, env).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "model-not-configured" });
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(store.content.listSources()).toEqual([]);
});

test.each([
  ["large", "http-body-too-large"],
  ["rate", "http-429"],
  ["redirect", "http-302"],
])("source %s never reaches generation", async (mode, code) => {
  const f = await fixture();
  f.state.source = mode;
  const error = await run({ command: "daily" }, { ...f.env, SOURCE_MAX_BYTES: 1000 }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code });
  expect(f.state.generationCount).toBe(0);
});

test("unconfigured Google integrations persist explicit statuses and no measurements", async () => {
  const f = await fixture();
  await run({ command: "reports" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listIntegrations().map((i) => [i.provider, i.status])).toEqual([
    ["adsense", "disabled"],
    ["search-console", "not-configured"],
  ]);
  expect(store.content.listReports()).toEqual([]);
});

test("configured Google ingestion preserves API dimensions and numeric metrics", async () => {
  const f = await fixture();
  await run(
    { command: "reports" },
    {
      ...f.env,
      GOOGLE_CLIENT_ID: "fixture-client",
      GOOGLE_CLIENT_SECRET: "fixture-secret",
      GOOGLE_REFRESH_TOKEN: "fixture-consent",
      SEARCH_CONSOLE_SITE_URL: "sc-domain:blog.jclee.me",
      ADSENSE_ACCOUNT_ID: "accounts/pub-123456",
      ADSENSE_ENABLED: "true",
    },
  );
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const reports = store.content.listReports();
  expect(
    reports
      .map((r) => ({ provider: r.provider, dimensions: r.dimensions, metrics: r.metrics }))
      .sort((a, b) => a.provider.localeCompare(b.provider)),
  ).toEqual([
    {
      provider: "adsense",
      dimensions: { DATE: "2026-11-10" },
      metrics: { ESTIMATED_EARNINGS: 1.25 },
    },
    {
      provider: "search-console",
      dimensions: { date: "2026-11-10", page: "https://blog.jclee.me/articles/cron/" },
      metrics: { clicks: 2, impressions: 10, ctr: 0.2, position: 3 },
    },
  ]);
});

test("CLI missing credentials exits nonzero with a sanitized actionable status", async () => {
  const f = await fixture();
  const child = Bun.spawn([process.execPath, "run", "automation/cli.ts", "daily"], {
    env: {
      ...process.env,
      BLOG_DATA_DIR: f.env.BLOG_DATA_DIR,
      SOURCE_CONFIG_PATH: f.env.SOURCE_CONFIG_PATH,
      LLM_API_KEY: "",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(stderr).toContain("model-not-configured");
  expect(stderr).not.toContain("fixture-only-key");
});
