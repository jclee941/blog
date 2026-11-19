import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { root } from "./sh";

// Machine-consumed workflow values that decide where code runs and with what privileges.
const Step = z.object({ uses: z.string().optional() }).loose();
const Job = z
  .object({
    "runs-on": z.union([z.string(), z.array(z.string())]),
    if: z.string().optional(),
    steps: z.array(Step),
  })
  .loose();
const Workflow = z
  .object({
    on: z.record(z.string(), z.unknown()),
    permissions: z.record(z.string(), z.string()).optional(),
    concurrency: z
      .object({ group: z.string(), "cancel-in-progress": z.union([z.boolean(), z.string()]) })
      .optional(),
    jobs: z.record(z.string(), Job),
  })
  .loose();

const dir = join(root, ".github/workflows");
const workflows = readdirSync(dir)
  .filter((f) => f.endsWith(".yml"))
  .map((f) => [f, Workflow.parse(Bun.YAML.parse(readFileSync(join(dir, f), "utf8")))] as const);
const byName = new Map(workflows);
const labels = (job: z.infer<typeof Job>) =>
  typeof job["runs-on"] === "string" ? [job["runs-on"]] : job["runs-on"];

// The label set the blog runner actually registers with (deploy/k3s/runner.yaml).
const RunnerEnv = z.object({ name: z.string(), value: z.string().optional() }).loose();
const runnerLabels = Bun.YAML.parse(readFileSync(join(root, "deploy/k3s/runner.yaml"), "utf8"));
const registered = z
  .array(z.unknown())
  .parse(runnerLabels)
  .flatMap((doc) => {
    const parsed = z
      .object({
        kind: z.literal("StatefulSet"),
        spec: z.object({
          template: z.object({
            spec: z.object({ containers: z.array(z.object({ env: z.array(RunnerEnv) }).loose()) }),
          }),
        }),
      })
      .safeParse(doc);
    if (!parsed.success) return [];
    return parsed.data.spec.template.spec.containers.flatMap((c) =>
      c.env.filter((e) => e.name === "RUNNER_LABELS").flatMap((e) => (e.value ?? "").split(",")),
    );
  });

describe.each(workflows)("%s", (_name, wf) => {
  test("every third-party action is pinned to a full commit SHA", () => {
    const uses = Object.values(wf.jobs).flatMap((j) => j.steps.flatMap((s) => s.uses ?? []));
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  test("self-hosted jobs ask only for labels the blog runner registers", () => {
    for (const job of Object.values(wf.jobs).filter((j) => labels(j).includes("self-hosted"))) {
      for (const l of labels(job)) expect(registered).toContain(l);
    }
  });

  test("pull request triggered workflows never use the self-hosted runner", () => {
    if (!("pull_request" in wf.on) && !("pull_request_target" in wf.on)) return;
    expect("pull_request_target" in wf.on).toBe(false);
    for (const job of Object.values(wf.jobs)) expect(labels(job)).not.toContain("self-hosted");
  });
});

test("the blog runner registers a blog-specific label, never the sns or youtube ones", () => {
  expect(registered).toContain("blog");
  expect(registered).not.toContain("sns");
  expect(registered).not.toContain("youtube-prod-k3s");
});

test("ci has a read-only token", () => {
  expect(byName.get("ci.yml")?.permissions).toEqual({ contents: "read" });
});

test("job-watch is serialized on trusted main with only issue write permission", () => {
  const wf = byName.get("job-watch.yml");
  expect(wf?.permissions).toEqual({ contents: "read", issues: "write" });
  expect(wf?.on).toEqual({ schedule: [{ cron: "50 * * * *" }], workflow_dispatch: null });
  expect(wf?.jobs["watch"]?.if).toContain("github.ref == 'refs/heads/main'");
  const parsed = z
    .object({
      concurrency: z.object({ group: z.string(), "cancel-in-progress": z.boolean() }),
    })
    .parse(Bun.YAML.parse(readFileSync(join(dir, "job-watch.yml"), "utf8")));
  expect(parsed.concurrency).toEqual({ group: "blog-job-watch", "cancel-in-progress": false });
});

test("release runs only after a successful push run of ci on main", () => {
  const wf = byName.get("release.yml");
  expect(wf?.on["workflow_run"]).toEqual({
    workflows: ["ci"],
    types: ["completed"],
    branches: ["main"],
  });
  const condition = wf?.jobs["release"]?.if ?? "";
  for (const clause of [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_repository.full_name == github.repository",
  ]) {
    expect(condition).toContain(clause);
  }
});

test("merge-train runs only from trusted main events and is serialized", () => {
  const wf = byName.get("merge-train.yml");
  expect(Object.keys(wf?.on ?? {}).toSorted()).toEqual([
    "schedule",
    "workflow_dispatch",
    "workflow_run",
  ]);
  expect(wf?.concurrency).toEqual({ group: "blog-merge-train", "cancel-in-progress": false });
  expect(wf?.jobs["advance"]?.if).toContain("github.ref == 'refs/heads/main'");
});

test("draft fixes follow trusted main job-watch completion with no dispatch privilege", () => {
  const wf = byName.get("job-fix-pr.yml");
  expect(wf?.on).toEqual({
    workflow_run: { workflows: ["job-watch"], types: ["completed"], branches: ["main"] },
    workflow_dispatch: null,
  });
  expect(wf?.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write" });
  expect(wf?.concurrency).toEqual({ group: "blog-job-fix-pr", "cancel-in-progress": false });
  for (const clause of [
    "github.ref == 'refs/heads/main'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.head_repository.full_name == github.repository",
  ])
    expect(wf?.jobs["fix"]?.if).toContain(clause);
});
