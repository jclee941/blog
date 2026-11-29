# src/core - storage kernel

**Why this file:** score 11 (index.ts module boundary: 6 named exports + `export * from "./schema"`,
`BlogStore` referenced 67x across 18 files). Distinct domain: fenced SQLite state + immutable content-addressed files.

## OVERVIEW

Leased, crash-safe local storage for sources, drafts, approved articles and job rows. No network.

## WHERE TO LOOK

| Task                                   | File                       | Notes                                                    |
| -------------------------------------- | -------------------------- | -------------------------------------------------------- |
| Public surface                         | `index.ts`                 | Import only from here (`../src/core`), never deep paths  |
| Facade, lease API                      | `store.ts`                 | `acquire` also runs `jobs.recover` before returning      |
| SQLite connection, lease rows, PRAGMAs | `state.ts`                 | Internal seam `State`; not exported                      |
| Sources / drafts / approval rules      | `content.ts`               | Provenance + verbatim-quote checks, slug/body collisions |
| Job state machine                      | `jobs.ts`                  | `claim` / `finish` / `recover`; outcome union            |
| Zod schemas + branded types            | `schema.ts`                | Strict objects; types are `z.infer` of schemas           |
| Durable writes, hashing, data paths    | `files.ts`                 | write tmp -> fsync -> rename -> fsync dir                |
| Typed failures                         | `errors.ts`                | `StorageError.code` union                                |
| SQL schema (v1)                        | `../../db/001-initial.sql` | Contains unused `releases` table; leave it               |

## INVARIANTS (do not break)

- Every content/job mutation rechecks the lease token inside a synchronous `BEGIN IMMEDIATE`
  transaction (`State.write`). An expired writer must never commit. Never `await` inside a
  transaction. `release` alone deletes its own token's row without that check.
- Files under `sources/`, `drafts/`, `approved/` are immutable and content-addressed; the file
  is durably written BEFORE the SQLite row referencing it commits.
- Source identity: `id = sha256(url + "\n" + sha256(content))`; same URL+content returns the
  original snapshot and first `fetchedAt`.
- Completed job keys are immutable. Only `retryable` rows may be reclaimed (attempt++).
  Permanent failure needs a new operator key, never a status rewrite.
- `JobKindSchema` keeps `reports`, `backup`, `recover` although unused: old rows must still parse.
- `saveIntegration` / `saveReport` are retained but unwritten (Site Kit took over); keep, don't extend.
- `Article.keyPoints` (2-3 strings; the worker keeps them plain) stays optional: older approved files lack it.
- Approved `publishedAt` is immutable; `updatedAt` cannot go backwards; future dates rejected.
- PRAGMAs: WAL, `synchronous = FULL`, `foreign_keys = ON`, `busy_timeout = 5000`. Not for NFS.

## CONVENTIONS

- Boundary parse failures surface as Zod errors; domain failures as `StorageError` with code
  `busy | lease-lost | conflict | missing | invalid-transition | provenance | unsafe-content`.
- Filesystem/SQLite errors propagate; do not catch-and-wrap them.
- `StoreOptions.now` is the only clock seam; tests inject it instead of mocking Date.
- Lease TTL positive and <= 3,600,000 ms; callers heartbeat every 60 s.

## ANTI-PATTERNS

- Adding network, model or WordPress logic here (belongs in `automation/`).
- Exporting `State` or raw `db` handles to callers.
- Mocking SQLite in tests: `tests/core` uses real connections on temp dirs.
- Changing the schema without a new `db/` migration: `state.ts` refuses `user_version > 1`.

## TESTS

`bun run check:core` (types for core + `tests/core` only) and `bun run test:core`.
Fixtures: `tests/core/fixtures.ts`.
