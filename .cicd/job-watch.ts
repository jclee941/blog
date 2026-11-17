import ky from "ky";
import { z } from "zod";
import { readRun, terminalJobs } from "./job-watch-model";
import { Issue, plans } from "./job-watch-plan";
import type { Job } from "./job-watch-model";

const Environment = z.object({
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
});
const Pods = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string(), creationTimestamp: z.iso.datetime() }),
      status: z.object({
        phase: z.string(),
        containerStatuses: z
          .array(
            z.object({
              name: z.string(),
              state: z.object({ terminated: z.object({ exitCode: z.number() }).optional() }),
            }),
          )
          .default([]),
      }),
    }),
  ),
});

class KubectlError extends Error {
  constructor(readonly operation: string) {
    super(`kubectl ${operation} failed (output withheld)`);
  }
}

async function kubectl(args: readonly string[]): Promise<string> {
  const process = Bun.spawn(["kubectl", "--request-timeout=30s", "-n", "blog", ...args], {
    env: globalThis.process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, , code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (code !== 0) throw new KubectlError(args[0] ?? "");
  return out;
}

async function runs(): Promise<readonly Job[]> {
  const jobs = terminalJobs(JSON.parse(await kubectl(["get", "jobs", "-o", "json"])));
  const result: Job[] = [];
  for (const job of jobs) {
    if (job.kind === "backup") {
      result.push(readRun(job, ""));
      continue;
    }
    const pods = Pods.parse(
      JSON.parse(
        await kubectl([
          "get",
          "pods",
          "-l",
          `batch.kubernetes.io/job-name=${job.name}`,
          "-o",
          "json",
        ]),
      ),
    ).items.toSorted((a, b) =>
      b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp),
    );
    const pod = pods.find((p) => p.status.phase === (job.succeeded ? "Succeeded" : "Failed"));
    // Deadline failures can have no main-container logs (for example a failed init container).
    if (!pod?.status.containerStatuses.some((c) => c.name === "daily" && c.state.terminated)) {
      result.push(readRun(job, ""));
      continue;
    }
    result.push(
      readRun(job, await kubectl(["logs", pod.metadata.name, "-c", "daily", "--tail=1"])),
    );
  }
  return result;
}

async function main(): Promise<void> {
  const env = Environment.parse(process.env);
  const api = ky.create({
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    timeout: 30_000,
    retry: 0,
  });
  const endpoint = (path: string) =>
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`;
  async function pages(
    path: string,
    params: Readonly<Record<string, string>> = {},
  ): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; ; page++) {
      const batch = z.array(z.unknown()).parse(
        await api
          .get(endpoint(path), {
            searchParams: { ...params, per_page: 100, page },
          })
          .json(),
      );
      all.push(...batch);
      if (batch.length < 100) return all;
    }
  }
  // Listing all states avoids search-index lag and finds closed issues for reopening.
  const issues = z
    .array(Issue)
    .parse(await pages("issues", { state: "all", labels: "job-failure" }));
  const snapshots = [];
  for (const issue of issues) {
    const comments = z
      .array(z.object({ body: z.string() }))
      .parse(await pages(`issues/${issue.number}/comments`));
    snapshots.push({ ...issue, comments: comments.map((c) => c.body) });
  }
  const changes = plans({ jobs: await runs(), issues: snapshots, now: Date.now() });
  if (changes.some((p) => !p.issue)) {
    const labels = z.array(z.object({ name: z.string() })).parse(await pages("labels"));
    if (!labels.some((label) => label.name === "job-failure")) {
      await api.post(endpoint("labels"), { json: { name: "job-failure", color: "d73a4a" } });
    }
  }
  for (const change of changes) {
    const issue =
      change.issue ??
      Issue.parse(
        await api
          .post(endpoint("issues"), {
            json: {
              title: `Job failure: ${change.fingerprint}`,
              body: change.body,
              labels: ["job-failure"],
            },
          })
          .json(),
      );
    for (const body of change.comments) {
      await api.post(endpoint(`issues/${issue.number}/comments`), { json: { body } });
    }
    await api.patch(endpoint(`issues/${issue.number}`), {
      json: {
        body: change.body,
        state: change.state,
      },
    });
  }
}

if (import.meta.main) await main();
