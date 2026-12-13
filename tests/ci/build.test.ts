import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { must, root, sh } from "./sh";

// The image tag is the identity of the image inputs. Release pins and documentation must not change
// it (no rebuild loop, no release for a README); any change to an image input must (no stale tag
// reused for different content).
const build = join(root, ".cicd/build.sh");
let tmp = "";
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "blog-identity-"));
  // Whole top-level inputs, so the copy also holds the documentation next to the code.
  const listed = await must(["bash", build, "identity", "--list"]);
  for (const top of new Set(listed.split("\n").map((f) => f.split("/")[0] ?? f))) {
    cpSync(join(root, top), join(tmp, top), { recursive: true });
  }
  mkdirSync(join(tmp, ".cicd"));
  cpSync(build, join(tmp, ".cicd/build.sh"));
  cpSync(join(root, "deploy"), join(tmp, "deploy"), { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const identity = (...args: readonly string[]) =>
  must(["bash", join(tmp, ".cicd/build.sh"), "identity", ...args], { cwd: tmp });
const sha256 = (data: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");
const files = (dir: string, glob: string) =>
  [...new Bun.Glob(glob).scanSync({ cwd: join(root, dir), dot: true })].map((f) => `${dir}/${f}`);
/** A throwaway build context holding the given files (each file's content is its path). */
function context(paths: readonly string[], dockerignore?: readonly string[]): string {
  const dir = join(tmp, "context");
  for (const path of paths) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), path);
  }
  if (dockerignore) writeFileSync(join(dir, ".dockerignore"), `${dockerignore.join("\n")}\n`);
  return dir;
}

test("the tag is a content identity of the image inputs", async () => {
  expect(await identity()).toMatch(/^src-[0-9a-f]{16}$/);
});

// The recipe the runner image tag uses too (deploy/k3s/runner.yaml, tests/ci/runner.test.ts).
test("the tag hashes exactly the listed files: sha256 over their sorted sha256sum lines", async () => {
  const listed = (await identity("--list")).split("\n");
  const lines = listed.map((f) => `${sha256(readFileSync(join(tmp, f)))}  ${f}\n`).join("");
  expect(await identity()).toBe(`src-${sha256(lines).slice(0, 16)}`);
});

test("a release pin commit does not change the image tag", async () => {
  const before = await identity();
  appendFileSync(join(tmp, "deploy/k3s/kustomization.yaml"), "# pinned\n");
  expect(await identity()).toBe(before);
});

test.each([
  "automation/worker.ts",
  "src/core/store.ts",
  ...files("prompts", "*"),
  "config/feeds.json",
  "db/001-initial.sql",
  "package.json",
  "bun.lock",
  "Dockerfile",
  ".dockerignore",
])("a change to the image input %s changes the image tag", async (file) => {
  const before = await identity();
  appendFileSync(join(tmp, file), "\n");
  expect(await identity()).not.toBe(before);
});

test.each([
  "automation/AGENTS.md",
  "automation/README.md",
  "src/core/AGENTS.md",
  "config/README.md",
])("documentation such as %s is not an image input, so the tag stays", async (file) => {
  const before = await identity();
  appendFileSync(join(tmp, file), "\n문서만 고친다.\n");
  expect(await identity()).toBe(before);
  expect((await identity("--list")).split("\n")).not.toContain(file);
});

// Markdown outside prompts/ is documentation the worker never reads: name it in .dockerignore, so that
// editing it releases nothing (or add it to this list once the worker reads it).
test("the image inputs are every file the worker reads at runtime; its only Markdown is prompts", async () => {
  const listed = (await must(["bash", build, "identity", "--list"])).split("\n");
  const runtime = [
    ...files("automation", "**/*.ts"),
    ...files("src", "**/*.ts"),
    ...files("prompts", "**/*.md"),
    ...files("config", "**/*.json"),
    ...files("db", "**/*.sql"),
  ];
  expect(runtime.filter((f) => !listed.includes(f))).toEqual([]);
  expect(listed.filter((f) => f.endsWith(".md") && !f.startsWith("prompts/"))).toEqual([]);
});

