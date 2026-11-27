# deploy/k3s - Kustomize root and WordPress assets

**Why this file:** score ~12 (Kustomize manifests and `wordpress/` ConfigMap sources).
Distinct domain: cluster manifests, asserted by `tests/infra/manifests.test.ts`.

## OVERVIEW

One Argo CD root in namespace `blog`: WordPress, MariaDB, tunnel connector, wp-setup hook,
CronJobs, GitHub Actions runner and Terraform state RBAC.

## WHERE TO LOOK

| Task                              | File                                               | Notes                                                                             |
| --------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------- |
| Root resources, ConfigMaps, image | `kustomization.yaml`                               | `blog-env`, `blog-wordpress-*` generators; `images:` = bot                        |
| Worker/backup schedules           | `jobs.yaml`                                        | `blog-daily` :10, `-feeds` */15, `-digest` 21:30, `-visitors` 22:00, `-backup` 04 |
| WordPress Deployment / Service    | `wordpress.yaml`                                   | 1 replica, surge rollout; Service `blog` keeps port 8080                          |
| Database / volumes                | `mariadb.yaml`, `storage.yaml`                     | StatefulSet PVC `Retain`; every claim local-path, no NFS (backup too)             |
| Bootstrap hook                    | `wp-setup.yaml` + `wordpress/wp-setup.sh`          | PostSync; init `core.sh` copies pinned core first                                 |
| Namespace RBAC                    | `rbac.yaml`, `serviceaccounts.yaml`                | Roles: Terraform state, connector token, `blog-wp-setup`                          |
| Cloudflare tunnel connector       | `connector.yaml`                                   | token Secret written by `blog-connector-token-writer`                             |
| PHP / Apache / core copy          | `wordpress/php.ini`, `apache-blog.conf`, `core.sh` | plus `config-extra.php`; each in its own `configMapGenerator`                     |
| Traffic rules                     | `networkpolicy.yaml`, `runner-networkpolicy.yaml`  | default deny both ways; shared DNS and explicit flows                             |
| Theme, SEO, pages                 | `wordpress/blog-*.php/.css`, `page-*.html`         | mounted as mu-plugins / scripts ConfigMaps                                        |
| Visitor + search stats (Site Kit) | `wordpress/blog-analytics.php`                     | admin `GET /wp-json/blog/v1/visitors?days=N`; nightly report adds index sample    |
| Backups                           | `wordpress/backup.sh`                              | DB dump with the MariaDB image, wp-content read-only                              |
| Runner pod                        | `runner.yaml`                                      | Documented exception: host Docker socket, root                                    |

## CONVENTIONS

- Names: every object is `blog` or `blog-<component>` (Deployment, CronJob, ConfigMap,
  ServiceAccount, Role, NetworkPolicy named after the workload it selects); pod labels are
  `app.kubernetes.io/name: blog` + `app.kubernetes.io/component: <component>`. The only exception is
  the `wp-content` claim: renaming a PVC means moving its data. A manifest test asserts this.
- A new file under `wordpress/` must be listed in a `configMapGenerator` here, or it never mounts.
- Every container: requests + limits, pinned image, non-root, read-only rootfs, no default SA
  token (runner pod is the one documented security exception). Namespace admission enforces
  `privileged` for the runner; manifest tests assert restricted settings for the other pods.
- Every CronJob: `concurrencyPolicy: Forbid` + `kubernetes.io/hostname: jclee-prd`. Worker
  CronJobs wait in a bounded `wait-network` init container; `backup` waits inside `backup.sh`.
- Worker egress to the model proxy is selector-based (namespace `youtube`: `cpa-core` 8316/8317,
  `cpa-admission` 8080), not the externalIP; a proxy port change needs a `networkpolicy.yaml` edit.
- Secrets appear only as `secretKeyRef` or `/run/secrets/...` files; `*_FILE` env vars for WP.
- The per-post AI disclosure in `wordpress/blog-magazine.php` names the model as literal text
  (`GEMINI-4-NEON(보조 GEMINI-4-HYDROGEN)`); a switch of `LLM_MODEL` or the first
  `LLM_FALLBACK_MODEL` (it can write expansions) in `kustomization.yaml` must update it too.

## ANTI-PATTERNS

- Cluster-scoped kinds or Namespace objects in any root (Namespaces live in `ops/namespaces`).
- A namespace transformer: resources and RoleBinding subjects declare `blog` explicitly.
- Runner egress to cluster pod/service ranges (it needs only the API server and public 443/5051).
- Pull-request workflows targeting the runner labels `self-hosted, blog, k3s, docker`.

## VERIFY

`bun test ./tests/infra ./tests/ci`; `ops/validate.sh [--server]` renders the root.
