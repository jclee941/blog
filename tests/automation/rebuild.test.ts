import { expect, test } from "bun:test";
import { cp, mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BlogStore, ReleaseIdSchema } from "../../src/core";
import type { Settings } from "../../automation/config";
import { run } from "../../automation/worker";
import { serve } from "../../automation/server";
import { fixture } from "./fixture";

async function page(env: Settings, path: string) {
  const web = serve(env);
  try {
    const response = await fetch(new URL(path, web.url));
    return { status: response.status, text: await response.text() };
  } finally {
    await web.stop(true);
  }
}

/** Runs `work` with the worker's cwd at a copy of this project plus one extra Astro page. */
async function withPage<T>(root: string, astro: string, work: () => Promise<T>): Promise<T> {
  const project = join(root, `project-${crypto.randomUUID()}`);
  await mkdir(project);
  for (const path of ["astro.config.ts", "package.json", "tsconfig.json", "bun.lock"]) {
    await cp(resolve(path), join(project, path));
  }
  for (const path of ["src", "public", "db"]) {
    await cp(resolve(path), join(project, path), { recursive: true });
  }
  await symlink(resolve("node_modules"), join(project, "node_modules"));
  await Bun.write(join(project, "src/pages/rebuild-marker.astro"), astro);
  const original = process.cwd();
  process.chdir(project);
  try {
    return await work();
  } finally {
    process.chdir(original);
  }
}

test("rebuild is a no-op until site env changes, then serves new output from a new release", async () => {
  const f = await fixture();
  const published = await run({ command: "daily" }, f.env);
  expect(await run({ command: "rebuild" }, f.env)).toBe(published);
  const previous = process.env["GOOGLE_SITE_VERIFICATION"];
  process.env["GOOGLE_SITE_VERIFICATION"] = "fixture-verification-token";
  try {
    const rebuilt = await run({ command: "rebuild" }, f.env);
    expect(rebuilt).not.toBe(published);
    expect((await page(f.env, "/")).text).toContain("fixture-verification-token");
    expect(await run({ command: "rebuild" }, f.env)).toBe(rebuilt);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    expect(store.releases.active()?.id).toBe(ReleaseIdSchema.parse(rebuilt));
  } finally {
    if (previous === undefined) delete process.env["GOOGLE_SITE_VERIFICATION"];
    else process.env["GOOGLE_SITE_VERIFICATION"] = previous;
  }
  expect(f.state.generationCount).toBe(1);
});

test("rebuild after a template change publishes the new page and keeps the articles", async () => {
  const f = await fixture();
  const published = await run({ command: "daily" }, f.env);
  const rebuilt = await withPage(f.root, "<p>template revision two</p>", () =>
    run({ command: "rebuild" }, f.env),
  );
  expect(rebuilt).not.toBe(published);
  expect((await page(f.env, "/rebuild-marker/")).text).toContain("template revision two");
  expect((await page(f.env, "/")).text).toContain("자동화 실행 first");
});

test("rebuild with zero approved articles promotes a servable editorial site", async () => {
  const f = await fixture();
  const rebuilt = await run({ command: "rebuild" }, f.env);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.releases.active()?.id).toBe(ReleaseIdSchema.parse(rebuilt));
  expect(store.content.listApproved()).toEqual([]);
  expect((await page(f.env, "/readyz")).status).toBe(200);
  expect((await page(f.env, "/about/")).status).toBe(200);
  expect(f.state.generationCount).toBe(0);
});

test("a failed rebuild leaves the previous release serving", async () => {
  const f = await fixture();
  const published = await run({ command: "daily" }, f.env);
  const failure = await withPage(
    f.root,
    '---\nthrow new Error("broken template");\n---\n<p>never</p>',
    () =>
      run({ command: "rebuild" }, f.env).then(
        () => null,
        (error: unknown) => error,
      ),
  );
  expect(failure).toBeInstanceOf(Error);
  using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
  expect(store.releases.active()?.id).toBe(ReleaseIdSchema.parse(published));
  const home = await page(f.env, "/");
  expect(home).toEqual({ status: 200, text: expect.stringContaining("자동화 실행 first") });
});
