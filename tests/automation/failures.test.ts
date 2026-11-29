import { createServer, connect } from "node:net";
import { expect, onTestFinished, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { settings } from "../../automation/config";
import { run } from "../../automation/worker";
import { dailyKey, fixture, swallow } from "./fixture";

test.each([
  ["invalid", "invalid-model-output", "retryable"],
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
  ["## 내용\ngemini-4-neon 모델이 정리했습니다.", "internal-metadata-in-output"],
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

function dailyCli(env: NodeJS.ProcessEnv) {
  return Bun.spawn([process.execPath, "automation/cli.ts", "daily"], {
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("CLI stops retries after a permanent failure and recognizes its replay", async () => {
  const f = await fixture();
  const env = {
    BLOG_DATA_DIR: f.env.BLOG_DATA_DIR,
    SOURCE_CONFIG_PATH: f.env.SOURCE_CONFIG_PATH,
    WP_USER: "fixture-writer",
    WP_APP_PASSWORD: "fixture-app-password",
    LLM_API_KEY: "",
    PUBLISH_PERIOD: "day",
  };
  for (const code of ["model-not-configured", "job-already-failed"]) {
    const child = dailyCli(env);
    expect((await new Response(child.stderr).text()).trim()).toBe(
      JSON.stringify({ status: "failed", code }),
    );
    expect(await child.exited).toBe(42);
  }
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "failed",
    error: "model-not-configured",
    attempt: 1,
  });
});

test("CLI can retry a busy lease and publish in the same hourly job", async () => {
  const f = await fixture();
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const env = {
    ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    PUBLISH_PERIOD: "hour",
  };
  const lease = store.acquire("another-worker");
  try {
    const child = dailyCli(env);
    expect((await new Response(child.stderr).text()).trim()).toBe(
      '{"status":"failed","code":"storage-busy"}',
    );
    expect(await child.exited).toBe(1);
  } finally {
    store.release(lease);
  }
  const retry = dailyCli(env);
  expect(await retry.exited).toBe(0);
  expect(f.wp.posts).toHaveLength(1);
});

test("a run with a lease wait publishes once the other worker releases the lease", async () => {
  const f = await fixture();
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const lease = store.acquire("another-worker");
  // The first acquire attempt runs synchronously inside run(), before this release.
  const result = run({ command: "daily" }, { ...f.env, LEASE_WAIT_MS: 10_000 });
  store.release(lease);
  await result;
  expect(f.wp.posts).toHaveLength(1);
});

test("CLI cancelled by SIGTERM records a retryable attempt and frees the lease at once", async () => {
  const f = await fixture();
  f.state.model = "timeout";
  const stalled = Promise.withResolvers<void>();
  f.state.onStall = stalled.resolve;
  const child = dailyCli({
    ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    LLM_TIMEOUT_MS: "600000",
  });
  await stalled.promise;
  child.kill("SIGTERM");
  expect(await child.exited).toBe(1);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())).toMatchObject({
    status: "retryable",
    error: "http-timeout-or-cancelled",
  });
  // A lease left behind would refuse this as busy for the rest of its 15 minutes.
  expect(() => store.release(store.acquire("next-run"))).not.toThrow();
});

test("a model that timed out is not asked again in the same run", async () => {
  const f = await fixture();
  f.state.stalledModels = [f.env.LLM_MODEL];
  // The short draft needs an expansion, so the run makes a second article call.
  f.state.expandedRepeats = 20;
  await run(
    { command: "daily" },
    {
      ...f.env,
      MIN_ARTICLE_CHARS: 300,
      LLM_TIMEOUT_MS: 50,
      LLM_FALLBACK_MODEL: ["fixture-fallback"],
    },
  );
  // Draft: the primary stalls and is resent once, then the fallback answers. Expansion: fallback only.
  expect(f.state.models).toEqual([
    f.env.LLM_MODEL,
    f.env.LLM_MODEL,
    "fixture-fallback",
    "fixture-fallback",
  ]);
  expect(f.wp.posts).toHaveLength(1);
});

test("CLI logs a redacted error name and message before the final JSON line", async () => {
  const f = await fixture();
  const secret = "fixture-secret-in-path";
  const child = dailyCli({
    BLOG_DATA_DIR: f.env.BLOG_DATA_DIR,
    SOURCE_CONFIG_PATH: `${f.env.BLOG_DATA_DIR}/missing/${secret}/${"x".repeat(400)}`,
    WP_USER: "fixture-writer",
    WP_APP_PASSWORD: "fixture-app-password",
    LLM_API_KEY: secret,
  });
  const stderr = await new Response(child.stderr).text();
  const [diagnostic = "", outcome] = stderr.trim().split("\n");
  expect(await child.exited).toBe(42);
  expect(diagnostic).toMatch(/^Worker error: \w+Error: |^Worker error: Error: /);
  expect(diagnostic).toContain("[redacted]");
  expect(diagnostic.length).toBeLessThanOrEqual(314);
  expect(stderr).not.toContain(secret);
  expect(stderr).not.toContain(f.env.BLOG_DATA_DIR);
  expect(outcome).toBe('{"status":"failed","code":"worker-operational-failure"}');
  expect(stderr.trimEnd().endsWith(outcome ?? "")).toBe(true);
});

test("CLI names the unreachable host when a connection fails", async () => {
  const f = await fixture();
  const closed = Bun.serve({ port: 0, fetch: () => new Response() });
  const host = `127.0.0.1:${closed.port}`;
  await closed.stop(true);
  const child = dailyCli({
    ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    LLM_BASE_URL: `http://${host}/v1`,
    LLM_NETWORK_RETRY_MS: "20",
    TELEGRAM_DIR: `${f.env.BLOG_DATA_DIR}/no-telegram`,
  });
  const lines = (await new Response(child.stderr).text()).trim().split("\n");
  const timings = lines.filter((line) => line.startsWith('{"status":"timing"'));
  const [diagnostic, outcome] = lines.slice(timings.length);
  expect(await child.exited).toBe(1);
  // Each of the three model attempts reports its own duration and failure code.
  expect(timings.map((line) => JSON.parse(line))).toEqual(
    Array.from({ length: 3 }, () => ({
      status: "timing",
      call: "article.md:draft",
      outcome: "http-network-or-redirect",
      ms: expect.any(Number),
    })),
  );
  expect(diagnostic).toStartWith(`Worker error: WorkerError: http-network-or-redirect (${host}: `);
  expect(outcome).toBe('{"status":"failed","code":"http-network-or-redirect"}');
});

test("CLI names the parse failure behind invalid-model-output", async () => {
  const f = await fixture();
  f.state.model = "prose";
  const child = dailyCli({
    ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    TELEGRAM_DIR: `${f.env.BLOG_DATA_DIR}/no-telegram`,
  });
  const lines = (await new Response(child.stderr).text())
    .trim()
    .split("\n")
    .filter((line) => !line.startsWith('{"status":"timing"'));
  expect(await child.exited).toBe(1);
  expect(lines).toEqual([
    expect.stringMatching(/^Worker error: WorkerError: invalid-model-output \(SyntaxError: /),
    '{"status":"failed","code":"invalid-model-output"}',
  ]);
});

test("LLM_STRICT_JSON=false asks for plain JSON mode and still publishes", async () => {
  const f = await fixture();
  await run({ command: "daily" }, { ...f.env, LLM_STRICT_JSON: false });
  expect(f.wp.posts).toHaveLength(1);
  expect(f.state.responseFormats.length).toBeGreaterThan(0);
  expect(new Set(f.state.responseFormats)).toEqual(new Set(["json_object"]));
});

test("a model request that never answers is retried and the post still publishes", async () => {
  const f = await fixture();
  f.state.model = "timeout-once";
  await run({ command: "daily" }, { ...f.env, LLM_TIMEOUT_MS: 200 });
  expect(f.state.generationCount).toBe(2);
  expect(f.wp.posts).toHaveLength(1);
});

test("a model connection dropped by a restarting proxy is retried after a pause and publishes", async () => {
  const f = await fixture();
  // The first connection is reset like a proxy mid-restart; later ones reach the fixture server.
  let connections = 0;
  const proxy = createServer((socket) => {
    if (++connections === 1) {
      socket.destroy();
      return;
    }
    const upstream = connect(f.server.port ?? 0, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void proxy.close());
  const address = proxy.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await run(
    { command: "daily" },
    { ...f.env, LLM_BASE_URL: `http://127.0.0.1:${port}`, LLM_NETWORK_RETRY_MS: 20 },
  );
  expect(connections).toBeGreaterThan(1);
  expect(f.wp.posts).toHaveLength(1);
});

test("a model id the gateway no longer serves falls back to LLM_FALLBACK_MODEL and publishes", async () => {
  const f = await fixture();
  f.state.unknownModels = [f.env.LLM_MODEL];
  await run({ command: "daily" }, { ...f.env, LLM_FALLBACK_MODEL: ["fixture-fallback"] });
  expect(f.wp.posts).toHaveLength(1);
  // The primary is asked first on every call; its 400 is not retried before the fallback.
  expect(f.state.models).toEqual([f.env.LLM_MODEL, "fixture-fallback"]);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved().map((a) => a.generation.model)).toEqual(["fixture-fallback"]);
});

test("fallback models are asked in order until one answers", async () => {
  const f = await fixture();
  f.state.unknownModels = [f.env.LLM_MODEL, "fixture-first"];
  const chain = settings({ LLM_FALLBACK_MODEL: " fixture-first , fixture-second ," });
  await run({ command: "daily" }, { ...f.env, LLM_FALLBACK_MODEL: chain.LLM_FALLBACK_MODEL });
  expect(f.wp.posts).toHaveLength(1);
  expect(f.state.models).toEqual([f.env.LLM_MODEL, "fixture-first", "fixture-second"]);
});

test("replies wrapped in a Markdown code fence still publish", async () => {
  const f = await fixture();
  f.state.fencedReplies = true;
  await run({ command: "daily" }, f.env);
  expect(f.wp.posts).toHaveLength(1);
});

test("a failing last fallback model reports its own failure", async () => {
  const f = await fixture();
  f.state.unknownModels = [f.env.LLM_MODEL, "fixture-first", "fixture-second"];
  await run(
    { command: "daily" },
    { ...f.env, LLM_FALLBACK_MODEL: ["fixture-first", "fixture-second"] },
  ).catch(swallow);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get(dailyKey())?.error).toBe("http-400");
  expect(f.state.models).toEqual([f.env.LLM_MODEL, "fixture-first", "fixture-second"]);
  expect(f.wp.posts).toEqual([]);
});

test("a model 400 fails at once without a retry", async () => {
  const f = await fixture();
  f.state.generationStatus[""] = 400;
  const error = await run({ command: "daily" }, { ...f.env, LLM_NETWORK_RETRY_MS: 20 }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(f.state.generationCount).toBe(1);
  expect(f.wp.posts).toEqual([]);
});
