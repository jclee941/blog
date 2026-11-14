CREATE TABLE IF NOT EXISTS writer (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  token TEXT NOT NULL, owner TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, url TEXT NOT NULL, content_hash TEXT NOT NULL,
  fetched_at TEXT NOT NULL, UNIQUE(url, content_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS drafts (
  article_id TEXT PRIMARY KEY, revision TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, revision TEXT NOT NULL,
  body_hash TEXT NOT NULL UNIQUE, published_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  key TEXT PRIMARY KEY, kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','retryable','failed')),
  attempt INTEGER NOT NULL, lease TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT, result TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('building','prepared','active','retired','aborted')),
  created_at INTEGER NOT NULL, manifest TEXT, articles_hash TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_release ON releases(status) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS integrations (
  provider TEXT PRIMARY KEY, document TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, document TEXT NOT NULL
) STRICT;
PRAGMA user_version = 1;
