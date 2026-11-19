import { HTTPError } from "ky";
import { z } from "zod";
import { github } from "./github";
import { checksOf, plan } from "./merge-train-plan";
import type { DropReason, QueuedPR, Step } from "./merge-train-plan";

const Environment = z.object({
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
});
const QueueResponse = z.object({
  data: z.object({
    repository: z.object({
      pullRequests: z.object({
        nodes: z.array(
          z.object({
            id: z.string(),
            number: z.number(),
            headRefName: z.string(),
            headRefOid: z.string(),
            isCrossRepository: z.boolean(),
            mergeStateStatus: z.string(),
            autoMergeRequest: z.object({ enabledAt: z.string() }).nullable(),
          }),
        ),
      }),
    }),
  }),
});
const Rules = z.array(
  z.looseObject({
    type: z.string(),
    parameters: z
      .looseObject({
        required_status_checks: z.array(z.object({ context: z.string() })).optional(),
      })
      .optional(),
  }),
);
const CheckRuns = z.object({
  check_runs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
});
const Commit = z.object({ sha: z.string(), commit: z.object({ message: z.string() }) });
const Runs = z.object({
  workflow_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })),
});
const Pull = z.object({ head: z.object({ sha: z.string() }) });

const MESSAGES: Readonly<Record<DropReason, string>> = {
  conflict: "it conflicts with main",
  "checks-failed": "a required check failed",
  fork: "its branch is in a fork, which the train cannot update",
};
// A branch update is asynchronous; its new head usually appears within seconds.
const UPDATE_DEADLINE_MS = 120_000;

async function main(): Promise<void> {
  const env = Environment.parse(process.env);
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  const { api, endpoint } = github(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
  const graphql = (query: string, variables: Readonly<Record<string, unknown>>) =>
    api.post("https://api.github.com/graphql", { json: { query, variables } }).json();

  const head = Commit.parse(await api.get(endpoint("commits/main")).json());
  // A release pin commit ([skip ci]) has no release of its own; any other main commit must have
  // finished its release, so a merge never races the pin push of the one before it.
  const release = Runs.parse(
    await api
      .get(endpoint("actions/workflows/release.yml/runs"), {
        searchParams: { head_sha: head.sha, per_page: 1 },
      })
      .json(),
  ).workflow_runs[0];
  const mainSettled =
    head.commit.message.includes("[skip ci]") ||
    (release?.status === "completed" && release.conclusion === "success");

  const required = Rules.parse(await api.get(endpoint("rules/branches/main")).json()).flatMap(
    (rule) =>
      rule.type === "required_status_checks"
        ? (rule.parameters?.required_status_checks ?? []).map((c) => c.context)
        : [],
  );
  const nodes = QueueResponse.parse(
    await graphql(
      `
        query ($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            pullRequests(states: OPEN, first: 100) {
              nodes {
                id
                number
                headRefName
                headRefOid
                isCrossRepository
                mergeStateStatus
                autoMergeRequest {
                  enabledAt
                }
              }
            }
          }
        }
      `,
      { owner, name },
    ),
  ).data.repository.pullRequests.nodes.filter((pr) => pr.autoMergeRequest !== null);
  const byNumber = new Map(nodes.map((pr) => [pr.number, pr]));
  let queue: QueuedPR[] = await Promise.all(
    nodes.map(async (pr) => ({
      number: pr.number,
      enabledAt: pr.autoMergeRequest?.enabledAt ?? "",
      mergeState: pr.mergeStateStatus,
      crossRepository: pr.isCrossRepository,
      checks: checksOf(
        required,
        CheckRuns.parse(
          await api
            .get(endpoint(`commits/${pr.headRefOid}/check-runs`), {
              searchParams: { per_page: 100 },
            })
            .json(),
        ).check_runs,
      ),
    })),
  );

  const drop = async (number: number, reason: DropReason) => {
    const pr = byNumber.get(number);
    if (!pr) return;
    await graphql(
      `
        mutation ($id: ID!) {
          disablePullRequestAutoMerge(input: { pullRequestId: $id }) {
            clientMutationId
          }
        }
      `,
      { id: pr.id },
    );
    await api.post(endpoint(`issues/${number}/comments`), {
      json: {
        body: `merge-train: removed from the queue because ${MESSAGES[reason]}. Fix it and enable auto-merge again to rejoin at the back.`,
      },
    });
    queue = queue.filter((q) => q.number !== number);
  };
  // Workflow-token pushes start no workflows, so the train starts ci on the branch itself.
  const dispatch = async (number: number) => {
    const pr = byNumber.get(number);
    if (!pr) return;
    await api.post(endpoint("actions/workflows/ci.yml/dispatches"), {
      json: { ref: pr.headRefName },
    });
  };
  const update = async (number: number): Promise<boolean> => {
    const pr = byNumber.get(number);
    if (!pr) return false;
    try {
      await api.put(endpoint(`pulls/${number}/update-branch`), {
        json: { expected_head_sha: pr.headRefOid },
      });
    } catch (error) {
      if (error instanceof HTTPError && error.response.status === 422) return false;
      throw error;
    }
    const deadline = Date.now() + UPDATE_DEADLINE_MS;
    while (
      Pull.parse(await api.get(endpoint(`pulls/${number}`)).json()).head.sha === pr.headRefOid
    ) {
      if (Date.now() > deadline) throw new Error(`branch update of #${number} did not land`);
      await Bun.sleep(5_000);
    }
    await dispatch(number);
    return true;
  };

  const done: Step[] = [];
  for (;;) {
    const steps = plan({ mainSettled, queue });
    let replan = false;
    for (const step of steps) {
      switch (step.kind) {
        case "drop":
          await drop(step.number, step.reason);
          break;
        case "update":
          if (!(await update(step.number))) {
            await drop(step.number, "conflict");
            done.push({ kind: "drop", number: step.number, reason: "conflict" });
            replan = true;
            continue;
          }
          break;
        case "dispatch":
          await dispatch(step.number);
          break;
        case "wait":
          break;
        default:
          step satisfies never;
      }
      done.push(step);
    }
    if (!replan) break;
  }
  console.log(JSON.stringify({ mainSettled, steps: done }));
}

if (import.meta.main) await main();
