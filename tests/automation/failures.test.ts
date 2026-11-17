import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { run } from "../../automation/worker";
import { dailyKey, fixture, swallow } from "./fixture";

test.each([
  ["invalid", "invalid-external-data", "retryable"],
  ["rate", "http-429", "retryable"],
  ["timeout", "http-timeout-or-cancelled", "retryable"],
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
  expect(f.wp.posts).toEqual([]);
});

test("restyled source records and quotes (gemini-app models) still publish verbatim provenance", async () => {
  const f = await fixture();
  f.state.model = "linkified";
  await run({ command: "daily" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [article] = store.content.listApproved();
  expect(article?.sources.map((s) => s.url)).toEqual([`${f.server.url}source`]);
  expect(article?.evidence.every((e) => !e.quote.includes("“"))).toBe(true);
  expect(f.wp.posts).toHaveLength(1);
});

test("an evidence quote pasted far past the excerpt limit falls back to a verbatim quote", async () => {
  const f = await fixture();
  f.state.model = "pasted";
  await run({ command: "daily" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const [article] = store.content.listApproved();
  expect(article?.evidence.every((e) => e.quote.length <= 2000)).toBe(true);
  expect(f.wp.posts).toHaveLength(1);
});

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
  ["## 내용\n문서 식별자 기준으로 정리합니다.", "internal-metadata-in-output"],
  ["## 내용\ngemini-app-4-argon 모델이 정리했습니다.", "internal-metadata-in-output"],
])("rejects generated executable or unsupported Markdown: %s", async (markdown, code) => {
  const f = await fixture();
  f.state.markdown = markdown;
  await run({ command: "daily" }, f.env).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())?.error).toBe(code);
  expect(store.content.listApproved()).toEqual([]);
  expect(f.wp.posts).toEqual([]);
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

test("missing WordPress credentials fail before collecting or generating", async () => {
  const f = await fixture();
  const { WP_APP_PASSWORD: _password, ...env } = f.env;
  await run({ command: "daily" }, env).catch(swallow);
  using store = new BlogStore({ root: env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())?.error).toBe("wordpress-not-configured");
  expect({ sources: store.content.listSources(), generated: f.state.generationCount }).toEqual({
    sources: [],
    generated: 0,
  });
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

test("CLI missing credentials exits nonzero with a sanitized actionable status", async () => {
  const f = await fixture();
  const child = Bun.spawn([process.execPath, "run", "automation/cli.ts", "daily"], {
    env: {
      ...process.env,
      BLOG_DATA_DIR: f.env.BLOG_DATA_DIR,
      SOURCE_CONFIG_PATH: f.env.SOURCE_CONFIG_PATH,
      WP_USER: "fixture-writer",
      WP_APP_PASSWORD: "fixture-app-password",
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
