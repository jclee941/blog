# Draft fixes for job failures

`job-fix-pr` follows successful `job-watch` workflow runs on main and supports
manual dispatch on main. GitHub suppresses issue events created with a
workflow token, so the workflow deliberately scans issues instead of listening
for issue events. It needs only its workflow token with contents, pull request,
and issue write permissions. It never merges a PR.

Only open issues labeled `job-failure` whose author is `github-actions[bot]`
qualify. Their hidden fingerprint and positive occurrence count must match the
watcher's format. Comments record `<!-- fix-attempt: <issue>-<count> -->`
before any model or git work. Each count gets at most one attempt, including
failed or interrupted attempts. Manual dispatch scans unattempted occurrences;
it does not bypass this limit. A new occurrence count permits another attempt.
One global concurrency group serializes all automatic and manual runs; each
run handles at most one issue. An existing open PR with
`<!-- fix-for: <fingerprint> -->` causes a skip comment instead of another PR.

Context consists of the issue body (8,000 characters), ten recent commit
subjects (3,000 characters), and up to 6,500 characters per file. The final
context is capped at 48,000 characters. Paths come only from the map in
`.cicd/fix-context.ts`:

| Failure                                  | Context owners                                                        |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `http-*`                                 | HTTP, collection, Google News, trends, redirect and Google News tests |
| `storage-*`, lease/content/job conflicts | Core content, errors, files, jobs, state, store, job tests            |
| `stale-source`                           | Collection, validation, Google News, freshness tests                  |
| Other daily codes                        | Worker, model, validation, candidates, failure tests                  |
| Backup                                   | Backup script                                                         |

The proxy receives this data and a strict JSON request for `diff` and
`explanation`, using model `gemini-app-4-hydrogen`. The parser accepts outer JSON
or diff fences and removes the proxy's identical-URL Markdown wrappers.
It rejects extra JSON fields, oversized output, changes outside the context,
file creation/deletion, renames, mode changes and binary diffs. Git still
validates unified diff hunks with `git apply --check` before applying anything.

The script creates `fix/auto-<fingerprint-slug>-<issue>`, applies the diff and
runs `.cicd/check.sh` without the workflow or LLM key in its child environment.
Only a passing check permits a commit and push. The PR is always a draft,
contains the model's explanation, `Fixes #<issue>` and the fingerprint marker.
Draft creation uses the GitHub REST API's `draft: true`, the same operation as
`gh pr create --draft`, so the runner needs no additional CLI installation.
Failures update the attempt comment with the stage and a stable short reason;
raw model responses, process output, and credentials are never commented.
Pre-push failures publish no branch. If draft creation fails after a successful
push, the script removes that new remote branch before reporting the failure.
A reporting outage after PR creation leaves the draft intact.

Operator setup after merging both branches:

1. Create repository Actions secret `BLOG_LLM_API_KEY` with a proxy API key.
2. Enable the repository setting allowing GitHub Actions to create pull requests.
3. Let the normal Argo CD `blog` sync install the runtime read-only
   Role, six-success Job retention, and runner egress change. No new RBAC grant
   is needed beyond the issue watcher's Role.
4. Ensure the proxy's own ingress policy, if present, admits pods labeled
   `app.kubernetes.io/name: blog-runner` from namespace `blog`. This repository
   only owns the source egress policy.

The runner's only added egress is TCP 8317 to pods labeled
`app.kubernetes.io/component: cpa-core` in namespace `youtube`, matching the
existing worker-to-proxy policy and Service target port. Public/cluster
destinations otherwise retain their current rules.

Workflow-token pushes and PR creation do not automatically start other
workflows. The local gate result is recorded in the attempt comment; reviewers
can trigger the normal review checks according to repository policy.
Model-proposed code and the draft PR remain subject to human review.
