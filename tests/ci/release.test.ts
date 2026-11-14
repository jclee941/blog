import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must, root, sh } from "./sh";

const script = join(root, ".cicd/release.sh");
const repo = "registry.jclee.me/blog/app";
const digest = `sha256:${"ab".repeat(32)}`;
const ref = `${repo}:src-0123456789abcdef@${digest}`;
const git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"];

let tmp = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "blog-release-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A throwaway copy of the real Argo CD root, so the real manifests are exercised. */
function copyRoot(into: string): string {
  const dir = join(into, "deploy/k3s");
  cpSync(join(root, "deploy/k3s"), dir, { recursive: true });
  return dir;
}

async function renderedImages(dir: string): Promise<string[]> {
  const out = await must(["kubectl", "kustomize", dir]);
  const images = [...out.matchAll(/image: (\S+)/g)].map((m) => m[1] ?? "");
  return [...new Set(images.filter((i) => i.startsWith(repo)))];
}

describe("pin", () => {
  test("every rendered app container gets exactly the published reference", async () => {
    const dir = copyRoot(tmp);
    const r = await sh(["bash", script, "--dir", dir, ref]);
    expect(r.code).toBe(0);
    expect(await renderedImages(dir)).toEqual([ref]);
  });

  test("only the image pin lines of the manifest change", async () => {
    const dir = copyRoot(tmp);
    const before = readFileSync(join(dir, "kustomization.yaml"), "utf8");
    await must(["bash", script, "--dir", dir, ref]);
    const strip = (s: string) =>
      s.split("\n").filter((l) => !/^\s+(newTag|digest|newName):/.test(l));
    expect(strip(readFileSync(join(dir, "kustomization.yaml"), "utf8"))).toEqual(strip(before));
  });

  test("re-pinning the same reference leaves the file untouched", async () => {
    const dir = copyRoot(tmp);
    await must(["bash", script, "--dir", dir, ref]);
    const pinned = readFileSync(join(dir, "kustomization.yaml"), "utf8");
    const r = await sh(["bash", script, "--dir", dir, ref]);
    expect({ code: r.code, unchanged: r.out.includes("RELEASE_PINS_UNCHANGED") }).toEqual({
      code: 0,
      unchanged: true,
    });
    expect(readFileSync(join(dir, "kustomization.yaml"), "utf8")).toBe(pinned);
  });

  test.each([
    [`${repo}:src-0123456789abcdef`],
    [`${repo}:latest@${digest}`],
    [`registry.jclee.me/other/app:src-0123456789abcdef@${digest}`],
    [`${repo}:src-0123456789abcdef@sha256:${"AB".repeat(32)}`],
    [`${repo}:src-0123@${digest}`],
  ])("rejects a reference that is not immutable or not the app: %s", async (bad) => {
    const dir = copyRoot(tmp);
    const before = readFileSync(join(dir, "kustomization.yaml"), "utf8");
    const r = await sh(["bash", script, "--dir", dir, bad]);
    expect(r.code).toBe(64);
    expect(readFileSync(join(dir, "kustomization.yaml"), "utf8")).toBe(before);
  });

  test("refuses a manifest without exactly one app image entry", async () => {
    const dir = join(tmp, "k");
    mkdirSync(dir);
    const body = "resources: []\nimages:\n  - name: registry.jclee.me/blog/other\n    newTag: x\n";
    writeFileSync(join(dir, "kustomization.yaml"), body);
    expect((await sh(["bash", script, "--dir", dir, ref])).code).toBe(65);
    expect(readFileSync(join(dir, "kustomization.yaml"), "utf8")).toBe(body);
  });

  test("refuses a directory without a manifest", async () => {
    expect((await sh(["bash", script, "--dir", tmp, ref])).code).toBe(66);
  });

  test("restores the manifest when the edited root no longer renders", async () => {
    const dir = join(tmp, "k");
    mkdirSync(dir);
    const body = `resources: [missing.yaml]\nimages:\n  - name: ${repo}\n    newTag: unpublished\n`;
    writeFileSync(join(dir, "kustomization.yaml"), body);
    const r = await sh(["bash", script, "--dir", dir, ref]);
    expect(r.code).toBe(1);
    expect(readFileSync(join(dir, "kustomization.yaml"), "utf8")).toBe(body);
  });
});

describe("--commit", () => {
  /** origin.git (bare, main) and a working clone holding a copy of deploy/k3s. */
  async function gitFixture() {
    const origin = join(tmp, "origin.git");
    const work = join(tmp, "work");
    await must(["git", "init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await must(["git", "clone", "--quiet", origin, work]);
    copyRoot(work);
    await must(["git", "add", "."], { cwd: work });
    await must([...git, "commit", "--quiet", "-m", "base"], { cwd: work });
    await must(["git", "push", "--quiet", "origin", "HEAD:main"], { cwd: work });
    const built = await must(["git", "rev-parse", "HEAD"], { cwd: work });
    return { origin, work, dir: join(work, "deploy/k3s"), built };
  }

  test("commits only the pin with [skip ci] and pushes it to main", async () => {
    const f = await gitFixture();
    const r = await sh(["bash", script, "--dir", f.dir, "--commit", ref], {
      env: { BUILT_SHA: f.built },
    });
    expect(r.code).toBe(0);
    const log = await must(["git", "--git-dir", f.origin, "log", "-1", "--format=%s", "main"]);
    expect(log).toContain("[skip ci]");
    const files = await must([
      "git",
      "--git-dir",
      f.origin,
      "show",
      "--name-only",
      "--format=",
      "main",
    ]);
    expect(files).toBe("deploy/k3s/kustomization.yaml");
  });

  test("steps aside without pushing when main moved past the built commit", async () => {
    const f = await gitFixture();
    const other = join(tmp, "other");
    await must(["git", "clone", "--quiet", f.origin, other]);
    await must([...git, "commit", "--quiet", "--allow-empty", "-m", "newer"], { cwd: other });
    await must(["git", "push", "--quiet", "origin", "HEAD:main"], { cwd: other });
    const newer = await must(["git", "--git-dir", f.origin, "rev-parse", "main"]);
    const before = readFileSync(join(f.dir, "kustomization.yaml"), "utf8");

    const r = await sh(["bash", script, "--dir", f.dir, "--commit", ref], {
      env: { BUILT_SHA: f.built },
    });

    expect({ code: r.code, superseded: r.out.includes("RELEASE_SUPERSEDED") }).toEqual({
      code: 0,
      superseded: true,
    });
    expect(await must(["git", "--git-dir", f.origin, "rev-parse", "main"])).toBe(newer);
    expect(readFileSync(join(f.dir, "kustomization.yaml"), "utf8")).toBe(before);
  });

  test("fails when the push is rejected while main is still the built commit", async () => {
    const f = await gitFixture();
    writeFileSync(join(f.origin, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = await sh(["bash", script, "--dir", f.dir, "--commit", ref], {
      env: { BUILT_SHA: f.built },
    });
    expect(r.code).toBe(1);
    expect(await must(["git", "--git-dir", f.origin, "rev-parse", "main"])).toBe(f.built);
  });
});
