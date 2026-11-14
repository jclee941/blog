# Publication operations

Run from the package root (`/app` in the container), using Bun 1.4.4.

```sh
bun run start
bun run job:daily
bun run worker publish <article-id> [operator-job-key]
bun run worker refresh <existing-article-id> <unique-operator-job-key>
bun run job:reports
bun run job:backup
bun run recover
bun test --timeout 30000 ./tests/automation
```

`start` needs only the initial static site and data directory, never a model
credential. It checks the current pointer on each request. A broken pointer
fails closed. Health is `/healthz`; readiness is `/readyz`; default port is 8080. Only public static files are served.

`daily` uses the UTC `daily:YYYY-MM-DD` job key and
`daily-YYYY-MM-DD` article identity. The default and maximum new article
limit is one. Zero disables new creation. A completed daily run replays its
release ID. Retryable failures resume the same draft rather than call the
model again. A permanently failed job needs an explicit new operator key;
the programmatic `run` interface accepts `key` while retaining the daily
article identity. `publish` uses a persisted draft. After updating a draft,
use a new operator key rather than replaying a previous successful publish.
`refresh` collects current source revisions, regenerates an existing article,
and preserves its established URL and first publication date.
Each refresh key owns a durable `refresh-<job-key-hash>` draft in core
storage. Retries read that exact draft, so an older article draft cannot
masquerade as a completed refresh and a saved refresh is not generated twice.
These private progress drafts are included in consistent backups.

The model endpoint defaults to the observed in-cluster CPA endpoint in
`docs/architecture.md`. `LLM_MODEL=gemini-4-argon-high` is an initial
configuration value from platform discovery, not a promise of future model
availability. `LLM_API_KEY` must be a blog-scoped credential provisioned at
rollout. Missing/empty credentials explicitly fail. Each generation makes
one bounded OpenAI-compatible `/chat/completions` call returning a parsed
outline and article. No model responses or credentials are logged. There
are no implicit retries; 429, 5xx, timeouts and network failures persist as
retryable jobs for a later scheduled/operator invocation.

`SOURCE_CONFIG_PATH` defaults to `config/sources.json` relative to the
package. The shipped exact allow-list contains official Bun documentation
and the Kubernetes project's own documentation source. Configuration is an
operator trust boundary: review every replacement URL. Collection only
requests these exact URLs and refuses redirects. HTML collection extracts
main/article text; use `text` for raw Markdown documentation. There are at
most eight sources, 500,000 bytes per response and bounded request timeouts.
No links discovered in source text are followed. Only cited configured
source URLs may occur as parsed Markdown links; each is checked again
before approval. Do not use source endpoints containing credentials.

Documents without an established publication timestamp record `null`;
freshness then uses the immutable snapshot's actual first retrieval date.
An unchanged snapshot older than `SOURCE_MAX_AGE_HOURS` blocks publication
even when re-fetched. No source publication/update time is invented.
An already published source revision cannot create another daily article.

Checks parse metadata, require source citation/evidence membership and a
source link in each prose section, enforce freshness and exact stored
provenance, block duplicate bodies/URLs, raw HTML/MDX/images, unsupported
links, known configured secrets and private-key markers. These checks
establish traceability and markup safety; they do not prove the truth or
completeness of the model's Korean explanation. Editorial review remains
necessary for errors that exact quotes and links cannot detect.

The isolated build copies only package/configuration/source/public/db paths
into the writable work project. It does not copy runtime state or prompts
into public output. Publication uses core `begin -> prepare -> promote`.
The durable relative `current` symlink is authoritative after interruption;
`recover` reconciles SQLite from it. Every worker kind shares the fenced
writer lease, renewed every 60 seconds, with cancellation on renewal loss.
The build has a five-minute timeout. No generated content is committed.

Google report ingestion remains unconfigured until actual user OAuth
consent supplies `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
`GOOGLE_REFRESH_TOKEN`. Search Console additionally requires
`SEARCH_CONSOLE_SITE_URL`; AdSense requires `ADSENSE_ENABLED=true` and a real
`ADSENSE_ACCOUNT_ID=accounts/pub-...`. Otherwise explicit disabled or
not-configured statuses are persisted, without fabricated measurements.
Use OAuth scopes `https://www.googleapis.com/auth/webmasters.readonly` and
`https://www.googleapis.com/auth/adsense.readonly` for enabled providers.
The command refreshes OAuth tokens and fetches a seven-day report ending
three UTC days ago, preserving returned date/page or account/date metrics.
AdSense earnings are never attributed to articles. The server does not
inject advertising; approved publisher configuration is owned by the site.

Default Google endpoints are official OAuth, Search Console and AdSense
APIs. `GOOGLE_TOKEN_URL`, `GOOGLE_SEARCH_BASE_URL` and
`GOOGLE_ADSENSE_BASE_URL` allow an operator-controlled compatible gateway.
Changing these also changes the destination of OAuth credentials or access
tokens; never accept these settings from article/model/source content.
Tests override them with a loopback HTTP fixture, not a live Google account.
Large/incomplete or malformed responses fail rather than inventing values.

Backup prints a completed immutable backup directory. To restore, stop all
writers, create an empty local data root and preserve relative symlinks:

```sh
cp -a /data/backups/<completed-uuid>/. /empty-restored-data/
BLOG_DATA_DIR=/empty-restored-data bun run recover
```

Preserve UID/GID 1000 and never overlay live SQLite WAL files. `.pending`
directories are incomplete. Do not delete original backups or historical
releases during restore. Work directories are intentionally absent from
backup and interrupted work is rebuilt. Retention/capacity policy remains
an operator task.
