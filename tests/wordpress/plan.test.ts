import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { root } from "../ci/sh";
import { plan, type Target } from "./plan";

// .cicd/wordpress-check.sh checks what plan() finds in the rendered root, so a file the plan misses
// would ship unchecked. This side needs no Docker and runs in the check job.
let dir = "";
let targets: Target[] = [];
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "blog-wordpress-plan-"));
  targets = await plan(dir);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The content a target checks at a container path, read from the mounted ConfigMap copy.
function mounted(t: Target, path: string): string {
  const m = t.mounts.find((x) => path === x.target || path.startsWith(`${x.target}/`));
  if (m === undefined) throw new Error(`${path} is not mounted in ${t.image}`);
  return readFileSync(m.source + path.slice(m.target.length), "utf8");
}

test("every PHP file and shell script in deploy/k3s/wordpress is checked where it runs", () => {
  const php = new Set(
    targets.flatMap((t) => [
      ...t.php.map((p) => mounted(t, p)),
      ...t.evals.map((e) => readFileSync(e, "utf8")),
    ]),
  );
  const shells = new Set(
    targets.flatMap((t) =>
      t.scripts
        .filter(([sh]) => /(^|\/)(sh|dash|ash|bash)$/.test(sh))
        .map(([, s]) => mounted(t, s)),
    ),
  );
  const assets = join(root, "deploy/k3s/wordpress");
  const files = readdirSync(assets).filter((f) => /\.(php|sh)$/.test(f));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = readFileSync(join(assets, file), "utf8");
    expect(file.endsWith(".php") ? php.has(text) : shells.has(text), file).toBe(true);
  }
});

test("one image serves Apache with a worker bound and runs the mu-plugins with its PHP", () => {
  const web = targets.filter((t) => t.apache !== null);
  expect(web).toHaveLength(1);
  expect(web[0]?.apache).toBeGreaterThan(0);
  expect(web[0]?.plugins).not.toBeNull();
  expect(web[0]?.ini.length).toBeGreaterThan(0);
});

test("the gate names no WordPress image, so a digest bump is checked under the new PHP", () => {
  const gate = [
    join(root, ".cicd/wordpress-check.sh"),
    ...readdirSync(join(root, "tests/wordpress")).map((f) => join(root, "tests/wordpress", f)),
  ]
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  expect(targets.length).toBeGreaterThan(0);
  for (const { image } of targets) {
    const [tag = "", digest = ""] = image.slice(image.lastIndexOf("/") + 1).split("@");
    expect(gate.includes(tag) || gate.includes(digest), image).toBe(false);
  }
});

// Mu-plugins without a tests/wordpress/<plugin>.test.php yet, with the stand-ins their cases need
// beyond wp.php; until then the gate only lints and loads them. A plugin leaves the list when its
// cases land, and a new plugin comes with cases.
const WITHOUT_CASES = new Map([
  ["blog-analytics.php", "Site Kit's Google clients, options and WP-Cron"],
  ["blog-calculator.php", "the escaping functions and the queried page"],
  ["blog-contact.php", "post lookups by path and permalinks"],
  ["blog-followup.php", "get_posts(), categories and permalinks"],
  ["blog-opendata.php", "options, page lookups, permalinks and kses"],
]);

test("every mu-plugin has PHP cases here or a listed reason it has none yet", () => {
  const plugins = new Set(
    targets.flatMap(({ php, plugins: mu }) =>
      php.filter((p) => mu !== null && p.startsWith(`${mu}/`)).map((p) => basename(p)),
    ),
  );
  expect(plugins.size).toBeGreaterThan(0);
  for (const plugin of plugins) {
    const cases = existsSync(join(root, "tests/wordpress", plugin.replace(/\.php$/, ".test.php")));
    expect(cases ? "has cases" : "has none", plugin).toBe(
      WITHOUT_CASES.has(plugin) ? "has none" : "has cases",
    );
  }
  for (const plugin of WITHOUT_CASES.keys()) expect(plugins.has(plugin), plugin).toBe(true);
});
