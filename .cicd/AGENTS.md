# .cicd - CI gate, release and merge train

Distinct domain: trusted automation on the self-hosted runner, not the worker image (Zod at the
GitHub API edge; all workflows in `.github/workflows` call in).

## OVERVIEW

Repository gate, WordPress asset container gate, image identity/release pinning, runner image,
Cloudflare runner and the merge train. Job failures are deliberately not filed as GitHub issues.

## WHERE TO LOOK

| Task                               | File                                        | Notes                                                               |
| ---------------------------------- | ------------------------------------------- | ------------------------------------------------------------------- |
| What CI runs                       | `check.sh`                                  | bun == `engines.bun`, then check, check:types, lint, fmt, test      |
| WordPress PHP/Apache/setup gate    | `wordpress-check.sh`                        | runs in `image` job via `tests/wordpress/plan.ts` under Docker      |
| Image tag / build / push           | `build.sh`                                  | `identity` needs no Docker; existing tags reused, never pushed over |
| Pin image for Argo CD              | `release.sh`                                | Rewrites only `images:` in `deploy/k3s`; exit 64/65/66              |
| Runner image + bootstrap           | `runner/Dockerfile`, `runner/entrypoint.sh` | One-time token -> identity on PVC; exit 78 on bad identity          |
| Terraform plan/apply on runner     | `cloudflare/run.sh`                         | State Secret + Lease in `blog`; named RBAC preflight                |
| Merge queue decisions              | `merge-train-plan.ts`                       | Pure; queue = auto-merge PRs by enable time, head moves one step    |
| Merge queue entry (REST + GraphQL) | `merge-train.ts`                            | Waits for main's release; update-branch, approves pending PR runs   |
| GitHub REST client                 | `github.ts`                                 | ky, repo-scoped endpoints, `retry: 0`                               |

## CONVENTIONS

- Merge-train logic is split pure (`merge-train-plan.ts`) vs I/O entry (`merge-train.ts`);
  tests in `tests/ci` drive the pure part. It runs at its configured workflow schedule and moves
  one PR per step; a conflicting, failing or fork PR loses auto-merge and gets a PR comment.
- Trust split: `ci.yml` runs on the repository's self-hosted blog runner (private single-owner
  repository) with a read-only token, no secrets, and no `pull_request_target`; `release.yml`,
  `domain.yml` and `merge-train.yml` run for `main` only.
- The worker image is the private GHCR package `ghcr.io/jclee941/blog/app`. `release.yml` logs in
  with its job token (`packages: write`) in a per-job `DOCKER_CONFIG`; the runner stores no registry
  credential.
- `cloudflare/run.sh` refuses a plan that deletes or touches a resource outside its allow-list.

## ANTI-PATTERNS

- Re-adding a workflow that opens GitHub issues for Job failures (removed on request).
- Publishing raw logs, process output or env values in PR comments or workflow output.

## TESTS

`bun test ./tests/ci` (workflow pins, runner labels, release pin, merge train, retired symbols);
`tests/ci/sh.ts` is the shared hermetic process helper for driving shell scripts.
