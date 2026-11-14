import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { BlogStore, currentRelease, loadBuildArticles } from "../../src/core";
import { article, builtFiles, fixture, sourceInput } from "./fixtures";

test("a release publishes only its frozen approved catalog and promotion is idempotent", () => {
  const { store, root } = fixture();
  const lease = store.acquire("publisher");
  const approved = article(store.content.saveSource(lease, sourceInput));
  store.content.approve(lease, approved);
  const build = store.releases.begin(lease);
  builtFiles(build, [approved.slug]);
  store.releases.prepare(lease, build.id);

  store.releases.promote(lease, build.id);
  store.releases.promote(lease, build.id);

  const current = currentRelease(root);
  expect(current?.id).toBe(build.id);
  expect(readFileSync(join(root, "current/public/index.html"), "utf8")).toBe(
    "Test fixture: index.html",
  );
  expect(loadBuildArticles(join(root, "current/articles.json"))).toEqual([approved]);
  expect(store.releases.active()?.id).toBe(build.id);
});

test("failed builds leave the prior public release and SQLite active state intact", () => {
  const { store, root } = fixture();
  const lease = store.acquire("publisher");
  const first = store.releases.begin(lease);
  builtFiles(first);
  store.releases.prepare(lease, first.id);
  store.releases.promote(lease, first.id);
  const failed = store.releases.begin(lease);
  builtFiles(failed);
  unlinkSync(join(failed.outputDir, "rss.xml"));

  expect(() => store.releases.prepare(lease, failed.id)).toThrow("Required public file");

  expect(currentRelease(root)?.id).toBe(first.id);
  expect(store.releases.active()?.id).toBe(first.id);
});

test("build input tampering cannot change the approved release snapshot", () => {
  const { store } = fixture();
  const lease = store.acquire("publisher");
  const approved = article(store.content.saveSource(lease, sourceInput));
  store.content.approve(lease, approved);
  const build = store.releases.begin(lease);
  builtFiles(build, [approved.slug]);
  writeFileSync(build.articlesPath, "[]");

  expect(() => store.releases.prepare(lease, build.id)).toThrow("approved article snapshot");
});

test("public symlinks cannot expose private state", () => {
  const { store, root } = fixture();
  const lease = store.acquire("publisher");
  const build = store.releases.begin(lease);
  builtFiles(build);
  symlinkSync(join(root, "state.sqlite"), join(build.outputDir, "leak.sqlite"));

  expect(() => store.releases.prepare(lease, build.id)).toThrow("symlinks");
});

test("prepared artifact tampering is rejected before changing the public pointer", () => {
  const { store, root } = fixture();
  const lease = store.acquire("publisher");
  const build = store.releases.begin(lease);
  builtFiles(build);
  store.releases.prepare(lease, build.id);
  writeFileSync(join(root, "releases", build.id, "public/index.html"), "tampered");

  expect(() => store.releases.promote(lease, build.id)).toThrow("integrity failed");
  expect(currentRelease(root)).toBeNull();
});

test("recovery rolls SQLite forward when pointer rename survived a failed SQLite commit", () => {
  const { store, root, clock } = fixture();
  const lease = store.acquire("publisher", 10);
  const first = store.releases.begin(lease);
  builtFiles(first);
  store.releases.prepare(lease, first.id);
  store.releases.promote(lease, first.id);
  const next = store.releases.begin(lease);
  builtFiles(next);
  store.releases.prepare(lease, next.id);
  using injector = new Database(join(root, "state.sqlite"));
  injector.exec(
    "CREATE TRIGGER fail_active BEFORE UPDATE OF status ON releases WHEN NEW.status='active' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END;",
  );
  expect(() => store.releases.promote(lease, next.id)).toThrow("simulated commit failure");
  expect(currentRelease(root)?.id).toBe(next.id);
  expect(store.releases.active()?.id).toBe(first.id);
  injector.exec("DROP TRIGGER fail_active");
  clock.now += 11;
  using reopened = new BlogStore({ root, now: () => clock.now });

  const recovered = reopened.acquire("recovery");

  expect(reopened.releases.active()?.id).toBe(next.id);
  expect(reopened.releases.get(first.id)?.status).toBe("retired");
  expect(reopened.releases.recover(recovered)?.id).toBe(next.id);
});

test("recovery abandons builds that never switched the durable pointer", () => {
  const { store, root, clock } = fixture();
  const lease = store.acquire("publisher", 10);
  const prepared = store.releases.begin(lease);
  builtFiles(prepared);
  store.releases.prepare(lease, prepared.id);
  const building = store.releases.begin(lease);
  clock.now += 11;
  using reopened = new BlogStore({ root, now: () => clock.now });

  reopened.acquire("recovery");

  expect(currentRelease(root)).toBeNull();
  expect(reopened.releases.get(prepared.id)?.status).toBe("aborted");
  expect(reopened.releases.get(building.id)?.status).toBe("aborted");
});

test("stale builders cannot publish after lease replacement", () => {
  const { store, root, clock } = fixture();
  const stale = store.acquire("publisher", 10);
  const build = store.releases.begin(stale);
  builtFiles(build);
  store.releases.prepare(stale, build.id);
  clock.now += 11;
  store.acquire("replacement");

  expect(() => store.releases.promote(stale, build.id)).toThrow("lease-lost");
  expect(currentRelease(root)).toBeNull();
});

test("missing active pointer fails closed instead of inventing an initial release", () => {
  const { store, root } = fixture();
  const lease = store.acquire("publisher");
  const build = store.releases.begin(lease);
  builtFiles(build);
  store.releases.prepare(lease, build.id);
  store.releases.promote(lease, build.id);
  store.release(lease);
  unlinkSync(join(root, "current"));

  expect(() => store.acquire("recovery")).toThrow("lost its current pointer");
});

test("backup restores matching SQLite state, source evidence, drafts and public release", () => {
  const { store } = fixture();
  const lease = store.acquire("publisher");
  const source = store.content.saveSource(lease, sourceInput);
  const approved = article(source);
  store.content.saveDraft(lease, approved);
  store.content.approve(lease, approved);
  const build = store.releases.begin(lease);
  builtFiles(build, [approved.slug]);
  store.releases.prepare(lease, build.id);
  store.releases.promote(lease, build.id);
  store.jobs.claim(lease, { key: "saved-job", kind: "daily" });
  store.jobs.finish(lease, "saved-job", { status: "succeeded", result: build.id });

  const path = store.backup(lease);

  using restored = new BlogStore({ root: path });
  restored.acquire("restored");
  expect(restored.content.getSource(source.id)).toEqual(source);
  expect(restored.content.listApproved()).toEqual([approved]);
  expect(restored.content.getDraft(approved.id)).toEqual(approved);
  expect(restored.jobs.get("saved-job")?.result).toBe(build.id);
  expect(restored.releases.active()?.id).toBe(currentRelease(path)?.id);
  expect(readFileSync(join(path, "current/public/index.html"), "utf8")).toBe(
    "Test fixture: index.html",
  );
});
