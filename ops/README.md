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
    bun test ./tests/infra

## Operator-created Secrets (never in Git)

| Namespace | Secret                                                          | Keys                                                                                                                                                               | Needed by                                                                 |
| --------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `argocd`  | `repo-blog` (label `argocd.argoproj.io/secret-type=repository`) | `type=git`, `url=git@github.com:jclee941/blog.git`, `sshPrivateKey` (new read-only deploy key)                                                                     | Argo CD                                                                   |
| `blog`    | `blog-runner-registration` (optional)                           | `registration_token` (1-hour token from `gh api -X POST repos/jclee941/blog/actions/runners/registration-token --jq .token`; first start only, delete afterwards)  | `blog-runner`                                                             |
| `blog`    | `blog-cloudflare-credentials`                                   | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`                                                                                              | domain workflow (`.cicd/cloudflare/run.sh`)                               |
| `blog`    | `blog-registry-auth`                                            | `.dockerconfigjson` with a `ghcr.io` entry: the account's GHCR token, copied from `youtube/ytauto-registry-auth` (the kubelet's pull credential)                   | `blog-daily`, `blog-digest`, `blog-feeds`, `blog-opendata`, `blog-runner` |
| `blog`    | `tfstate-default-cloudflare`                                    | `tfstate` (written by Terraform; preserve the data, labels and annotations during migration)                                                                       | Terraform Kubernetes backend                                              |
| `blog`    | `blog-llm`                                                      | `LLM_API_KEY`                                                                                                                                                      | `blog-daily` (required)                                                   |
| `blog`    | `blog-cloudflared-token`                                        | `TUNNEL_TOKEN` (written by infra/cloudflare)                                                                                                                       | `blog-cloudflared`                                                        |
| `blog`    | `blog-db`                                                       | `MARIADB_ROOT_PASSWORD`, `MARIADB_PASSWORD` (random, no `"` or `\`; e.g. `openssl rand -hex 24`)                                                                   | `blog-db`, `blog-visitors`, `blog-wordpress`, `blog-wp-setup`             |
| `blog`    | `blog-wp-keys`                                                  | `AUTH_KEY`, `SECURE_AUTH_KEY`, `LOGGED_IN_KEY`, `NONCE_KEY`, `AUTH_SALT`, `SECURE_AUTH_SALT`, `LOGGED_IN_SALT`, `NONCE_SALT` (random, e.g. `openssl rand -hex 32`) | `blog-visitors`, `blog-wordpress`, `blog-wp-setup`                        |
| `blog`    | `blog-wp-admin`                                                 | `WP_ADMIN_USER`, `WP_ADMIN_PASSWORD`, `WP_ADMIN_EMAIL` (used once by `wp core install`)                                                                            | `blog-wp-setup`                                                           |
| `blog`    | `blog-wp-publisher`                                             | `WP_USER`, `WP_APP_PASSWORD` (written by `wp-setup.sh`; never create by hand)                                                                                      | `blog-daily`, `blog-digest`, `blog-opendata`                              |
| `blog`    | `blog-slack`                                                    | `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` (AGI app bot token and destination `#blog` channel ID), optional `SLACK_THREAD_TS` (thread timestamp)                        | `blog-daily`, `blog-digest`, `blog-opendata`, `blog-visitors`             |
| `blog`    | `blog-opendata`                                                 | `DATA_GO_KR_SERVICE_KEY` (data.go.kr 일반 인증키; every API still needs its own 활용신청 on the portal)                                                            | `blog-opendata` (required), `blog-feeds` (optional: policy-news feed)     |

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

`deploy/k3s/runner.yaml` pins the active `ghcr.io/jclee941/blog/github-runner` image line (tag
matches `.cicd/build.sh identity .cicd/runner`). When the files under `.cicd/runner` change, rebuild
and push the new tag to that private package with an owner token (`write:packages`):
`docker buildx build --platform linux/amd64 --push -t ghcr.io/jclee941/blog/github-runner:$(.cicd/build.sh identity .cicd/runner) .cicd/runner`,
then replace both tag and digest on the image line in `deploy/k3s/runner.yaml`. The runner keeps its
identity on the `runner-state` PVC (local-path, 64Mi, `/runner-state`); the registration Secret is
only read on the first start.

## Bootstrap order

1. Apply `ops/namespaces/blog.yaml`, create the operator Secrets above, and `kubectl apply -f ops/argocd/applications.yaml`.
2. Ensure `ghcr.io/jclee941/blog/app` is built/pushed and pinned in `deploy/k3s/kustomization.yaml` (`images:`).
3. After `blog` is `Synced`/`Healthy`, run the `domain` workflow so Terraform creates the tunnel and `blog-cloudflared-token`.
4. Connect Search Console, Analytics and AdSense in wp-admin through Site Kit.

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

- Check live CPU and memory headroom on `jclee-prd` with `ssh youtube kubectl describe node jclee-prd`
  (blog pods request tiny CPU reservations and fit into node slack; container limits remain enforced).
- Namespace Pod Security enforces `privileged` for the runner's host Docker socket and audits/warns
  at `restricted`. Manifest tests check the restricted baseline for all other pods. WordPress and MariaDB
  run non-root (Apache binds port 80 through `net.ipv4.ip_unprivileged_port_start=0`). There are no backups
  (the backup CronJob and its claim were removed on 2026-11-29); the last sets are on the NAS under
  `/volume1/data/k8s-pv/blog-blog-backup-pvc-8b0eccaf-e738-4bc8-837d-324f2da4a0a7`.
- local-path reclaims with Delete. The PVCs carry `Prune=false,Delete=false`, but deleting the claim by
  hand still deletes the data.
- NetworkPolicies are enforced by kube-router (worker Jobs wait in `wait-network` until pod IP sets
  converge); keep them alongside application auth as defense in depth.
