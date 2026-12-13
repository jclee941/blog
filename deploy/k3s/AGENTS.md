# deploy/k3s - Kustomize root and WordPress assets

Distinct domain: cluster manifests, asserted by `tests/infra/manifests.test.ts` and `config-contract.test.ts`.

## OVERVIEW

One Argo CD root in namespace `blog`: WordPress, MariaDB, tunnel connector, wp-setup hook,
CronJobs, GitHub Actions runner and Terraform state RBAC.

## WHERE TO LOOK

| Task                              | File                                               | Notes                                                                                                                         |
| --------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Root resources, ConfigMaps, image | `kustomization.yaml`                               | `worker.env` (`blog-env`), `blog-wordpress-*` generators (incl. `blog-wordpress-assets`); `images:` = bot                     |
| Worker schedules                  | `jobs.yaml`                                        | schedules and deadlines are documented in `AGENTS.md` (`## SCHEDULED JOBS`)                                                   |
| WordPress StatefulSet / Service   | `wordpress.yaml`                                   | 2 replicas (`blog-wordpress-0/1`), `preStop` sleep, `blog-wordpress-assets` mount; Service `blog` keeps port 8080             |
| Database / volumes                | `mariadb.yaml`, `storage.yaml`                     | StatefulSet PVC `Retain`; every claim local-path, no NFS; no backups                                                          |
| Bootstrap hook                    | `wp-setup.yaml` + `wordpress/wp-setup.sh`          | PostSync; init `core.sh` copies core first; ensures pages and `BLOG_CATEGORIES`; saves a page only when its file differs      |
| Namespace RBAC                    | `rbac.yaml`, `serviceaccounts.yaml`                | Roles: Terraform state, connector token, `blog-wp-setup`                                                                      |
| Cloudflare tunnel connector       | `connector.yaml`                                   | 2 replicas (`blog-cloudflared-0/1`); token Secret written by `blog-connector-token-writer`                                    |
| PHP / Apache / core copy          | `wordpress/php.ini`, `apache-blog.conf`, `core.sh` | `Alias` serves `blog-magazine.css` from `blog-wordpress-assets` at `/wp-content/mu-plugins/blog-magazine.css`                 |
| Traffic rules                     | `networkpolicy.yaml`, `runner-networkpolicy.yaml`  | default deny both ways; shared DNS and explicit flows                                                                         |
| Theme, SEO, pages                 | `wordpress/blog-*.php/.css`, `page-*.html`         | mounted via `blog-wordpress-mu-plugins`, `blog-wordpress-assets`, `blog-wordpress-scripts`                                    |
| Calculators (loan, 청약 가점)     | `wordpress/blog-calculator.php` + its two pages    | WordPress strips forms and scripts from page bodies, so the plugin renders the tool                                           |
| Public data blocks                | `wordpress/blog-opendata.php`                      | stores `BLOG_DATA_BLOCKS` (`POST /wp-json/blog/v1/data/<name>`) and renders `[blog_data name="..."]`                          |
| Visitor + search stats (Site Kit) | `wordpress/blog-analytics.php`                     | admin `GET /wp-json/blog/v1/visitors?days=N`; GSC Sitemaps API (`BLOG_GSC_SITEMAP_DELAY`/`COOLDOWN`) + status; nightly report |
| Runner pod                        | `runner.yaml`                                      | Documented exception: host Docker socket, root                                                                                |

## CONVENTIONS

- Names: every object is `blog` or `blog-<component>` (StatefulSet, CronJob, ConfigMap,
  ServiceAccount, Role, NetworkPolicy named after the workload it selects); pod labels are
  `app.kubernetes.io/name: blog` + `app.kubernetes.io/component: <component>`. The only exception is
  the `wp-content` claim: renaming a PVC means moving its data. A manifest test asserts this.
- Pod names follow from that: every always-on workload is a `StatefulSet` (`blog-db-0`,
  `blog-wordpress-0`/`1`, `blog-cloudflared-0`/`1`, `blog-runner-0`), CronJob pods are
  `blog-<job>-<run>-<id>`, and a Job made by hand is `blog-verify-<topic>`. The component label is
  the pod's network role and differs from the name in two places: `blog-db` is `mariadb` (a
  StatefulSet selector is immutable, so changing the label means recreating the database pod) and
  the worker CronJobs `blog-daily`, `blog-digest`, `blog-feeds` and `blog-opendata` share
  `worker`, the label their one NetworkPolicy selects.
- A new file under `wordpress/` must be listed in a `configMapGenerator` here, and each ConfigMap
  must stay under Kubernetes's 256 KiB `last-applied-configuration` annotation limit.
- Every container: requests + limits, pinned image, non-root, read-only rootfs, no default SA
  token (runner pod is the one documented security exception). Namespace admission enforces
  `privileged` for the runner; manifest tests assert restricted settings for the other pods.
- The worker and runner images are private GHCR packages (`ghcr.io/jclee941/blog/app`,
  `ghcr.io/jclee941/blog/github-runner`): a pod that runs one names
  `imagePullSecrets: blog-registry-auth`, or it stays in ImagePullBackOff. A manifest test asserts this.
- Every CronJob: `concurrencyPolicy: Forbid` + `kubernetes.io/hostname: jclee-prd`. Worker
  CronJobs wait in a bounded `wait-network` init container.
- Worker egress to the model proxy allows only the `youtube` namespace selector (no pinned pod labels
  or ports, so proxy port changes in `youtube` never break daily runs).
- Secrets appear only as `secretKeyRef` or `/run/secrets/...` files; `*_FILE` env vars for WP.
- The per-post AI disclosure in `wordpress/blog-magazine.php` says the post was written with AI
  but never names the model (owner's choice, 2026-11-30), so a model switch does not touch it.

## ANTI-PATTERNS

- Cluster-scoped kinds or Namespace objects in any root (Namespaces live in `ops/namespaces`).
- A namespace transformer: resources and RoleBinding subjects declare `blog` explicitly.
- Runner egress to cluster pod/service ranges (it needs only the API server and public 443).
- Pull-request workflows targeting the runner labels `self-hosted, blog, k3s, docker`.

## VERIFY

`bun test ./tests/infra ./tests/ci`; `ops/validate.sh [--server]` renders and dry-runs the root.
