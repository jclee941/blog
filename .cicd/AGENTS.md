# .cicd - CI gate, release and failure bots

**Why this file:** score ~11 (13 files, 7 TS modules with own Zod boundaries, 3 workflows call
in). Distinct domain: trusted automation on the self-hosted runner, not the worker image.

## OVERVIEW

Repository gate, image identity/release pinning, runner image, Cloudflare runner, and two
GitHub bots: `job-watch` (Job failures -> issues) and `job-fix-pr` (issues -> draft fix PRs).

## WHERE TO LOOK

| Task                               | File                                            | Notes                                                               |
| ---------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------- |
| What CI runs                       | `check.sh`                                      | bun == `engines.bun`, then check, check:types, lint, fmt, test      |
| Image tag / build / push           | `build.sh`                                      | `identity` needs no Docker; existing tags reused, never pushed over |
| Pin image for Argo CD              | `release.sh`                                    | Rewrites only `images:` in `deploy/k3s`; exit 64/65/66              |
| Runner image + bootstrap           | `runner/Dockerfile`, `runner/entrypoint.sh`     | One-time token -> identity on PVC; exit 78 on bad identity          |
| Terraform plan/apply on runner     | `cloudflare/run.sh`                             | State Secret + Lease in `blog`; named RBAC preflight                |
| Job scan entry (kubectl + GitHub)  | `job-watch.ts`                                  | kubectl bounded by a process timeout, not `--request-timeout`       |
| Job parsing, `isBug`, fingerprint  | `job-watch-model.ts`                            | Reads last JSON line past bun's trailing exit line                  |
| Issue create/reopen/close plan     | `job-watch-plan.ts`                             | Pure; occurrences from hidden comments                              |
| Fix candidate, context, diff parse | `fix-context.ts`                                | `contextPaths` map = what the model may edit                        |
| Fix attempt orchestration          | `fix-agent.ts`                                  | Injected `AgentIO`; one issue per run                               |
| Fix entry (env, model, git, REST)  | `fix-pr.ts`                                     | `BLOG_LLM_API_KEY`, `gemini-app-4-hydrogen` via CPA                 |
| Merge queue decisions              | `merge-train-plan.ts`                           | Pure; queue = auto-merge PRs by enable time, head moves one step    |
| Merge queue entry (REST + GraphQL) | `merge-train.ts`                                | Waits for main's release; update-branch, then approves its `ci` run |
| GitHub REST client                 | `github.ts`                                     | ky, repo-scoped endpoints, `retry: 0`                               |
| Behavior specs                     | `../docs/job-watch.md`, `../docs/job-fix-pr.md` | Read before changing either bot                                     |

## CONVENTIONS

- Bot logic is split pure (`*-model.ts`, `*-plan.ts`, `fix-context.ts`) vs I/O entry
  (`job-watch.ts`, `fix-pr.ts`); tests in `tests/ci` drive the pure parts and `AgentIO` fakes.
- Only CronJob-owned `daily`/`digest`/`backup` Jobs count; operator-created runs are ignored.
- A skipped daily run is a bug only for `http-*`, `invalid-external-data`, `stale-source`;
  a new operational skip class means editing `isBug` and its table test.
- Issue identity is the hidden fingerprint marker; fix attempts are keyed
  `<!-- fix-attempt: <issue>-<count> -->`, written before any model or git work.
- New failure codes that need model context go into the `contextPaths` map in `fix-context.ts`.

## ANTI-PATTERNS

- Publishing raw logs, model responses, process output or env values in issues/comments.
- Running the fix's `check.sh` with `GITHUB_TOKEN` or the LLM key in its environment.
- Accepting model diffs that create/delete/rename files, change modes, or touch paths outside
  the context; merging a draft PR from the bot.
- Listening to issue events (workflow-token issues never trigger them): bots scan instead.
- Giving `job-watch` write access to workloads or any Secret read (Role `job-watch` is read-only).

## TESTS

`bun test ./tests/ci` (workflow pins, runner labels, release pin, bots); `tests/ci/sh.ts` is the
shared `Bun.spawn` helper for driving the shell scripts.
