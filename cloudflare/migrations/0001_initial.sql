-- Cloudflare D1 schema v1 for blog.jclee.me ("오늘의 온도")
-- Replaces both WordPress MariaDB and /data SQLite stores.

PRAGMA foreign_keys = ON;

-- Published posts, managed pages, and retired slugs (draft/trash -> 410 Gone).
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  post_type TEXT NOT NULL CHECK (post_type IN ('post', 'page')),
  status TEXT NOT NULL CHECK (status IN ('publish', 'draft', 'trash', 'private')),
  title TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  content_html TEXT NOT NULL,
  category_slug TEXT,
  featured_media_id INTEGER,
  comment_status TEXT NOT NULL DEFAULT 'closed',
  is_managed INTEGER NOT NULL DEFAULT 0,
  is_password_protected INTEGER NOT NULL DEFAULT 0,
  published_at TEXT NOT NULL,
  modified_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_listing ON posts (post_type, status, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts (post_type, status, category_slug, published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_modified ON posts (post_type, status, modified_at DESC);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags (tag_id, post_id);

-- Uploaded media catalog (files live in R2 bucket `blog-media` at `r2_key`).
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  r2_key TEXT NOT NULL,
  source_url TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/webp',
  width INTEGER,
  height INTEGER,
  alt_text TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  sizes_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_url ON media (source_url);

-- Private inquiries from /contact/ (migrated from unapproved WordPress comments).
CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  content TEXT NOT NULL,
  client_ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'spam')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inquiries_created ON inquiries (created_at DESC);

-- Public data blocks from data.go.kr ([blog_data name="..."]).
CREATE TABLE IF NOT EXISTS opendata_blocks (
  name TEXT PRIMARY KEY,
  html TEXT NOT NULL,
  complexes_json TEXT,
  checked_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);

-- Generic JSON state / options (e.g. blog_visibility_cohort_v1, blog_gsc_sitemap_state,
-- blog_visibility_first_28_days, alerts-daily, etc.).
CREATE TABLE IF NOT EXISTS kv_options (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Automation provenance kernel (replaces /data/state.sqlite).
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  published_at TEXT,
  r2_key TEXT NOT NULL,
  UNIQUE (url, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_sources_url ON sources (url);

CREATE TABLE IF NOT EXISTS drafts (
  article_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  revision TEXT NOT NULL,
  body_hash TEXT NOT NULL UNIQUE,
  wp_post_id INTEGER,
  published_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  r2_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_articles_published ON articles (published_at DESC);

CREATE TABLE IF NOT EXISTS jobs (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'retryable', 'failed')),
  attempt INTEGER NOT NULL,
  lease TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_kind_status ON jobs (kind, status);

-- Feed collector DB (replaces /data/feeds.sqlite).
CREATE TABLE IF NOT EXISTS feed_items (
  id TEXT PRIMARY KEY,
  feed_key TEXT NOT NULL,
  outlet TEXT NOT NULL,
  category TEXT NOT NULL,
  official INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  published_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feed_items_published ON feed_items (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_items_feed_key ON feed_items (feed_key, published_at DESC);

CREATE TABLE IF NOT EXISTS feed_health (
  feed_key TEXT PRIMARY KEY,
  outlet TEXT NOT NULL,
  category TEXT NOT NULL,
  last_success_at INTEGER,
  newest_at INTEGER,
  code TEXT,
  streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- OpenData alert state and pending Slack deliveries (replaces /data/opendata-alerts.sqlite).
CREATE TABLE IF NOT EXISTS opendata_block_state (
  block TEXT PRIMARY KEY,
  observed_at INTEGER NOT NULL,
  last_success INTEGER,
  failure_code TEXT
);

CREATE TABLE IF NOT EXISTS opendata_pending_alert (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block TEXT NOT NULL,
  message TEXT NOT NULL,
  claim TEXT,
  claimed_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_opendata_pending_block ON opendata_pending_alert (block, id);

-- Daily automation run log (replaces /data/runs.jsonl).
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  code TEXT,
  post_id INTEGER,
  ms INTEGER NOT NULL DEFAULT 0,
  events_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_runs_at ON runs (at DESC);
