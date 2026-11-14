# Blog cluster operations

Target: k3s node `jclee-prd` (192.168.50.220), reached with `ssh youtube kubectl ...`.

| Path               | Namespace    | Argo CD Application | Contents                                                                                                           |
| ------------------ | ------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `deploy/k3s`       | `blog`       | `blog`              | web, tunnel connector, daily/reports/backup/backup-offload CronJobs, PVCs, Service NodePort 30900, NetworkPolicies |
| `deploy/k3s/ci`    | `blog-ci`    | `blog-ci`           | runner for `jclee941/blog` only                                                                                    |
| `deploy/k3s/infra` | `blog-infra` | `blog-infra`        | Role/Binding for Terraform state; no workloads                                                                     |
| `ops/namespaces`   | -            | none                | the three Namespaces, applied once by the operator                                                                 |
| `ops/argocd`       | `argocd`     | none                | three AppProjects and Applications, applied once by the operator                                                   |

## Validate (no changes persisted)

    ops/validate.sh             # render all roots
    ops/validate.sh --server    # plus server-side dry-run through ssh youtube
    bun test --timeout 30000 ./tests/infra

## Operator-created Secrets (never in Git)

| Namespace    | Secret                                                          | Keys                                                                                                                                                              | Needed by                                   |
| ------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `argocd`     | `repo-blog` (label `argocd.argoproj.io/secret-type=repository`) | `type=git`, `url=git@github.com:jclee941/blog.git`, `sshPrivateKey` (new read-only deploy key)                                                                    | Argo CD                                     |
| `blog-ci`    | `blog-ci-runner-registration` (optional)                        | `registration_token` (1-hour token from `gh api -X POST repos/jclee941/blog/actions/runners/registration-token --jq .token`; first start only, delete afterwards) | runner                                      |
| `blog-infra` | `blog-cloudflare-credentials`                                   | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`                                                                                             | domain workflow (`.cicd/cloudflare/run.sh`) |
| `blog-ci`    | `blog-ci-registry-auth`                                         | `.dockerconfigjson` (blog registry account)                                                                                                                       | runner                                      |
| `blog`       | `blog-llm`                                                      | `LLM_API_KEY`                                                                                                                                                     | daily job (required)                        |
| `blog`       | `blog-google`                                                   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`                                                                                                | reports job (optional)                      |
| `blog`       | `blog-cloudflared-token`                                        | `TUNNEL_TOKEN` (written by infra/cloudflare)                                                                                                                      | connector                                   |

Create each from a file or stdin so the value never appears in argv or shell history, for example
`kubectl -n blog create secret generic blog-llm --from-file=LLM_API_KEY=/dev/stdin`.

## Runner image

`deploy/k3s/ci/runner.yaml` uses
`registry.jclee.me/blog/github-runner:src-c993ca83f9da40cb@sha256:7ad873f1d5be76cb0945789c36af1a72ed99bf8f8c4beb583f3262eb8817971f`
(tag from the sources in `.cicd/runner`, index digest from the one-time push on 2026-11-14). When the runner
sources change, rebuild and push the new tag, then replace both tag and digest on that image line. The runner keeps its identity on the
`runner-state` PVC (local-path, 64Mi, `/runner-state`); the registration Secret is only read on the first start.

## Rollout order (not done yet)

1. Create the Secrets above, then `kubectl apply -f ops/argocd/applications.yaml`.
2. CI builds and pushes the image, then replaces the `images:` entry in `deploy/k3s/kustomization.yaml`
   with the real immutable tag or digest. Until then pods stay in ImagePullBackOff.
3. After `blog` is Synced/Healthy, the domain workspace creates the tunnel and `blog-cloudflared-token`.

## Known limits

- The node's CPU requests are 5980m of 6000m. Every blog container requests 2-4m CPU (limits are real);
  the worst concurrent request is about 16m. Memory is not constrained.
- local-path reclaims with Delete. The PVCs carry `Prune=false,Delete=false`, but deleting the claim by
  hand still deletes the data.
- NetworkPolicy enforcement by the cluster's network plugin is unproven.
