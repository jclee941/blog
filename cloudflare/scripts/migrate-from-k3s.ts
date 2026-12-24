#!/usr/bin/env bun
/**
 * Cold migration CLI from k3s WordPress + /data volume to Cloudflare D1 + R2.
 *
 * Usage:
 *   BLOG_CF_URL=https://... BLOG_CF_ADMIN_TOKEN=... \
 *     bun run cloudflare/scripts/migrate-from-k3s.ts \
 *     [--phase=media|db|all] [--concurrency=12] [--ssh-host=youtube] [--namespace=blog]
 *
 * Security: never prints ADMIN_TOKEN, database passwords, or API keys.
 */

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

type Phase = "media" | "db" | "all";

interface CliOptions {
  readonly phase: Phase;
  readonly concurrency: number;
  readonly sshHost: string;
  readonly namespace: string;
  readonly baseUrl: string;
  readonly adminToken: string;
}

type MigrateTable =
  | "posts"
  | "tags"
  | "post_tags"
  | "media"
  | "inquiries"
  | "opendata_blocks"
  | "kv_options"
  | "sources"
  | "drafts"
  | "articles"
  | "jobs"
  | "feed_items"
  | "feed_health"
  | "opendata_block_state"
  | "opendata_pending_alert"
  | "runs";

interface UploadCounters {
  uploaded: number;
  skipped: number;
  failed: number;
  bytes: number;
}

interface MediaUploadResponse {
  readonly status?: string;
  readonly uploaded?: boolean;
  readonly skipped?: boolean;
  readonly size?: number;
}

interface HealthResponse {
  readonly ok?: boolean;
  readonly staging?: boolean;
  readonly counts?: Readonly<Record<string, number>>;
}

const REPO_ROOT = resolve(import.meta.dir, "../..");
const WP_DIR = join(REPO_ROOT, "deploy/k3s/wordpress");
const PROMPTS_DIR = join(REPO_ROOT, "prompts");
const BATCH_SIZE = 50;

const MIME_MAP: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

function mimeTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? "application/octet-stream";
}

function encodeR2Key(key: string): string {
  return key
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseArgs(argv: readonly string[]): CliOptions {
  let phase: Phase = "all";
  let concurrency = 12;
  let sshHost = "youtube";
  let namespace = "blog";

  for (const arg of argv) {
    if (arg.startsWith("--phase=")) {
      const val = arg.slice("--phase=".length);
      if (val !== "media" && val !== "db" && val !== "all") {
        throw new Error(`Invalid --phase value: ${val} (expected media|db|all)`);
      }
      phase = val;
    } else if (arg.startsWith("--concurrency=")) {
      const raw = Number(arg.slice("--concurrency=".length));
      if (!Number.isInteger(raw) || raw < 1 || raw > 64) {
        throw new Error(`Invalid --concurrency value: ${arg}`);
      }
      concurrency = raw;
    } else if (arg.startsWith("--ssh-host=")) {
      const val = arg.slice("--ssh-host=".length).trim();
      if (!val || !/^[A-Za-z0-9._@:-]+$/.test(val)) {
        throw new Error(`Invalid --ssh-host value: ${val}`);
      }
      sshHost = val;
    } else if (arg.startsWith("--namespace=")) {
      const val = arg.slice("--namespace=".length).trim();
      if (!val || !/^[a-z0-9-]+$/.test(val)) {
        throw new Error(`Invalid --namespace value: ${val}`);
      }
      namespace = val;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: BLOG_CF_URL=... BLOG_CF_ADMIN_TOKEN=... bun run cloudflare/scripts/migrate-from-k3s.ts " +
          "[--phase=media|db|all] [--concurrency=12] [--ssh-host=youtube] [--namespace=blog]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  const baseUrlRaw = process.env["BLOG_CF_URL"]?.trim() ?? "";
  const adminToken = process.env["BLOG_CF_ADMIN_TOKEN"]?.trim() ?? "";
  if (!baseUrlRaw) throw new Error("Missing required env var: BLOG_CF_URL");
  if (!adminToken) throw new Error("Missing required env var: BLOG_CF_ADMIN_TOKEN");

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrlRaw);
  } catch {
    throw new Error(`Invalid BLOG_CF_URL: ${baseUrlRaw}`);
  }
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;

  return { phase, concurrency, sshHost, namespace, baseUrl, adminToken };
}

function readIndexNowKey(): string | null {
  const hardeningPath = join(WP_DIR, "blog-hardening.php");
  if (!existsSync(hardeningPath)) return null;
  const src = readFileSync(hardeningPath, "utf8");
  const match = /const\s+BLOG_INDEXNOW_KEY\s*=\s*'([^']+)'\s*;/.exec(src);
  return match?.[1] ?? null;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  retries = 3,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.status === 429 || response.status >= 500) {
        if (attempt < retries) {
          await response.body?.cancel();
          const retryAfter = Number(response.headers.get("retry-after") ?? "0");
          const waitMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 15_000)
              : 500 * 2 ** attempt;
          await sleep(waitMs);
          continue;
        }
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= items.length) return;
          const item = items[idx];
          if (item !== undefined) {
            await worker(item, idx);
          }
        }
      })(),
    );
  }
  await Promise.all(workers);
}

function collectFilesRecursive(rootDir: string): string[] {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  results.sort();
  return results;
}

