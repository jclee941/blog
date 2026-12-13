# tests - six suites, each with its own harness

Distinct domain: the suites drive real processes, real SQLite, rendered manifests, and PHP under the
production WordPress images (`bunfig.toml` enforces `randomize = true` on every run).

## OVERVIEW

`bun run test` runs everything; it needs `kubectl` (client-side kustomize) and `terraform` (`package.json` / `ci.yml` pin).

## WHERE TO LOOK

| Suite        | Harness / Guard                                                | Notes                                                                               |
| ------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `automation` | `fixture.ts`, `cli-process.ts`                                 | Loopback HTTP fake (`dailyJob`, `dailyArticleId`); `cli-process.ts` spawns CLI      |
| `automation` | `wordpress-fixture.ts`, `slack-fixture.ts`                     | Wire-level WP REST (`BLOG_CATEGORIES`, `BLOG_DATA_BLOCKS`) and Slack fake           |
| `automation` | `google-news-fixture.ts`                                       | RSS sections, article pages, batchexecute decode log                                |
| `automation` | `opendata-fixture.ts`, `opendata-samples.ts`                   | data.go.kr odcloud tables and XML gateway documents                                 |
| `core`       | `fixtures.ts`                                                  | Real `BlogStore` on a temp dir; `clock.now` is the only clock                       |
| `ci`         | `sh.ts`, `pins.test.ts`, `retired.test.ts`                     | Spawns `.cicd` scripts, asserts pinned tool versions and retired-symbol absence     |
| `infra`      | `manifests.test.ts`, `config-contract.test.ts`, `docs.test.ts` | `kubectl kustomize` renders, worker env/cadence contracts, doc consistency guards   |
| `domain`     | `run-terraform-tests.sh`, `*.tftest.hcl`, `ci.test.ts`         | Mock-provider `terraform test` on `infra/cloudflare` + `.cicd/cloudflare/run.sh`    |
| `wordpress`  | `plan.ts`, `run.php`, `apache.sh`, `finance-intent.json`       | `.cicd/wordpress-check.sh`: runs mu-plugins + scripts under WordPress Docker images |

## CONVENTIONS

- `fixture()` returns `{ env, state, wp, google, opendata, server }`. A test steers the fake services by
  setting `state` knobs before `run()`: `model` (`valid`, `invalid`, `rate`, `timeout`,
  `timeout-once`, `prose`, `linkified`, `pasted`), `unknownModels`, `stalledModels`, `servedModels`,
  `generationStatus`, `repeats` / `expandedRepeats` (body length), `feed` + `news` (trend topics),
  `modelDeny` / `modelLasting` / `modelCategories` (classifier). It records what the worker sent:
  `models`, `responseFormats`, `generationCount`, `classifyCount`, `expansions`, `newsQueries`.
  `opendata.tables` (odcloud rows per operation, filtered by the request's `cond[...]`) and
  `opendata.documents` (apis.data.go.kr XML or a status; an array answers request by request, counted
  in `opendata.requests`) play data.go.kr; `wp.data` holds the stored
  data blocks and accepts only the names `blog-opendata.php` lists.
- Tests read persisted job state and approved IDs from SQLite (`dailyJob`, `dailyArticleId`) rather than
  recomputing keys from wall-clock time; randomized order (`bunfig.toml`) must always pass.
- Default fixture env is `TOPIC_MODE=sources`, `MIN_ARTICLE_CHARS=1`, `GOOGLE_NEWS_FALLBACK=false`;
  a trend test spreads `{ ...f.env, TOPIC_MODE: "trends" }` and fills `state.feed` / `state.news`.
- Behavior of the CLI itself (exit codes, SIGTERM, alerts, run records) is tested by spawning
  `automation/cli.ts` with `spawnCli(args, f.env, overrides)` from `cli-process.ts` against the
  fixture server, never by calling its internals.
- Every process starts through `tests/ci/sh.ts` (`spawn`, `sh`, `must`, `shSync`): the child gets
  only the host's `PATH` and `TMPDIR`, a throwaway `HOME`, `TZ=UTC`, no global or system git config
  and what the test passes; `spawnCli` adds `bun --no-env-file`. Terraform providers persist in
  `userCache("blog-terraform-plugins")`.
- No sleeps. To act while the worker waits, hand the fixture a callback and await it
  (`state.onStall` resolves a `Promise.withResolvers()`); for dates use `setSystemTime` and restore
  it in `onTestFinished`. Timeouts are provoked with `LLM_TIMEOUT_MS: 50`, not by waiting.
- Warnings are asserted through `spyOn(console, "warn")`: `record()` must keep printing
  `status: "warning"` lines with `console.warn` (timings go to `console.error`).
- Every temp dir and server is released in `onTestFinished`; nothing is written under the repo.
- `tests/core` belongs to `tsconfig.core.json` and must not import `automation/`;
  `tests/automation/tsconfig.json` type-checks `automation/` + `src/core/` + the suite.

## ANTI-PATTERNS

- Mocking SQLite, `fetch` or the worker's own modules: the fakes sit behind real HTTP on purpose.
- Asserting prompt wording or log prose. Assert codes, counts, model order and parsed fields.
- Extending `manifests.test.ts` with a rule for one object when the convention is "every workload":
  loop over the rendered documents, as the existing tests do.
- A test that publishes: `f.wp.posts` is the fake's memory, and no suite may reach a real endpoint.
- `process.env`, `Bun.spawn`/`spawnSync`/`$` or `child_process` outside `tests/ci/sh.ts` (lint
  `blog/hermetic-test-process`): the developer's env, git hooks and `.env` would decide the result.
