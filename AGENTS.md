# Project guide

blog.jclee.me runs WordPress on k3s and a Bun TypeScript publication worker.
Read `automation/README.md` for the operator contract and `docs/architecture.md`
for storage, publication and deployment behavior.

## Publication scheduling

- `automation/config.ts` parses `PUBLISH_PERIOD` as `day` or `hour`, defaulting
  to `day`. The deployed `blog-env` ConfigMap sets it to `hour`.
- The `daily` CronJob runs at minute 10 every hour, `10 * * * *`, in
  `Asia/Seoul`. Keep concurrency policy `Forbid` and active deadline 3000
  seconds, below the 3600-second period.
- Job keys and article identities use UTC. Day mode preserves
  `daily:YYYY-MM-DD` and `daily-YYYY-MM-DD`. Hour mode uses
  `daily:YYYY-MM-DDTHH` and `daily-YYYY-MM-DD-HH`.
- `MAX_NEW_ARTICLES` limits operator runs per selected period; zero disables
  creation. `--force-new` needs an operator key and only bypasses that period's
  already-published limit.
- Exhausted eligible trends finish successfully with
  `{"status":"skipped","code":"no-eligible-trend"}`. A succeeded key replays
  its result; the next period checks again. Network and model failures still fail.
- Keep `automation/config.ts`, `deploy/k3s/kustomization.yaml`, worker Jobs
  and the operator documentation in sync.

## Conventions and checks

Use Bun only, strict Zod schemas at external boundaries, readonly domain values,
`import type` and conditional spreads for optional properties. Do not introduce
`any`, non-null assertions or em dashes in worker string literals. Keep existing
job keys idempotent and use `WorkerError` failure codes.

Run `.cicd/check.sh` before committing. It checks strict types, lint, formatting
and all tests. Never hand-edit the deployment image pin; `.cicd/release.sh` owns it.
