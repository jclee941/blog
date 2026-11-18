# deploy/k3s - Kustomize roots and WordPress assets

**Why this file:** score ~12 (27 files, 3 Kustomize roots, `wordpress/` ConfigMap sources).
Distinct domain: cluster manifests, asserted by `tests/infra/manifests.test.ts`.

## OVERVIEW

Three Argo CD roots: `.` (namespace `blog`: WordPress, MariaDB, tunnel connector, wp-setup hook,
CronJobs), `ci/` (`blog-ci` runner), `infra/` (`blog-infra` Terraform state RBAC).

## WHERE TO LOOK

| Task                              | File                                          | Notes                                                            |
| --------------------------------- | --------------------------------------------- | ---------------------------------------------------------------- |
| Root resources, ConfigMaps, image | `kustomization.yaml`                          | `blog-env`, `wordpress-*` generators; `images:` = bot            |
| Worker/backup schedules           | `jobs.yaml`                                   | `daily` :10, `digest` 21:30, `migrate-existing` off, `backup` 04 |
| WordPress Deployment / Service    | `wordpress.yaml`                              | 1 Recreate replica; Service `blog` keeps port 8080               |
| Database / volumes                | `mariadb.yaml`, `storage.yaml`                | StatefulSet PVC `Retain`; local-path + `nfs-nas` (backup)        |
| Bootstrap hook                    | `wp-setup.yaml` + `wordpress/wp-setup.sh`     | PostSync; init `core.sh` copies pinned core first                |
| Cross-namespace RBAC              | `rbac.yaml`                                   | connector-token writer, `wp-setup`, read-only `job-watch`        |
| Traffic rules                     | `networkpolicy.yaml`, `ci/networkpolicy.yaml` | default deny both ways; each flow explicit                       |
| Theme, SEO, pages                 | `wordpress/blog-*.php/.css`, `page-*.html`    | mounted as mu-plugins / scripts ConfigMaps                       |
| Backups                           | `wordpress/backup.sh`                         | DB dump with the MariaDB image, wp-content read-only             |
| Runner pod                        | `ci/runner.yaml`                              | Documented exception: host Docker socket, root                   |

## CONVENTIONS

- A new file under `wordpress/` must be listed in a `configMapGenerator` here, or it never mounts.
- Every container: requests + limits, pinned image, non-root, read-only rootfs, no default SA
  token (runner pod is the one documented exception).
- Every CronJob: `concurrencyPolicy: Forbid` + `kubernetes.io/hostname: jclee-prd`. Worker
  CronJobs wait in a bounded `wait-network` init container; `backup` waits inside `backup.sh`.
- `daily` keeps `successfulJobsHistoryLimit: 6`: job-watch closes issues from that evidence.
- Secrets appear only as `secretKeyRef` or `/run/secrets/...` files; `*_FILE` env vars for WP.

## ANTI-PATTERNS

- Cluster-scoped kinds or Namespace objects in any root (Namespaces live in `ops/namespaces`).
- A namespace transformer: it would rewrite the cross-namespace RoleBinding subjects.
- Widening `job-watch` beyond get/list Jobs+pods and get pods/log, or any Secret read.
- Runner egress to cluster ranges beyond the `youtube` cpa-core pods on TCP 8317.
- Pull-request workflows targeting the runner labels `self-hosted, blog, k3s, docker`.

## VERIFY

`bun test ./tests/infra ./tests/ci`; `ops/validate.sh [--server]` renders all roots.