async function execCapture(
  cmd: readonly string[],
  stdinData?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([...cmd], {
    stdin: stdinData !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdinData !== undefined && proc.stdin) {
    proc.stdin.write(stdinData);
    proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function streamTarExtract(remoteCmd: readonly string[], destDir: string): Promise<void> {
  const remoteProc = Bun.spawn([...remoteCmd], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const tarProc = Bun.spawn(["tar", "-C", destDir, "-xf", "-"], {
    stdin: remoteProc.stdout,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [remoteErr, tarErr, remoteCode, tarCode] = await Promise.all([
    new Response(remoteProc.stderr).text(),
    new Response(tarProc.stderr).text(),
    remoteProc.exited,
    tarProc.exited,
  ]);
  if (remoteCode !== 0) {
    throw new Error(`Remote tar failed (exit ${remoteCode}): ${remoteErr.trim()}`);
  }
  if (tarCode !== 0) {
    throw new Error(`Local tar extract failed (exit ${tarCode}): ${tarErr.trim()}`);
  }
}

async function uploadMediaFile(
  opts: CliOptions,
  localPath: string,
  r2Key: string,
  contentType: string,
  counters: UploadCounters,
): Promise<void> {
  const stat = statSync(localPath);
  const url = `${opts.baseUrl}/admin/migrate/media/${encodeR2Key(r2Key)}`;
  const body = readFileSync(localPath);

  try {
    const res = await fetchWithRetry(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${opts.adminToken}`,
        "Content-Type": contentType,
        "x-if-size-matches": String(stat.size),
      },
      body,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      counters.failed += 1;
      console.error(`media upload failed (${res.status}) ${r2Key}: ${text}`);
      return;
    }
    let payload: MediaUploadResponse = {};
    try {
      payload = (await res.json()) as MediaUploadResponse;
    } catch {
      // Treat 200 OK without JSON as uploaded.
    }
    if (payload.status === "skipped" || payload.skipped === true) {
      counters.skipped += 1;
    } else {
      counters.uploaded += 1;
      counters.bytes += stat.size;
    }
  } catch (error) {
    counters.failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`media upload error ${r2Key}: ${message}`);
  }
}

async function runMediaPhase(opts: CliOptions): Promise<Record<string, number>> {
  const tempDir = createTempDir("blog-cf-media-");
  const counters: UploadCounters = { uploaded: 0, skipped: 0, failed: 0, bytes: 0 };
  let totalFiles = 0;

  try {
    console.error("[media] Streaming wp-content/uploads from k3s pod blog-wordpress-0...");
    const remoteCmd = [
      "ssh",
      opts.sshHost,
      `kubectl -n ${shellQuote(opts.namespace)} exec blog-wordpress-0 -c wordpress -- tar -C /var/www/html/wp-content/uploads -cf - .`,
    ];
    await streamTarExtract(remoteCmd, tempDir);

    const uploadFiles = collectFilesRecursive(tempDir);
    totalFiles = uploadFiles.length;
    console.error(`[media] Extracted ${totalFiles} files. Uploading (concurrency=${opts.concurrency})...`);

    let done = 0;
    await runPool(uploadFiles, opts.concurrency, async (fullPath) => {
      const rel = relative(tempDir, fullPath).split(sep).join("/");
      const r2Key = `wp-content/uploads/${rel}`;
      await uploadMediaFile(opts, fullPath, r2Key, mimeTypeForPath(rel), counters);
      done += 1;
      if (done % 200 === 0 || done === totalFiles) {
        console.error(
          `[media] progress ${done}/${totalFiles} uploaded=${counters.uploaded} skipped=${counters.skipped} failed=${counters.failed} bytes=${counters.bytes}`,
        );
      }
    });

    // Static assets from repository.
    const staticAssets: Array<{ localPath: string; r2Key: string; contentType: string }> = [];
    const cssPath = join(WP_DIR, "blog-magazine.css");
    if (existsSync(cssPath)) {
      staticAssets.push({
        localPath: cssPath,
        r2Key: "assets/blog-magazine.css",
        contentType: "text/css; charset=utf-8",
      });
    }
    if (existsSync(WP_DIR)) {
      for (const name of readdirSync(WP_DIR).sort()) {
        if (name.startsWith("page-") && name.endsWith(".html")) {
          staticAssets.push({
            localPath: join(WP_DIR, name),
            r2Key: `assets/pages/${name}`,
            contentType: "text/html; charset=utf-8",
          });
        }
      }
    }
    if (existsSync(PROMPTS_DIR)) {
      for (const name of readdirSync(PROMPTS_DIR).sort()) {
        if (name.endsWith(".md")) {
          staticAssets.push({
            localPath: join(PROMPTS_DIR, name),
            r2Key: `assets/prompts/${name}`,
            contentType: "text/markdown; charset=utf-8",
          });
        }
      }
    }

    console.error(`[media] Uploading ${staticAssets.length} static assets...`);
    await runPool(staticAssets, opts.concurrency, async (asset) => {
      await uploadMediaFile(opts, asset.localPath, asset.r2Key, asset.contentType, counters);
    });

    if (counters.failed > 0) {
      throw new Error(`Media phase completed with ${counters.failed} failed uploads`);
    }

    return {
      uploads_total: totalFiles,
      static_assets: staticAssets.length,
      media_uploaded: counters.uploaded,
      media_skipped: counters.skipped,
      media_bytes: counters.bytes,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// Inline PHP script executed inside blog-wordpress-0 (reads MariaDB directly via mysqli).
// Outputs NDJSON lines: {"table":"...","row":{...}}. Never prints passwords.
const PHP_EXPORT_SCRIPT = String.raw`<?php
error_reporting(E_ERROR | E_PARSE);

function env_or_empty(string $key): string {
    $v = getenv($key);
    return is_string($v) ? trim($v) : '';
}

function read_wp_config_constant(string $config, string $name): string {
    $pattern = "/define\s*\(\s*['\"]" . preg_quote($name, '/') . "['\"]\s*,\s*['\"]([^'\"]*)['\"]\s*\)/";
    if (preg_match($pattern, $config, $m)) {
        return $m[1];
    }
    return '';
}

$host = env_or_empty('WORDPRESS_DB_HOST');
$user = env_or_empty('WORDPRESS_DB_USER');
$db   = env_or_empty('WORDPRESS_DB_NAME');
$pass = env_or_empty('WORDPRESS_DB_PASSWORD');
$passFile = env_or_empty('WORDPRESS_DB_PASSWORD_FILE');
if ($pass === '' && $passFile !== '' && is_readable($passFile)) {
    $pass = trim((string)file_get_contents($passFile));
}
if ($pass === '' && is_readable('/run/secrets/blog-db/MARIADB_PASSWORD')) {
    $pass = trim((string)file_get_contents('/run/secrets/blog-db/MARIADB_PASSWORD'));
}
if (($host === '' || $user === '' || $db === '' || $pass === '') && is_readable('/var/www/html/wp-config.php')) {
    $cfg = (string)file_get_contents('/var/www/html/wp-config.php');
    if ($host === '') $host = read_wp_config_constant($cfg, 'DB_HOST');
    if ($user === '') $user = read_wp_config_constant($cfg, 'DB_USER');
    if ($db === '')   $db   = read_wp_config_constant($cfg, 'DB_NAME');
    if ($pass === '') $pass = read_wp_config_constant($cfg, 'DB_PASSWORD');
}

if ($host === '') $host = 'blog-db';
if ($db === '')   $db = 'wordpress';
if ($user === '') $user = 'wordpress';

$port = 3306;
if (str_contains($host, ':')) {
    [$h, $p] = explode(':', $host, 2);
    if (ctype_digit($p)) {
        $host = $h;
        $port = (int)$p;
    }
}

$mysqli = mysqli_init();
if (!$mysqli || !@$mysqli->real_connect($host, $user, $pass, $db, $port)) {
    fwrite(STDERR, "MariaDB connect failed: " . mysqli_connect_error() . "\n");
    exit(1);
}
$mysqli->set_charset('utf8mb4');

$prefix = env_or_empty('WORDPRESS_TABLE_PREFIX');
if ($prefix === '') $prefix = 'wp_';

function emit_row(string $table, array $row): void {
    echo json_encode(['table' => $table, 'row' => $row], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
}

function to_iso_utc(string $gmt, string $fallbackLocal = ''): string {
    $candidate = ($gmt !== '' && $gmt !== '0000-00-00 00:00:00') ? $gmt : $fallbackLocal;
    if ($candidate === '' || $candidate === '0000-00-00 00:00:00') {
        return gmdate('Y-m-d\TH:i:s\Z');
    }
    $ts = strtotime($candidate . ' UTC');
    if ($ts === false) {
        return gmdate('Y-m-d\TH:i:s\Z');
    }
    return gmdate('Y-m-d\TH:i:s\Z', $ts);
}

function decode_slug(string $slug, string $fallback): string {
    $decoded = rawurldecode($slug);
    return $decoded !== '' ? $decoded : $fallback;
}

function query_all(mysqli $mysqli, string $sql): array {
    $res = $mysqli->query($sql);
    if (!$res) {
        fwrite(STDERR, "Query failed: " . $mysqli->error . "\n");
        exit(1);
    }
    $rows = [];
    while ($row = $res->fetch_assoc()) {
        $rows[] = $row;
    }
    $res->free();
    return $rows;
}

// 1. Primary category per post.
$categoryByPost = [];
$catRows = query_all($mysqli, "
    SELECT tr.object_id AS post_id, t.slug AS slug
    FROM {$prefix}term_relationships tr
    JOIN {$prefix}term_taxonomy tt ON tt.term_taxonomy_id = tr.term_taxonomy_id
    JOIN {$prefix}terms t ON t.term_id = tt.term_id
    WHERE tt.taxonomy = 'category'
    ORDER BY tr.object_id ASC, tr.term_order ASC, t.term_id ASC
");
foreach ($catRows as $r) {
    $pid = (int)$r['post_id'];
    if (!isset($categoryByPost[$pid])) {
        $categoryByPost[$pid] = decode_slug((string)$r['slug'], '');
    }
}

// 2. Postmeta lookup for relevant keys.
$metaRows = query_all($mysqli, "
    SELECT post_id, meta_key, meta_value
    FROM {$prefix}postmeta
    WHERE meta_key IN ('_thumbnail_id', '_blog_managed', '_wp_attached_file', '_wp_attachment_metadata', '_wp_attachment_image_alt')
");
$meta = [];
foreach ($metaRows as $r) {
    $pid = (int)$r['post_id'];
    $meta[$pid][(string)$r['meta_key']] = (string)$r['meta_value'];
}

// 3. Posts (published posts + published pages + retired draft/trash posts with non-empty post_name).
$postRows = query_all($mysqli, "
    SELECT ID, post_name, post_type, post_status, post_title, post_excerpt, post_content,
           comment_status, post_password, post_date, post_date_gmt, post_modified, post_modified_gmt
    FROM {$prefix}posts
    WHERE (post_type = 'post' AND post_status = 'publish')
       OR (post_type = 'page' AND post_status = 'publish')
       OR (post_type = 'post' AND post_status IN ('draft', 'trash') AND post_name <> '')
    ORDER BY CASE post_status WHEN 'publish' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, ID ASC
");
$exportedPostIds = [];
$usedSlugs = [];
$contactPageId = null;

foreach ($postRows as $r) {
    $id = (int)$r['ID'];
    $type = (string)$r['post_type'];
    $status = (string)$r['post_status'];
    $slug = decode_slug((string)$r['post_name'], "post-{$id}");
    if ($type === 'page' && $slug === 'contact' && $status === 'publish') {
        $contactPageId = $id;
    }
    if (isset($usedSlugs[$slug])) {
        if ($status !== 'publish') {
            $slug = "{$slug}-retired-{$id}";
        } else {
            $slug = "{$slug}-{$id}";
        }
    }
    $usedSlugs[$slug] = true;
    $exportedPostIds[$id] = true;

    $pm = $meta[$id] ?? [];
    $thumb = isset($pm['_thumbnail_id']) && ctype_digit($pm['_thumbnail_id']) && (int)$pm['_thumbnail_id'] > 0
        ? (int)$pm['_thumbnail_id']
        : null;
    $publishedAt = to_iso_utc((string)$r['post_date_gmt'], (string)$r['post_date']);
    $modifiedAt = to_iso_utc((string)$r['post_modified_gmt'], (string)$r['post_modified']);

    emit_row('posts', [
        'id' => $id,
        'slug' => $slug,
        'post_type' => $type,
        'status' => $status,
        'title' => (string)$r['post_title'],
        'excerpt' => (string)$r['post_excerpt'],
        'content_html' => (string)$r['post_content'],
        'category_slug' => $type === 'post' ? ($categoryByPost[$id] ?? null) : null,
        'featured_media_id' => $thumb,
        'comment_status' => ((string)$r['comment_status']) !== '' ? (string)$r['comment_status'] : 'closed',
        'is_managed' => (($pm['_blog_managed'] ?? '') === '1') ? 1 : 0,
        'is_password_protected' => ((string)$r['post_password'] !== '') ? 1 : 0,
        'published_at' => $publishedAt,
        'modified_at' => $modifiedAt,
    ]);
}

// 4. Tags.
$tagRows = query_all($mysqli, "
    SELECT DISTINCT t.term_id AS id, t.slug AS slug, t.name AS name
    FROM {$prefix}terms t
    JOIN {$prefix}term_taxonomy tt ON tt.term_id = t.term_id
    WHERE tt.taxonomy = 'post_tag'
    ORDER BY t.term_id ASC
");
$exportedTagIds = [];
foreach ($tagRows as $r) {
    $tid = (int)$r['id'];
    $exportedTagIds[$tid] = true;
    emit_row('tags', [
        'id' => $tid,
        'slug' => decode_slug((string)$r['slug'], "tag-{$tid}"),
        'name' => (string)$r['name'],
    ]);
}

// 5. Post tags.
$ptRows = query_all($mysqli, "
    SELECT tr.object_id AS post_id, tt.term_id AS tag_id
    FROM {$prefix}term_relationships tr
    JOIN {$prefix}term_taxonomy tt ON tt.term_taxonomy_id = tr.term_taxonomy_id
    WHERE tt.taxonomy = 'post_tag'
    ORDER BY tr.object_id ASC, tt.term_id ASC
");
foreach ($ptRows as $r) {
    $pid = (int)$r['post_id'];
    $tid = (int)$r['tag_id'];
    if (isset($exportedPostIds[$pid]) && isset($exportedTagIds[$tid])) {
        emit_row('post_tags', ['post_id' => $pid, 'tag_id' => $tid]);
    }
}

// 6. Media attachments.
$mediaRows = query_all($mysqli, "
    SELECT ID, post_name, post_mime_type, post_excerpt, post_date, post_date_gmt
    FROM {$prefix}posts
    WHERE post_type = 'attachment'
    ORDER BY ID ASC
");
$usedMediaSlugs = [];
foreach ($mediaRows as $r) {
    $id = (int)$r['ID'];
    $pm = $meta[$id] ?? [];
    $attachedFile = ltrim((string)($pm['_wp_attached_file'] ?? ''), '/');
    if ($attachedFile === '') continue;

    $slug = decode_slug((string)$r['post_name'], "attachment-{$id}");
    if (isset($usedMediaSlugs[$slug])) {
        $slug = "{$slug}-{$id}";
    }
    $usedMediaSlugs[$slug] = true;

    $width = null;
    $height = null;
    $sizesJson = null;
    $rawMeta = $pm['_wp_attachment_metadata'] ?? '';
    if ($rawMeta !== '') {
        $un = @unserialize($rawMeta, ['allowed_classes' => false]);
        if (is_array($un)) {
            if (isset($un['width']) && is_numeric($un['width'])) $width = (int)$un['width'];
            if (isset($un['height']) && is_numeric($un['height'])) $height = (int)$un['height'];
            if (isset($un['sizes']) && is_array($un['sizes'])) {
                $dir = dirname($attachedFile);
                $dirPrefix = ($dir === '.' || $dir === '') ? '' : ($dir . '/');
                $sizesOut = [];
                foreach ($un['sizes'] as $info) {
                    if (!is_array($info) || empty($info['file'])) continue;
                    $file = (string)$info['file'];
                    $sizesOut[] = [
                        'file' => $file,
                        'width' => isset($info['width']) ? (int)$info['width'] : 0,
                        'height' => isset($info['height']) ? (int)$info['height'] : 0,
                        'url' => 'https://blog.jclee.me/wp-content/uploads/' . $dirPrefix . $file,
                    ];
                }
                if (count($sizesOut) > 0) {
                    $sizesJson = json_encode($sizesOut, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
                }
            }
        }
    }

    emit_row('media', [
        'id' => $id,
        'slug' => $slug,
        'r2_key' => 'wp-content/uploads/' . $attachedFile,
        'source_url' => 'https://blog.jclee.me/wp-content/uploads/' . $attachedFile,
        'mime_type' => ((string)$r['post_mime_type']) !== '' ? (string)$r['post_mime_type'] : 'image/webp',
        'width' => $width,
        'height' => $height,
        'alt_text' => (string)($pm['_wp_attachment_image_alt'] ?? ''),
        'caption' => (string)$r['post_excerpt'],
        'sizes_json' => $sizesJson,
        'created_at' => to_iso_utc((string)$r['post_date_gmt'], (string)$r['post_date']),
    ]);
}

// 7. Inquiries (unapproved comments on /contact/ page).
if ($contactPageId !== null) {
    $inqRows = query_all($mysqli, "
        SELECT c.comment_ID, c.comment_author, c.comment_author_email, c.comment_content,
               c.comment_author_IP, c.comment_date, c.comment_date_gmt, cm.meta_value AS article_meta
        FROM {$prefix}comments c
        LEFT JOIN {$prefix}commentmeta cm
          ON cm.comment_id = c.comment_ID AND cm.meta_key = '_blog_contact_article'
        WHERE c.comment_post_ID = {$contactPageId}
          AND c.comment_approved = '0'
        ORDER BY c.comment_ID ASC
    ");
    foreach ($inqRows as $r) {
        $articleMeta = (string)($r['article_meta'] ?? '');
        $articleId = ($articleMeta !== '' && ctype_digit($articleMeta) && (int)$articleMeta > 0)
            ? (int)$articleMeta
            : null;
        emit_row('inquiries', [
            'id' => (int)$r['comment_ID'],
            'article_id' => $articleId,
            'author_name' => (string)$r['comment_author'],
            'author_email' => (string)$r['comment_author_email'],
            'content' => (string)$r['comment_content'],
            'client_ip' => (string)$r['comment_author_IP'],
            'status' => 'pending',
            'created_at' => to_iso_utc((string)$r['comment_date_gmt'], (string)$r['comment_date']),
        ]);
    }
}

// 8. OpenData blocks.
$blockNames = [
    'housing-schedule',
    'housing-scores',
    'loan-didimdol',
    'loan-jeonse',
];
$blockOptList = implode(',', array_map(fn($n) => "'" . $mysqli->real_escape_string("blog_data_{$n}") . "'", $blockNames));
$optBlockRows = query_all($mysqli, "
    SELECT option_name, option_value
    FROM {$prefix}options
    WHERE option_name IN ({$blockOptList})
");
foreach ($optBlockRows as $r) {
    $name = substr((string)$r['option_name'], strlen('blog_data_'));
    $raw = (string)$r['option_value'];
    $val = @unserialize($raw, ['allowed_classes' => false]);
    if (!is_array($val)) {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) $val = $decoded;
    }
    if (!is_array($val)) continue;
    $complexesJson = null;
    if (isset($val['complexes'])) {
        $complexesJson = is_string($val['complexes'])
            ? $val['complexes']
            : json_encode($val['complexes'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }
    $nowBlock = time();
    emit_row('opendata_blocks', [
        'name' => $name,
        'html' => (string)($val['html'] ?? ''),
        'complexes_json' => $complexesJson,
        'checked_at' => (int)($val['checked'] ?? $val['checked_at'] ?? $nowBlock),
        'changed_at' => (int)($val['changed'] ?? $val['changed_at'] ?? $nowBlock),
    ]);
}

// 9. KV options.
$kvKeys = [
    'blog_visibility_cohort_v1',
    'blog_gsc_sitemap_state',
    'blog_visibility_first_28_days',
    'blog_discovery_release_v1',
];
$kvList = implode(',', array_map(fn($k) => "'" . $mysqli->real_escape_string($k) . "'", $kvKeys));
$kvRows = query_all($mysqli, "
    SELECT option_name, option_value
    FROM {$prefix}options
    WHERE option_name IN ({$kvList})
");
$now = time();
foreach ($kvRows as $r) {
    $key = (string)$r['option_name'];
    $raw = (string)$r['option_value'];
    $val = @unserialize($raw, ['allowed_classes' => false]);
    if ($val === false && $raw !== 'b:0;') {
        $json = json_decode($raw, true);
        $valueJson = (json_last_error() === JSON_ERROR_NONE)
            ? json_encode($json, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
            : json_encode($raw, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    } else {
        $valueJson = json_encode($val, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }
    emit_row('kv_options', [
        'key' => $key,
        'value_json' => $valueJson === false ? 'null' : $valueJson,
        'updated_at' => $now,
    ]);
}

$mysqli->close();
`;

async function postDbBatch(
  opts: CliOptions,
  table: MigrateTable,
  rows: readonly Record<string, unknown>[],
): Promise<number> {
  let upserted = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE);
    const res = await fetchWithRetry(`${opts.baseUrl}/admin/migrate/db`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ table, rows: chunk }),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 400);
      throw new Error(`POST /admin/migrate/db (${table}, batch ${i / BATCH_SIZE + 1}) failed (${res.status}): ${text}`);
    }
    const payload = (await res.json()) as { upserted?: number };
    upserted += typeof payload.upserted === "number" ? payload.upserted : chunk.length;
  }
  return upserted;
}

async function resolveBlogDataPvPath(opts: CliOptions): Promise<string> {
  const { stdout, stderr, exitCode } = await execCapture([
    "ssh",
    opts.sshHost,
    `kubectl -n ${shellQuote(opts.namespace)} get pv -o jsonpath='{range .items[?(@.spec.claimRef.name=="blog-data")]}{.metadata.name}{"\\t"}{.spec.local.path}{"\\t"}{.spec.hostPath.path}{"\\n"}{end}'`,
  ]);
  if (exitCode !== 0) {
    throw new Error(`Failed to look up blog-data PV (exit ${exitCode}): ${stderr.trim()}`);
  }
  const line = stdout
    .split("\n")
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  if (!line) {
    throw new Error("Could not find PV for PVC blog-data");
  }
  const [pvName, localPath, hostPath] = line.split("\t");
  if (localPath && localPath.length > 0) return localPath;
  if (hostPath && hostPath.length > 0) return hostPath;
  if (pvName && pvName.length > 0) {
    const findRes = await execCapture([
      "ssh",
      opts.sshHost,
      `sudo -n sh -c 'for d in /var/lib/rancher/k3s/storage/${shellQuote(pvName)}*; do if [ -d "$d" ]; then echo "$d"; break; fi; done'`,
    ]);
    const found = findRes.stdout.trim();
    if (findRes.exitCode === 0 && found.length > 0) return found;
  }
  throw new Error(`Unable to determine host path for PV ${pvName ?? "(unknown)"}`);
}

function readJsonTitleAndPublished(filePath: string): { title: string; published_at: string | null } {
  if (!existsSync(filePath)) return { title: "", published_at: null };
  try {
    const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const title = typeof data["title"] === "string" ? data["title"] : "";
    const publishedAt =
      typeof data["publishedAt"] === "string"
        ? data["publishedAt"]
        : typeof data["published_at"] === "string"
          ? data["published_at"]
          : null;
    return { title, published_at: publishedAt };
  } catch {
    return { title: "", published_at: null };
  }
}

function readJsonUpdatedAt(filePath: string): string {
  if (existsSync(filePath)) {
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (typeof data["updatedAt"] === "string") return data["updatedAt"];
      if (typeof data["updated_at"] === "string") return data["updated_at"];
    } catch {
      // Fall back to mtime.
    }
    return statSync(filePath).mtime.toISOString();
  }
  return new Date().toISOString();
}

async function runDbPhase(opts: CliOptions): Promise<Record<string, number>> {
  const buckets = new Map<MigrateTable, Record<string, unknown>[]>();
  const pushRow = (table: MigrateTable, row: Record<string, unknown>) => {
    let arr = buckets.get(table);
    if (!arr) {
      arr = [];
      buckets.set(table, arr);
    }
    arr.push(row);
  };

  // 1. Export MariaDB via PHP inside blog-wordpress-0.
  console.error("[db] Exporting WordPress MariaDB from blog-wordpress-0...");
  const wpExport = await execCapture(
    [
      "ssh",
      opts.sshHost,
      `kubectl -n ${shellQuote(opts.namespace)} exec -i blog-wordpress-0 -c wordpress -- php`,
    ],
    PHP_EXPORT_SCRIPT,
  );
  if (wpExport.exitCode !== 0) {
    throw new Error(`WordPress DB export failed (exit ${wpExport.exitCode}): ${wpExport.stderr.trim()}`);
  }

  for (const line of wpExport.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as { table: MigrateTable; row: Record<string, unknown> };
    pushRow(parsed.table, parsed.row);
  }

  // Add indexnow_key from blog-hardening.php if present.
  const indexNowKey = readIndexNowKey();
  if (indexNowKey) {
    pushRow("kv_options", {
      key: "indexnow_key",
      value_json: JSON.stringify(indexNowKey),
      updated_at: Math.floor(Date.now() / 1000),
    });
  }

  // Build slug -> post id map for linking articles.wp_post_id.
  const postIdBySlug = new Map<string, number>();
  for (const row of buckets.get("posts") ?? []) {
    if (row["post_type"] === "post" && typeof row["slug"] === "string" && typeof row["id"] === "number") {
      postIdBySlug.set(row["slug"], row["id"]);
    }
  }

  // 2. Copy /data artifacts from k3s host.
  const tempDataDir = createTempDir("blog-cf-data-");
  const dataCounters: UploadCounters = { uploaded: 0, skipped: 0, failed: 0, bytes: 0 };

  try {
    const pvPath = await resolveBlogDataPvPath(opts);
    console.error(`[db] Copying /data files from ${opts.sshHost}:${pvPath}...`);
    const remoteCmd = [
      "ssh",
      opts.sshHost,
      `sudo -n tar --ignore-failed-read -C ${shellQuote(pvPath)} -cf - state.sqlite opendata-alerts.sqlite runs.jsonl sources drafts approved alerts-daily.json`,
    ];
    await streamTarExtract(remoteCmd, tempDataDir);

    // Upload immutable JSON snapshots to R2 under data/.
    const jsonSubdirs = ["sources", "drafts", "approved"] as const;
    const snapshotFiles: Array<{ localPath: string; r2Key: string }> = [];
    for (const sub of jsonSubdirs) {
      const subDir = join(tempDataDir, sub);
      if (!existsSync(subDir)) continue;
      for (const fullPath of collectFilesRecursive(subDir)) {
        const rel = relative(tempDataDir, fullPath).split(sep).join("/");
        snapshotFiles.push({ localPath: fullPath, r2Key: `data/${rel}` });
      }
    }
    console.error(`[db] Uploading ${snapshotFiles.length} immutable /data snapshots to R2...`);
    await runPool(snapshotFiles, opts.concurrency, async (item) => {
      await uploadMediaFile(opts, item.localPath, item.r2Key, "application/json; charset=utf-8", dataCounters);
    });
    if (dataCounters.failed > 0) {
      throw new Error(`Failed to upload ${dataCounters.failed} /data snapshot files to R2`);
    }

    // Read state.sqlite.
    const stateDbPath = join(tempDataDir, "state.sqlite");
    if (existsSync(stateDbPath)) {
      const db = new Database(stateDbPath, { readonly: true });
      try {
        const sourcesRows = db
          .query<{ id: string; url: string; content_hash: string; fetched_at: string }, []>(
            "SELECT id, url, content_hash, fetched_at FROM sources",
          )
          .all();
        for (const r of sourcesRows) {
          const meta = readJsonTitleAndPublished(join(tempDataDir, "sources", `${r.id}.json`));
          pushRow("sources", {
            id: r.id,
            url: r.url,
            content_hash: r.content_hash,
            title: meta.title,
            fetched_at: r.fetched_at,
            published_at: meta.published_at,
            r2_key: `data/sources/${r.id}.json`,
          });
        }

        const draftsRows = db
          .query<{ article_id: string; revision: string }, []>("SELECT article_id, revision FROM drafts")
          .all();
        for (const r of draftsRows) {
          pushRow("drafts", {
            article_id: r.article_id,
            revision: r.revision,
            r2_key: `data/drafts/${r.revision}.json`,
            updated_at: readJsonUpdatedAt(join(tempDataDir, "drafts", `${r.revision}.json`)),
          });
        }

        const jobsRows = db
          .query<
            {
              key: string;
              kind: string;
              status: string;
              attempt: number;
              lease: string;
              started_at: number;
              finished_at: number | null;
              error: string | null;
              result: string | null;
            },
            []
          >(
            "SELECT key, kind, status, attempt, lease, started_at, finished_at, error, result FROM jobs",
          )
          .all();
        const wpPostIdByArticleId = new Map<string, number>();
        for (const r of jobsRows) {
          if (r.status === "succeeded" && r.key.startsWith("wordpress-post:") && r.result !== null) {
            const parsedId = Number(r.result.trim());
            if (Number.isInteger(parsedId) && parsedId > 0) {
              wpPostIdByArticleId.set(r.key.slice("wordpress-post:".length), parsedId);
            }
          }
          pushRow("jobs", {
            key: r.key,
            kind: r.kind,
            status: r.status,
            attempt: r.attempt,
            lease: r.lease,
            started_at: r.started_at,
            finished_at: r.finished_at,
            error: r.error,
            result: r.result,
          });
        }

        const articlesRows = db
          .query<
            {
              id: string;
              slug: string;
              revision: string;
              body_hash: string;
              published_at: string;
              updated_at: string;
            },
            []
          >("SELECT id, slug, revision, body_hash, published_at, updated_at FROM articles")
          .all();
        for (const r of articlesRows) {
          pushRow("articles", {
            id: r.id,
            slug: r.slug,
            revision: r.revision,
            body_hash: r.body_hash,
            wp_post_id: wpPostIdByArticleId.get(r.id) ?? postIdBySlug.get(r.slug) ?? null,
            published_at: r.published_at,
            updated_at: r.updated_at,
            r2_key: `data/approved/${r.revision}.json`,
          });
        }
      } finally {
        db.close();
      }
    }

    // Read opendata-alerts.sqlite.
    const alertsDbPath = join(tempDataDir, "opendata-alerts.sqlite");
    if (existsSync(alertsDbPath)) {
      const db = new Database(alertsDbPath, { readonly: true });
      try {
        const blockStateRows = db
          .query<
            {
              block: string;
              observed_at: number;
              last_success: number | null;
              failure_code: string | null;
            },
            []
          >("SELECT block, observed_at, last_success, failure_code FROM block_state")
          .all();
        for (const r of blockStateRows) {
          pushRow("opendata_block_state", {
            block: r.block,
            observed_at: r.observed_at,
            last_success: r.last_success,
            failure_code: r.failure_code,
          });
        }

        const pendingRows = db
          .query<
            {
              id: number;
              block: string;
              message: string;
              claim: string | null;
              claimed_until: number;
            },
            []
          >("SELECT id, block, message, claim, claimed_until FROM pending_alert")
          .all();
        for (const r of pendingRows) {
          pushRow("opendata_pending_alert", {
            id: r.id,
            block: r.block,
            message: r.message,
            claim: r.claim,
            claimed_until: r.claimed_until,
          });
        }
      } finally {
        db.close();
      }
    }

    // Read runs.jsonl with deterministic 1-based IDs so re-running --phase=db is idempotent.
    const runsPath = join(tempDataDir, "runs.jsonl");
    if (existsSync(runsPath)) {
      const lines = readFileSync(runsPath, "utf8").split("\n");
      let runId = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof obj["at"] !== "string" || typeof obj["command"] !== "string" || typeof obj["status"] !== "string") {
          continue;
        }
        runId += 1;
        pushRow("runs", {
          id: runId,
          at: obj["at"],
          command: obj["command"],
          status: obj["status"],
          code: typeof obj["code"] === "string" ? obj["code"] : null,
          post_id: typeof obj["post"] === "number" ? obj["post"] : null,
          ms: typeof obj["ms"] === "number" ? obj["ms"] : 0,
          events_json: JSON.stringify(Array.isArray(obj["events"]) ? obj["events"] : []),
        });
      }
    }

    // Read alerts-daily.json (optional).
    const alertsDailyPath = join(tempDataDir, "alerts-daily.json");
    if (existsSync(alertsDailyPath)) {
      const raw = readFileSync(alertsDailyPath, "utf8").trim();
      if (raw.length > 0) {
        pushRow("kv_options", {
          key: "alerts-daily",
          value_json: raw,
          updated_at: Math.floor(statSync(alertsDailyPath).mtimeMs / 1000),
        });
      }
    }
  } finally {
    rmSync(tempDataDir, { recursive: true, force: true });
  }

  // 3. Upload tables in FK-safe order (posts & tags before post_tags).
  const uploadOrder: readonly MigrateTable[] = [
    "posts",
    "tags",
    "post_tags",
    "media",
    "inquiries",
    "opendata_blocks",
    "kv_options",
    "sources",
    "drafts",
    "articles",
    "jobs",
    "opendata_block_state",
    "opendata_pending_alert",
    "runs",
  ];

  const sourceCounts: Record<string, number> = {};
  for (const table of uploadOrder) {
    const rows = buckets.get(table) ?? [];
    if (table === "posts") {
      sourceCounts["posts"] = rows.filter((r) => r["post_type"] === "post" && r["status"] === "publish").length;
      sourceCounts["pages"] = rows.filter((r) => r["post_type"] === "page" && r["status"] === "publish").length;
      sourceCounts["retired"] = rows.filter(
        (r) => r["post_type"] === "post" && (r["status"] === "draft" || r["status"] === "trash"),
      ).length;
    } else {
      sourceCounts[table] = rows.length;
    }
    if (rows.length === 0) continue;
    const upserted = await postDbBatch(opts, table, rows);
    console.error(`[db] ${table}: source=${rows.length} upserted=${upserted}`);
  }

  sourceCounts["data_snapshots_uploaded"] = dataCounters.uploaded;
  sourceCounts["data_snapshots_skipped"] = dataCounters.skipped;
  return sourceCounts;
}

async function fetchHealth(opts: CliOptions): Promise<HealthResponse> {
  const res = await fetchWithRetry(`${opts.baseUrl}/admin/health`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${opts.adminToken}`,
    },
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`GET /admin/health failed (${res.status}): ${text}`);
  }
  return (await res.json()) as HealthResponse;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const summary: Record<string, unknown> = {
    phase: opts.phase,
    target: opts.baseUrl,
  };

  if (opts.phase === "media" || opts.phase === "all") {
    summary["media"] = await runMediaPhase(opts);
  }
  if (opts.phase === "db" || opts.phase === "all") {
    summary["sourceCounts"] = await runDbPhase(opts);
  }

  const health = await fetchHealth(opts);
  summary["targetHealth"] = health;

  if (opts.phase === "db" || opts.phase === "all") {
    const sourceCounts = (summary["sourceCounts"] ?? {}) as Record<string, number>;
    const targetCounts = health.counts ?? {};
    const comparison: Record<string, { source: number; target: number | null }> = {};
    for (const [key, srcCount] of Object.entries(sourceCounts)) {
      if (key.startsWith("data_snapshots_")) continue;
      comparison[key] = {
        source: srcCount,
        target: typeof targetCounts[key] === "number" ? targetCounts[key] : null,
      };
    }
    summary["comparison"] = comparison;
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`migrate-from-k3s failed: ${message}`);
  process.exit(1);
});
