import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must, root } from "./sh";

// The image tag is the identity of the image inputs. Release pins must not change it (no rebuild
// loop); any change to an image input must (no stale tag reused for different content).
let tmp = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "blog-identity-"));
  const inputs = readFileSync(join(root, ".dockerignore"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("!"))
    .map((l) => l.slice(1));
  for (const p of inputs) cpSync(join(root, p), join(tmp, p), { recursive: true });
  mkdirSync(join(tmp, ".cicd"));
  cpSync(join(root, ".cicd/build.sh"), join(tmp, ".cicd/build.sh"));
  cpSync(join(root, "deploy"), join(tmp, "deploy"), { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const identity = () => must(["bash", join(tmp, ".cicd/build.sh"), "identity"], { cwd: tmp });

test("the tag is a content identity of the image inputs", async () => {
  expect(await identity()).toMatch(/^src-[0-9a-f]{16}$/);
});

test("a release pin commit does not change the image tag", async () => {
  const before = await identity();
  appendFileSync(join(tmp, "deploy/k3s/kustomization.yaml"), "# pinned\n");
  expect(await identity()).toBe(before);
});

test("any change to an image input changes the image tag", async () => {
  const before = await identity();
  appendFileSync(join(tmp, "automation/worker.ts"), "\n");
  expect(await identity()).not.toBe(before);
});