test("documentation is left out by name, so any other new Markdown is still an image input", async () => {
  const before = await identity();
  mkdirSync(join(tmp, "automation/templates"));
  writeFileSync(join(tmp, "automation/templates/intro.md"), "본문 틀\n");
  expect(await identity()).not.toBe(before);
  expect((await identity("--list")).split("\n")).toContain("automation/templates/intro.md");
});

// Expected lists are what Docker itself sends for these contexts (checked with
// `docker build --output type=local` and a COPY-everything Dockerfile).
test('"**/NAME" leaves out NAME at any depth, the top too, with everything in it', async () => {
  const dir = context(
    [
      "a/x.ts",
      "a/.hidden",
      "a/NOTES.md",
      "a/docs/NOTES.md",
      "a/docs/z.md",
      "a/skip/y.ts",
      "a/skip/deeper/w.ts",
      "b.txt",
      "c.txt",
      "NOTES.md",
    ],
    ["# comment", "*", "!a", "!b.txt", "!NOTES.md", "", "**/NOTES.md", "**/skip"],
  );
  expect((await identity("--list", dir)).split("\n")).toEqual([
    "a/.hidden",
    "a/docs/z.md",
    "a/x.ts",
    "b.txt",
  ]);
});

// Docker applies rules in order: with these it would send b/NOTES.md but leave out a/NOTES.md.
test('identity refuses a "!" rule after a "**/" rule', async () => {
  const dir = context(
    ["a/NOTES.md", "a/x.ts", "b/NOTES.md", "b/x.ts"],
    ["*", "!a", "**/NOTES.md", "!b"],
  );
  const r = await sh(["bash", join(tmp, ".cicd/build.sh"), "identity", dir], { cwd: tmp });
  expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
  expect(r.err).toContain('"!b" must come before the "**/" rules');
});

test("a context without .dockerignore sends every file, as the runner image's does", async () => {
  const dir = context(["Dockerfile", "entrypoint.sh", ".hidden", "lib/x.sh"]);
  expect((await identity("--list", dir)).split("\n")).toEqual([
    ".hidden",
    "Dockerfile",
    "entrypoint.sh",
    "lib/x.sh",
  ]);
});

/** The repository's .dockerignore with `rule` right after its first rule. */
function insertRule(rule: string): void {
  const path = join(tmp, ".dockerignore");
  writeFileSync(path, readFileSync(path, "utf8").replace("\n*\n", `\n*\n${rule}\n`));
}

test.each([
  ["automation/*.md", "a path"],
  ["**/*.md", "a wildcard"],
  ["AGENTS.md", 'a name without "!" or "**/"'],
  ["!src/core", 'a "!" rule below the top'],
  ["!**/AGENTS.md", 'a "!" rule at any depth'],
  ["**/core/AGENTS.md", 'a path after "**/"'],
  [" **/AGENTS.md", "surrounding whitespace"],
  ["!..", "a parent directory"],
  ["!-x", 'a name starting with "-"'],
])("identity refuses the rule %p (%s) instead of guessing", async (rule) => {
  insertRule(rule);
  const r = await sh(["bash", join(tmp, ".cicd/build.sh"), "identity"], { cwd: tmp });
  expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
  expect(r.err).toContain(`unsupported rule "${rule}"`);
});

test("identity refuses to hash without an image input that .dockerignore sends", async () => {
  insertRule("!missing");
  const r = await sh(["bash", join(tmp, ".cicd/build.sh"), "identity"], { cwd: tmp });
  expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
  expect(r.err).toContain("image input missing is missing");
});

test("identity refuses a .dockerignore that is not an allow-list", async () => {
  const dir = context(["a/x.ts"], ["**/*.md"]);
  const r = await sh(["bash", join(tmp, ".cicd/build.sh"), "identity", dir], { cwd: tmp });
  expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
  expect(r.err).toContain('the first rule must be "*"');
});

test("identity refuses a link among the inputs, which Docker would send as a link", async () => {
  symlinkSync("worker.ts", join(tmp, "automation/linked.ts"));
  const r = await sh(["bash", join(tmp, ".cicd/build.sh"), "identity"], { cwd: tmp });
  expect({ code: r.code, out: r.out }).toEqual({ code: 1, out: "" });
});
