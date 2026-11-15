# Blog cluster operations

Target: k3s node `jclee-prd` (192.168.50.220), reached with `ssh youtube kubectl ...`.

| Path               | Namespace    | Argo CD Application | Contents                                                                                                                                                                       |
| ------------------ | ------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deploy/k3s`       | `blog`       | `blog`              | WordPress, MariaDB, wp-setup PostSync Job, tunnel connector, daily/backup CronJobs, suspended migrate-existing CronJob, PVCs, Service `blog` (ClusterIP 8080), NetworkPolicies |
| `deploy/k3s/ci`    | `blog-ci`    | `blog-ci`           | runner for `jclee941/blog` only                                                                                                                                                |
| `deploy/k3s/infra` | `blog-infra` | `blog-infra`        | Role/Binding for Terraform state; no workloads                                                                                                                                 |
| `ops/namespaces`   | -            | none                | the three Namespaces, applied once by the operator                                                                                                                             |
| `ops/argocd`       | `argocd`     | none                | three AppProjects and Applications, applied once by the operator                                                                                                               |

## Validate (no changes persisted)

    ops/validate.sh             # render all roots
    ops/validate.sh --server    # plus server-side dry-run through ssh youtube
    bun test --timeout 30000 ./tests/infra

## Operator-created Secrets (never in Git)

| Namespace    | Secret                                                          | Keys                                                                                                                                                               | Needed by                                   |
| ------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `argocd`     | `repo-blog` (label `argocd.argoproj.io/secret-type=repository`) | `type=git`, `url=git@github.com:jclee941/blog.git`, `sshPrivateKey` (new read-only deploy key)                                                                     | Argo CD                                     |
| `blog-ci`    | `blog-ci-runner-registration` (optional)                        | `registration_token` (1-hour token from `gh api -X POST repos/jclee941/blog/actions/runners/registration-token --jq .token`; first start only, delete afterwards)  | runner                                      |
| `blog-infra` | `blog-cloudflare-credentials`                                   | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`                                                                                              | domain workflow (`.cicd/cloudflare/run.sh`) |
| `blog-ci`    | `blog-ci-registry-auth`                                         | `.dockerconfigjson` (blog registry account)                                                                                                                        | runner                                      |
| `blog`       | `blog-llm`                                                      | `LLM_API_KEY`                                                                                                                                                      | daily, migrate-existing (required)          |
| `blog`       | `blog-cloudflared-token`                                        | `TUNNEL_TOKEN` (written by infra/cloudflare)                                                                                                                       | connector                                   |
| `blog`       | `blog-db`                                                       | `MARIADB_ROOT_PASSWORD`, `MARIADB_PASSWORD` (random, no `"` or `\`; e.g. `openssl rand -hex 24`)                                                                   | MariaDB, WordPress, wp-setup, backup        |
| `blog`       | `blog-wp-keys`                                                  | `AUTH_KEY`, `SECURE_AUTH_KEY`, `LOGGED_IN_KEY`, `NONCE_KEY`, `AUTH_SALT`, `SECURE_AUTH_SALT`, `LOGGED_IN_SALT`, `NONCE_SALT` (random, e.g. `openssl rand -hex 32`) | WordPress, wp-setup                         |
| `blog`       | `blog-wp-admin`                                                 | `WP_ADMIN_USER`, `WP_ADMIN_PASSWORD`, `WP_ADMIN_EMAIL` (used once by `wp core install`)                                                                            | wp-setup                                    |
| `blog`       | `blog-wp-publisher`                                             | `WP_USER`, `WP_APP_PASSWORD` (written by the wp-setup Job; never create by hand)                                                                                   | daily, migrate-existing                     |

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
4. Once `blog-wp-publisher` exists (written by the wp-setup PostSync hook) and the release has pinned the
   worker image, move the article the retired static site published into WordPress, once:

       kubectl -n blog create job --from=cronjob/migrate-existing migrate-existing-manual
       kubectl -n blog logs -f job/migrate-existing-manual

   It is idempotent (a succeeded run replays its result; an already-posted article is skipped).
   Search Console, Analytics and AdSense are connected by the site owner in wp-admin through Site Kit.

## Known limits

- The node's CPU requests are 6000m of 6000m (other namespaces reserve far more than they use), so a new
  pod schedules only into requests a running pod gives back. Long-running blog pods (WordPress, MariaDB,
  connector) request 1m each and wp-setup 1m; the 2m daily/backup Jobs fit into that slack. Limits are real.
  Memory is not constrained.
- WordPress and MariaDB run non-root under the namespace's `restricted` Pod Security level (Apache binds port 80
  through the allowed sysctl `net.ipv4.ip_unprivileged_port_start=0`). Backups: `/backup/wordpress/<stamp>` on
  `blog-backup`, newest 7 kept; restore steps are in `deploy/k3s/wordpress/backup.sh`.
- local-path reclaims with Delete. The PVCs carry `Prune=false,Delete=false`, but deleting the claim by
  hand still deletes the data.
- NetworkPolicy enforcement by the cluster's network plugin is unproven.
