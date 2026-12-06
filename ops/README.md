# Blog cluster operations

Target: k3s node `jclee-prd` (192.168.50.220), reached with `ssh youtube kubectl ...`.

| Path             | Namespace | Argo CD Application | Contents                                                                                                                                                                  |
| ---------------- | --------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy/k3s`     | `blog`    | `blog`              | WordPress, MariaDB, wp-setup PostSync Job, tunnel, CronJobs, PVCs, Service `blog` (ClusterIP 8080), NetworkPolicies, runner for `jclee941/blog`, and Terraform state RBAC |
| `ops/namespaces` | -         | none                | the `blog` Namespace, applied by the operator                                                                                                                             |
| `ops/argocd`     | `argocd`  | none                | the `blog` AppProject and Application, applied by the operator                                                                                                            |

## Validate (no changes persisted)

    ops/validate.sh             # render deploy/k3s
    ops/validate.sh --server    # plus server-side dry-run through ssh youtube
    bun test --timeout 30000 ./tests/infra

## Operator-created Secrets (never in Git)

| Namespace | Secret                                                          | Keys                                                                                                                                                               | Needed by                                               |
| --------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `argocd`  | `repo-blog` (label `argocd.argoproj.io/secret-type=repository`) | `type=git`, `url=git@github.com:jclee941/blog.git`, `sshPrivateKey` (new read-only deploy key)                                                                     | Argo CD                                                 |
| `blog`    | `blog-runner-registration` (optional)                           | `registration_token` (1-hour token from `gh api -X POST repos/jclee941/blog/actions/runners/registration-token --jq .token`; first start only, delete afterwards)  | runner                                                  |
| `blog`    | `blog-cloudflare-credentials`                                   | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`                                                                                              | domain workflow (`.cicd/cloudflare/run.sh`)             |
| `blog`    | `blog-registry-auth`                                            | `.dockerconfigjson` with a `ghcr.io` entry: the account's GHCR token, copied from `youtube/ytauto-registry-auth` (the kubelet's pull credential)                   | daily, digest, feeds, opendata, runner                  |
| `blog`    | `tfstate-default-cloudflare`                                    | `tfstate` (written by Terraform; preserve the data, labels and annotations during migration)                                                                       | Terraform Kubernetes backend                            |
| `blog`    | `blog-llm`                                                      | `LLM_API_KEY`                                                                                                                                                      | daily (required)                                        |
| `blog`    | `blog-cloudflared-token`                                        | `TUNNEL_TOKEN` (written by infra/cloudflare)                                                                                                                       | connector                                               |
| `blog`    | `blog-db`                                                       | `MARIADB_ROOT_PASSWORD`, `MARIADB_PASSWORD` (random, no `"` or `\`; e.g. `openssl rand -hex 24`)                                                                   | MariaDB, WordPress, wp-setup, visitors                  |
| `blog`    | `blog-wp-keys`                                                  | `AUTH_KEY`, `SECURE_AUTH_KEY`, `LOGGED_IN_KEY`, `NONCE_KEY`, `AUTH_SALT`, `SECURE_AUTH_SALT`, `LOGGED_IN_SALT`, `NONCE_SALT` (random, e.g. `openssl rand -hex 32`) | WordPress, wp-setup, visitors                           |
| `blog`    | `blog-wp-admin`                                                 | `WP_ADMIN_USER`, `WP_ADMIN_PASSWORD`, `WP_ADMIN_EMAIL` (used once by `wp core install`)                                                                            | wp-setup                                                |
| `blog`    | `blog-wp-publisher`                                             | `WP_USER`, `WP_APP_PASSWORD` (written by the wp-setup Job; never create by hand)                                                                                   | daily, digest                                           |
| `blog`    | `blog-slack`                                                    | `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` (AGI app bot token and destination `#blog` channel ID), optional `SLACK_THREAD_TS` (thread timestamp)                        | visitors, daily, digest, opendata                       |
| `blog`    | `blog-opendata`                                                 | `DATA_GO_KR_SERVICE_KEY` (data.go.kr 일반 인증키; every API still needs its own 활용신청 on the portal)                                                            | opendata (required), feeds (optional: policy-news feed) |

Create each from a file or stdin so the value never appears in argv or shell history, for example
`kubectl -n blog create secret generic blog-llm --from-file=LLM_API_KEY=/dev/stdin`.

The `CLOUDFLARE_API_TOKEN` in `blog-cloudflare-credentials` needs these permissions:

- Zone / Zone: Read and Zone / DNS: Edit on `jclee.me` (the proxied `blog` and apex CNAMEs).
- Account / Cloudflare Tunnel: Edit (the blog tunnel, its config and connector token).
- Zone / Cache Settings: Edit (`infra/cloudflare/cache.tf` manages the zone's
  `http_request_cache_settings` ruleset, which caches anonymous HTML per origin `Cache-Control`).
- Zone / Cache Purge: Purge (clear the edge after a bad cache rule or a WordPress header change;
  Terraform does not call it, so the operator can purge without a broader token).

## Runner image

`deploy/k3s/runner.yaml` uses
`ghcr.io/jclee941/blog/github-runner:src-81f04665c6085fa2@sha256:560b706b43d7a23dcf9d3460666e60b42b90143b200402a2ccfb9fa81e84e733`
(tag from the sources in `.cicd/runner`, digest from the push on 2026-12-04). When the runner sources
change, rebuild and push the new tag to that private package with an owner token (`write:packages`):
`docker buildx build --platform linux/amd64 --push -t <image>:<tag> .cicd/runner`. Then replace both
tag and digest on that image line. The runner keeps its identity on the
`runner-state` PVC (local-path, 64Mi, `/runner-state`); the registration Secret is only read on the first start.

## Rollout order (not done yet)

1. Create the Secrets above, then `kubectl apply -f ops/argocd/applications.yaml`.
2. CI builds and pushes the image, then replaces the `images:` entry in `deploy/k3s/kustomization.yaml`
   with the real immutable tag or digest. Until then pods stay in ImagePullBackOff.
3. After `blog` is Synced/Healthy, the domain workspace creates the tunnel and `blog-cloudflared-token`.
4. Search Console, Analytics and AdSense are connected by the site owner in wp-admin through Site Kit.

## One-time namespace migration

1. Pause the runner workflows and let active jobs finish, especially the Cloudflare workflow.
   Confirm the old Terraform state is unlocked and take a protected backup.
2. Copy `tfstate-default-cloudflare` and `blog-cloudflare-credentials` from `blog-infra` to `blog`.
   Preserve the state Secret's data, labels and annotations, omitting server-generated metadata.
   Do not copy the lock Lease. Recreate `blog-ci` Secret `blog-ci-registry-auth` as
   `blog/blog-registry-auth`, preserving its data and type. Keep all values out of Git and logs.
3. Apply `ops/namespaces/blog.yaml` to set `enforce: privileged`, then apply
   `ops/argocd/applications.yaml`. Let the `blog` app sync the consolidated manifests.
4. Scale `statefulset/blog-runner` in `blog-ci` to zero and wait until the pod has stopped to free
   its CPU request. Remove its offline registration from GitHub so the new runner can use the
   same name. Create `blog/blog-runner-registration` with a fresh token and restart the new pod
   if it already started without the token. Verify it is online, then delete the registration Secret.
5. Verify the domain workflow can plan against the copied state without recreating existing
   resources. Resume runner workflows and delete the retired `blog-ci` and `blog-infra`
   Applications, AppProjects and namespaces only after the new runner and state are verified.

## Release and CI

`main` is protected by the GitHub ruleset `main` (no direct push, force push or deletion; PR with
checks `check` and `image`, squash merge). After `ci` succeeds on main, `release.yml` builds the
image on the runner, pushes it to the private package `ghcr.io/jclee941/blog/app` with its job token
(`packages: write`; the runner stores no registry credential) and pins it in
`deploy/k3s/kustomization.yaml` with the `blog-release` deploy key
(repository secret `RELEASE_DEPLOY_KEY`) over `ssh.github.com:443`, because runner egress is 443
only. The kubelet pulls the worker and runner images with `blog-registry-auth`. A later PR may need
its branch updated after a pin commit. Rollback is a revert PR of the pin.

## Known limits

- The node's CPU requests are 6000m of 6000m (other namespaces reserve far more than they use), so a new
  pod schedules only into requests a running pod gives back. Long-running blog pods (WordPress, MariaDB,
  connector) request 1m each and wp-setup 1m; the 2m daily Jobs fit into that slack. Limits are real.
  Memory is not constrained.
- Namespace Pod Security enforces `privileged` for the runner's host Docker socket and audits/warns
  at `restricted`. Manifest tests check the restricted baseline for all other pods. WordPress and MariaDB
  run non-root (Apache binds port 80 through `net.ipv4.ip_unprivileged_port_start=0`). There are no backups
  (the backup CronJob and its claim were removed on 2026-11-29); the last sets are on the NAS under
  `/volume1/data/k8s-pv/blog-blog-backup-pvc-8b0eccaf-e738-4bc8-837d-324f2da4a0a7`.
- local-path reclaims with Delete. The PVCs carry `Prune=false,Delete=false`, but deleting the claim by
  hand still deletes the data.
- NetworkPolicy enforcement by the cluster's network plugin is unproven.
