import { expect, test, onTestFinished } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "../../automation/server";
import { fixture } from "./fixture";

test("static serving confines public paths and never reveals private files or symlinks", async () => {
  const f = await fixture();
  await mkdir(f.env.BLOG_INITIAL_SITE);
  await Bun.write(join(f.env.BLOG_INITIAL_SITE, "index.html"), "<h1>Public</h1>");
  await Bun.write(join(f.env.BLOG_INITIAL_SITE, "404.html"), "<h1>Missing</h1>");
  await Bun.write(join(f.root, "secret"), "fixture-private");
  await symlink(join(f.root, "secret"), join(f.env.BLOG_INITIAL_SITE, "leak.txt"));
  const web = serve(f.env);
  onTestFinished(() => web.stop(true));
  const paths = [
    "/drafts/test",
    "/sources/test",
    "/state.sqlite",
    "/backups/test",
    "/articles.json",
    "/.env",
    "/%2e%2e%2fsecret",
    "/leak.txt",
    "/missing",
  ];
  for (const path of paths) {
    const response = await fetch(new URL(path, web.url));
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("fixture-private");
  }
  const head = await fetch(web.url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect((await fetch(new URL("/readyz", web.url))).status).toBe(200);
});

test("a NUL byte in the decoded path is a client error and the server stays healthy", async () => {
  const f = await fixture();
  await mkdir(f.env.BLOG_INITIAL_SITE);
  await Bun.write(join(f.env.BLOG_INITIAL_SITE, "index.html"), "<h1>Public</h1>");
  const web = serve(f.env);
  onTestFinished(() => web.stop(true));
  for (const path of ["/%00", "/a%00b/", "/%00.html"]) {
    expect((await fetch(new URL(path, web.url))).status).toBe(400);
  }
  expect((await fetch(new URL("/healthz", web.url))).status).toBe(200);
  expect((await fetch(new URL("/readyz", web.url))).status).toBe(200);
});

test("readiness fails without an actual public index while liveness remains healthy", async () => {
  const f = await fixture();
  const web = serve(f.env);
  onTestFinished(() => web.stop(true));
  expect((await fetch(new URL("/readyz", web.url))).status).toBe(503);
  expect((await fetch(new URL("/healthz", web.url))).status).toBe(200);
});

test("dangling current pointer fails closed instead of serving the initial site", async () => {
  const f = await fixture();
  await mkdir(f.env.BLOG_DATA_DIR);
  await symlink(
    "releases/123e4567-e89b-42d3-a456-426614174000",
    join(f.env.BLOG_DATA_DIR, "current"),
  );
  await Bun.write(join(f.env.BLOG_INITIAL_SITE, "index.html"), "Initial");
  const web = serve(f.env);
  onTestFinished(() => web.stop(true));
  expect((await fetch(new URL("/readyz", web.url))).status).toBe(503);
});

test("readiness rejects a symlink instead of claiming an unsafe index is readable", async () => {
  const f = await fixture();
  await mkdir(f.env.BLOG_INITIAL_SITE);
  await Bun.write(join(f.root, "private-index"), "Private");
  await symlink(join(f.root, "private-index"), join(f.env.BLOG_INITIAL_SITE, "index.html"));
  const web = serve(f.env);
  onTestFinished(() => web.stop(true));
  expect((await fetch(new URL("/readyz", web.url))).status).toBe(503);
});
