import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { root } from "./sh";

// A tool pinned in several files is bumped by hand in each of them; every copy must name the version
// its source of truth names, so a bump that misses one fails here, not in a release or on the
// hand-built runner image.
const read = (path: string) => readFileSync(join(root, path), "utf8");
const pkg = z
  .object({
    engines: z.object({ bun: z.string() }),
    packageManager: z.string(),
    devDependencies: z.record(z.string(), z.string()),
  })
  .parse(JSON.parse(read("package.json")));

/** The default of `ARG <name>=<value>` in a Dockerfile. */
const arg = (dockerfile: string, name: string) =>
  new RegExp(`^ARG ${name}=(\\S+)$`, "m").exec(read(dockerfile))?.[1];

const Step = z
  .object({ uses: z.string().optional(), with: z.record(z.string(), z.unknown()).optional() })
  .loose();
const Workflow = z
  .object({ jobs: z.record(z.string(), z.object({ steps: z.array(Step) }).loose()) })
  .loose();
const steps = readdirSync(join(root, ".github/workflows"))
  .filter((f) => f.endsWith(".yml"))
  .flatMap((f) =>
    Object.values(Workflow.parse(Bun.YAML.parse(read(`.github/workflows/${f}`))).jobs),
  )
  .flatMap((job) => job.steps);
/** The distinct `with.<input>` values of the workflow steps that use `action`. */
const inputs = (action: string, input: string) => [
  ...new Set(steps.filter((s) => s.uses?.split("@")[0] === action).map((s) => s.with?.[input])),
];

const BUN_IMAGE = /^docker\.io\/oven\/bun:([^@]+)@sha256:[0-9a-f]{64}$/;

// engines.bun is the source of truth (.cicd/check.sh and the image build compare `bun --version`
// with it). @types/bun is published with each Bun release: the types describe the runtime in use.
test("every Bun pin names the version package.json engines.bun declares", () => {
  const bun = pkg.engines.bun;
  expect({
    packageManager: pkg.packageManager,
    types: pkg.devDependencies["@types/bun"],
    appImage: BUN_IMAGE.exec(arg("Dockerfile", "BUN_IMAGE") ?? "")?.[1],
    runnerImage: BUN_IMAGE.exec(arg(".cicd/runner/Dockerfile", "BUN_IMAGE") ?? "")?.[1],
  }).toEqual({
    packageManager: `bun@${bun}`,
    types: bun,
    appImage: bun,
    runnerImage: bun,
  });
  for (const v of inputs("oven-sh/setup-bun", "bun-version")) expect(v).toBe(bun);
});

test("the runner copies Bun from the image the app is built on, digest included", () => {
  expect(arg(".cicd/runner/Dockerfile", "BUN_IMAGE")).toBe(arg("Dockerfile", "BUN_IMAGE"));
});

// The runner image applies infra/cloudflare; CI proves the domain tests with the same release.
test("CI runs Terraform at the version the runner image installs", () => {
  const runner = arg(".cicd/runner/Dockerfile", "TERRAFORM_VERSION");
  expect(runner).toMatch(/^\d+\.\d+\.\d+$/);
  expect(arg(".cicd/runner/Dockerfile", "TERRAFORM_SHA256")).toMatch(/^[0-9a-f]{64}$/);
  for (const v of inputs("hashicorp/setup-terraform", "terraform_version")) expect(v).toBe(runner);
});
