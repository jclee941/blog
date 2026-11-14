import { expect, test } from "bun:test";
import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ArticleIdSchema, BlogStore, ReleaseIdSchema } from "../../src/core";
import { run } from "../../automation/worker";
import { serve } from "../../automation/server";
import { fixture } from "./fixture";
import { z } from "zod";

test("daily generation publishes real static output and duplicate runs replay one release", async () => {
  const f = await fixture();
  const child = Bun.spawn([process.execPath, "run", "job:daily"], {
    env: {
      ...process.env,
      ...Object.fromEntries(Object.entries(f.env).map(([key, value]) => [key, String(value)])),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const diagnostic = await new Response(child.stderr).text();
  expect({ code: await child.exited, error: diagnostic.includes('"status":"failed"') }).toEqual({
    code: 0,
    error: false,
  });
  const release = z.object({ result: ReleaseIdSchema }).parse(JSON.parse(output)).result;
  const repeated = await run({ command: "daily" }, f.env);
  expect(repeated).toBe(release);
  expect(f.state.generationCount).toBe(1);
  const web = serve(f.env);
  try {
    const response = await fetch(new URL("/", web.url));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("자동화 실행 first");
  } finally {
    await web.stop(true);
  }
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.content.listApproved().length).toBe(1);
});

test("transient generation failure retries the same job rather than succeeding without content", async () => {
  const f = await fixture();
  f.state.model = "rate";
  await run({ command: "daily" }, f.env).catch((error: unknown) => {
    if (!(error instanceof Error)) throw error;
  });
  f.state.model = "valid";
  await run({ command: "daily" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const job = store.jobs.get(`daily:${new Date().toISOString().slice(0, 10)}`);
  expect({ attempt: job?.attempt, status: job?.status }).toEqual({
    attempt: 2,
    status: "succeeded",
  });
});

test("interrupted publication resumes its saved draft without another model call", async () => {
  const f = await fixture();
  const day = new Date().toISOString().slice(0, 10);
  await run({ command: "daily" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const lease = store.acquire("interrupted-publication");
  store.jobs.claim(lease, { key: "manual-interruption", kind: "publish" });
  const interrupted = store.releases.begin(lease);
  store.release(lease);
  await run({ command: "publish", articleId: `daily-${day}`, key: "manual-interruption" }, f.env);
  expect(f.state.generationCount).toBe(1);
  expect(store.jobs.get("manual-interruption")?.attempt).toBe(2);
  expect(store.releases.get(interrupted.id)?.status).toBe("aborted");
  expect(store.releases.active()?.status).toBe("active");
});

test("refresh keeps the article URL and publication date while serving new content", async () => {
  const f = await fixture();
  await run({ command: "daily" }, f.env);
  const id = ArticleIdSchema.parse(`daily-${new Date().toISOString().slice(0, 10)}`);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  const before = store.content.getArticle(id);
  const web = serve(f.env);
  f.state.revision = "second";
  try {
    await run({ command: "refresh", articleId: id, key: "refresh-v2" }, f.env);
    const after = store.content.getArticle(id);
    expect({ slug: after?.slug, publishedAt: after?.publishedAt }).toEqual({
      slug: before?.slug,
      publishedAt: before?.publishedAt,
    });
    expect(await (await fetch(new URL(`/articles/${id}/`, web.url))).text()).toContain("second");
  } finally {
    await web.stop(true);
  }
});

test("backup restores a published release and recovery permits further writes", async () => {
  const f = await fixture();
  await run({ command: "daily" }, f.env);
  const backup = await run({ command: "backup" }, f.env);
  const restored = join(f.root, "restored");
  await mkdir(restored);
  await cp(backup, restored, { recursive: true, verbatimSymlinks: true });
  const release = await run({ command: "recover" }, { ...f.env, BLOG_DATA_DIR: restored });
  using store = new BlogStore({ root: restored });
  expect(store.releases.active()?.id).toBe(ReleaseIdSchema.parse(release));
  expect(store.content.listApproved().map((a) => a.title)).toEqual(["자동화 실행 first"]);
});

test("failed refresh leaves the previous immutable release publicly available", async () => {
  const f = await fixture();
  const release = await run({ command: "daily" }, f.env);
  const id = `daily-${new Date().toISOString().slice(0, 10)}`;
  f.state.markdown = "<script>run()</script>";
  await run({ command: "refresh", articleId: id, key: "unsafe-refresh" }, f.env).catch(
    (error: unknown) => {
      if (!(error instanceof Error)) throw error;
    },
  );
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.releases.active()?.id).toBe(ReleaseIdSchema.parse(release));
  expect(store.jobs.get("unsafe-refresh")?.error).toBe("unsafe-markdown");
});

test("refresh retry reuses its generated draft after a transient link-check failure", async () => {
  const f = await fixture();
  await run({ command: "daily" }, f.env);
  const id = `daily-${new Date().toISOString().slice(0, 10)}`;
  f.state.revision = "second";
  f.state.source = "rate-after-refresh";
  await run({ command: "refresh", articleId: id, key: "refresh-retry" }, f.env).catch(
    (error: unknown) => {
      if (!(error instanceof Error)) throw error;
    },
  );
  f.state.source = "valid";
  await run({ command: "refresh", articleId: id, key: "refresh-retry" }, f.env);
  expect(f.state.generationCount).toBe(2);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.jobs.get("refresh-retry")?.status).toBe("succeeded");
});
