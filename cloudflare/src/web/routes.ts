import {
  ASSET_KEYS,
  type Env,
  type MediaRow,
  type OpenDataBlockRow,
  type PostRow,
  type TagRow,
} from "../types";
import {
  BLOG_CACHEABLE_PAGES,
  BLOG_HUB_MIN_POSTS,
  getCategoryMeta,
  isCategorySlug,
  isUnindexedCategory,
  unindexedCategories,
  unlistedCategories,
} from "./categories";
import {
  buildComplexDescription,
  buildComplexTitle,
  complexPagePath,
  isValidComplexKey,
  loadComplexByKey,
  loadComplexCatalog,
  renderComplexMainHtml,
} from "./complex-page";
import {
  compactWhitespace,
  encodeSlugPath,
  escapeHtml,
  escapeXml,
  formatKstDate,
  isValidPageNum,
  normalizeSiteUrl,
  parseTimestampMs,
  plainText,
  stripShortcodes,
  stripTags,
  toKstParts,
  toW3c,
  trimWords,
} from "./escape";
import { blogFinanceIntent, blogIsIpoText } from "./intent";
import {
  BM_ICON_PNG,
  BM_ICON_SVG,
  blogPreviewTitle,
  buildBreadcrumbs,
  renderLayout,
  type NavCategoryItem,
} from "./layout";
import {
  BM_POST_FOOTER_EXTRA,
  bmArticleTool,
  isHousingPost,
  postPermalink,
  renderFeedItemContent,
  renderFullArticle,
  renderHubTimeline,
  renderLoopArticle,
  renderRelatedCards,
  type FollowupPost,
} from "./render-article";
import {
  BLOG_CALCULATORS,
  blogCurrentScheduleLead,
  blogDataComplexResults,
  blogDataSearchKey,
  blogDataSearchRegion,
  blogDataSearchTool,
  blogPageDataBlocks,
  bmToolIntents,
  bmToolRelatedPosts,
  expandBlogDataShortcodes,
  renderCalculator,
  renderHomeScheduleSection,
} from "./tools";

export const PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400";

const SITEMAP_CACHE_CONTROL = "public, max-age=300, stale-if-error=86400";
const FEED_CACHE_CONTROL = "public, max-age=300";
const HSTS_HEADER = "max-age=31536000";
const ICON_CACHE_CONTROL = "public, max-age=604800";
const CSS_CACHE_CONTROL = "public, max-age=86400";
const MEDIA_CACHE_CONTROL = "public, max-age=31536000, immutable";
const SPECIAL_TXT_CACHE_CONTROL = "public, max-age=86400";
const GONE_CACHE_CONTROL = "public, max-age=3600";
const ROBOTS_CACHE_CONTROL = "public, max-age=3600";
const CSS_MEMORY_TTL_MS = 60_000;
const INDEXNOW_CACHE_TTL_MS = 300_000;
const SLACK_NOTIFY_TIMEOUT_MS = 5_000;
const HOME_PAGE1_SIZE = 16;
const LIST_PAGE_SIZE = 15;
const INQUIRY_MAX_CHARS = 65_525;
const POST_SUMMARY_COLUMNS =
  "id, slug, post_type, status, title, excerpt, '' AS content_html, category_slug, featured_media_id, comment_status, is_managed, is_password_protected, published_at, modified_at";

type ReadDb = Pick<D1Database, "prepare">;

interface CachedIndexNowKey {
  readonly key: string;
  readonly fetchedAt: number;
}

const indexNowKeyCache = new WeakMap<D1Database, CachedIndexNowKey>();

function hasD1WithSession(
  db: D1Database,
): db is D1Database & { withSession(constraint?: string): ReadDb } {
  return "withSession" in db && typeof db.withSession === "function";
}

function getReadDb(env: Env): ReadDb {
  return hasD1WithSession(env.DB) ? env.DB.withSession("first-unconstrained") : env.DB;
}

function isIndexNowKeyCandidatePath(path: string): boolean {
  return (
    /^\/[A-Za-z0-9_-]{8,128}\.txt$/.test(path) && path !== "/ads.txt" && path !== "/robots.txt"
  );
}

function isEdgeCacheableResponse(response: Response): boolean {
  if (response.status !== 200 || response.headers.has("Set-Cookie")) {
    return false;
  }
  const cc = (response.headers.get("Cache-Control") ?? "").toLowerCase();
  return cc.includes("public") && !cc.includes("no-store") && !cc.includes("private");
}

function canonicalRedirect(target: string): Response {
  return new Response(null, {
    status: 301,
    headers: withBaseHeaders(new Headers({ Location: target })),
  });
}

interface CachedCss {
  readonly css: string;
  readonly etag: string;
  readonly ver: string;
  readonly fetchedAt: number;
}

let cssCache: CachedCss | null = null;
let cachedIconBytes: Uint8Array<ArrayBuffer> | null = null;

function getIconPngBytes(): Uint8Array<ArrayBuffer> {
  if (cachedIconBytes) {
    return cachedIconBytes;
  }
  const binary = atob(BM_ICON_PNG);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  cachedIconBytes = bytes;
  return bytes;
}

function isCacheStorageDefault(value: unknown): value is Cache {
  return (
    typeof value === "object" &&
    value !== null &&
    "delete" in value &&
    "match" in value &&
    "put" in value &&
    typeof value.delete === "function" &&
    typeof value.match === "function" &&
    typeof value.put === "function"
  );
}

function getDefaultCache(): Cache | null {
  if (typeof caches === "undefined" || !("default" in caches)) {
    return null;
  }
  const candidate: unknown = caches.default;
  return isCacheStorageDefault(candidate) ? candidate : null;
}

export async function purgeCachedUrls(urls: readonly string[]): Promise<void> {
  const cache = getDefaultCache();
  if (!cache || urls.length === 0) {
    return;
  }
  const unique = Array.from(new Set(urls.filter((u) => u.startsWith("http"))));
  await Promise.allSettled(unique.map((u) => cache.delete(new Request(u, { method: "GET" }))));
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function computeHash8(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 4; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

async function getMagazineCss(env: Env): Promise<CachedCss | null> {
  const now = Date.now();
  if (cssCache && now - cssCache.fetchedAt < CSS_MEMORY_TTL_MS) {
    return cssCache;
  }
  const obj = await env.MEDIA.get(ASSET_KEYS.magazineCss);
  if (!obj) {
    return cssCache;
  }
  const css = await obj.text();
  const ver = await computeHash8(css);
  const etag = `"${ver}"`;
  cssCache = { css, etag, ver, fetchedAt: now };
  return cssCache;
}

async function getIndexNowKey(env: Env, db: ReadDb = getReadDb(env)): Promise<string> {
  const fromEnv = env.INDEXNOW_KEY?.trim() ?? "";
  if (fromEnv !== "") {
    return fromEnv;
  }
  const now = Date.now();
  const cached = indexNowKeyCache.get(env.DB);
  if (cached && now - cached.fetchedAt < INDEXNOW_CACHE_TTL_MS) {
    return cached.key;
  }
  try {
    const row = await db
      .prepare("SELECT value_json FROM kv_options WHERE key = ?1 LIMIT 1")
      .bind("indexnow_key")
      .first<{ value_json: string }>();
    let resolved = "";
    if (row) {
      const parsed: unknown = JSON.parse(row.value_json);
      if (typeof parsed === "string") {
        resolved = parsed.trim();
      } else if (
        typeof parsed === "object" &&
        parsed !== null &&
        "key" in parsed &&
        typeof parsed.key === "string"
      ) {
        resolved = parsed.key.trim();
      }
    }
    indexNowKeyCache.set(env.DB, { key: resolved, fetchedAt: now });
    return resolved;
  } catch {
    return cached?.key ?? "";
  }
}

function getAdsTxtBody(env: Env): string {
  const raw = env.ADSENSE_CLIENT.trim();
  const pub = raw !== "" ? (raw.startsWith("ca-") ? raw.slice(3) : raw) : "pub-9262018159348215";
  return `google.com, ${pub}, DIRECT, f08c47fec0942fa0\n`;
}

function withBaseHeaders(headers: Headers): Headers {
  headers.set("Strict-Transport-Security", HSTS_HEADER);
  return headers;
}

function plainResponse(
  body: string,
  status: number,
  cacheControl: string,
  method: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = withBaseHeaders(
    new Headers({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cacheControl,
      ...extraHeaders,
    }),
  );
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

function goneResponse(method: string): Response {
  return plainResponse("Gone\n", 410, GONE_CACHE_CONTROL, method, {
    "X-Robots-Tag": "noindex",
  });
}

function htmlResponse(
  html: string,
  status: number,
  method: string,
  options: { readonly cacheControl?: string; readonly robotsHeader?: string } = {},
): Response {
  const headers = withBaseHeaders(
    new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": options.cacheControl ?? "no-store, private",
    }),
  );
  if (options.robotsHeader) {
    headers.set("X-Robots-Tag", options.robotsHeader);
  }
  return new Response(method === "HEAD" ? null : html, { status, headers });
}

function isSecurityBlockedPath(path: string): boolean {
  const segments = path.split("/").filter(Boolean);
  for (const seg of segments) {
    const decoded = safeDecodeSegment(seg);
    if (decoded.startsWith(".") && decoded !== ".well-known") {
      return true;
    }
  }
  const lower = path.toLowerCase();
  if (/^\/wp-config[^/]*\.php$/i.test(lower)) return true;
  if (
    lower === "/wp-settings.php" ||
    lower === "/wp-load.php" ||
    lower === "/wp-blog-header.php" ||
    lower === "/xmlrpc.php"
  ) {
    return true;
  }
  return false;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalizedTarget = etag.replace(/^W\//, "");
  return ifNoneMatch
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "*" || part.replace(/^W\//, "") === normalizedTarget);
}

// --- D1 data loaders -----------------------------------------------------------------------------

interface ShellData {
  readonly navCategories: NavCategoryItem[];
  readonly availablePages: Set<string>;
  readonly pagesMap: Map<string, PostRow>;
  readonly hubCounts: Map<number, number>;
  readonly cssVersion: string;
}

function unindexedSqlPlaceholders(startIndex = 1): { sql: string; binds: string[] } {
  const list = unindexedCategories();
  if (list.length === 0) {
    return { sql: "", binds: [] };
  }
  const placeholders = list.map((_, i) => `?${startIndex + i}`).join(", ");
  return { sql: placeholders, binds: list };
}

async function loadNavCategories(db: ReadDb): Promise<NavCategoryItem[]> {
  const excluded = new Set<string>(unlistedCategories());
  const rows = await db
    .prepare(
      "SELECT category_slug, COUNT(*) AS cnt FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug IS NOT NULL GROUP BY category_slug ORDER BY cnt DESC",
    )
    .all<{ category_slug: string; cnt: number }>();

  const result: NavCategoryItem[] = [];
  for (const row of rows.results) {
    if (excluded.has(row.category_slug) || row.cnt <= 0) continue;
    const meta = getCategoryMeta(row.category_slug);
    if (!meta || !meta.indexed || !meta.listed) continue;
    result.push({ slug: row.category_slug, name: meta.name, count: row.cnt });
  }
  return result;
}

async function loadPublishedPages(db: ReadDb): Promise<Map<string, PostRow>> {
  const rows = await db
    .prepare(
      "SELECT * FROM posts WHERE post_type = 'page' AND status = 'publish' AND is_password_protected = 0",
    )
    .all<PostRow>();
  const map = new Map<string, PostRow>();
  for (const row of rows.results) {
    map.set(row.slug, row);
  }
  return map;
}

async function loadHubCounts(db: ReadDb): Promise<Map<number, number>> {
  const excl = unindexedSqlPlaceholders(1);
  const skip = excl.sql
    ? ` AND (p.category_slug IS NULL OR p.category_slug NOT IN (${excl.sql}))`
    : "";
  const sql =
    `SELECT pt.tag_id AS id, COUNT(*) AS cnt FROM post_tags pt` +
    ` JOIN posts p ON p.id = pt.post_id` +
    ` WHERE p.post_type = 'post' AND p.status = 'publish' AND p.is_password_protected = 0${skip}` +
    ` GROUP BY pt.tag_id HAVING cnt >= ${BLOG_HUB_MIN_POSTS}`;
  const rows = await db
    .prepare(sql)
    .bind(...excl.binds)
    .all<{ id: number; cnt: number }>();
  const map = new Map<number, number>();
  for (const r of rows.results) {
    map.set(r.id, r.cnt);
  }
  return map;
}

async function loadShellData(env: Env, db: ReadDb = getReadDb(env)): Promise<ShellData> {
  const [navCategories, pagesMap, hubCounts, css] = await Promise.all([
    loadNavCategories(db),
    loadPublishedPages(db),
    loadHubCounts(db),
    getMagazineCss(env),
  ]);
  return {
    navCategories,
    availablePages: new Set(pagesMap.keys()),
    pagesMap,
    hubCounts,
    cssVersion: css?.ver ?? "1",
  };
}

async function loadDataBlock(db: ReadDb, name: string): Promise<OpenDataBlockRow | null> {
  return db
    .prepare("SELECT * FROM opendata_blocks WHERE name = ?1 LIMIT 1")
    .bind(name)
    .first<OpenDataBlockRow>();
}

async function loadAllDataBlocks(db: ReadDb): Promise<Map<string, OpenDataBlockRow>> {
  const rows = await db.prepare("SELECT * FROM opendata_blocks").all<OpenDataBlockRow>();
  const map = new Map<string, OpenDataBlockRow>();
  for (const row of rows.results) {
    map.set(row.name, row);
  }
  return map;
}

async function loadMediaByIds(db: ReadDb, ids: readonly number[]): Promise<Map<number, MediaRow>> {
  const unique = Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)));
  const map = new Map<number, MediaRow>();
  if (unique.length === 0) {
    return map;
  }
  const placeholders = unique.map((_, i) => `?${i + 1}`).join(", ");
  const rows = await db
    .prepare(`SELECT * FROM media WHERE id IN (${placeholders})`)
    .bind(...unique)
    .all<MediaRow>();
  for (const row of rows.results) {
    map.set(row.id, row);
  }
  return map;
}

async function loadMediaByUrls(
  db: ReadDb,
  urls: readonly string[],
): Promise<Map<string, MediaRow>> {
  const unique = Array.from(new Set(urls.filter((u) => u.length > 0)));
  const map = new Map<string, MediaRow>();
  if (unique.length === 0) {
    return map;
  }
  const placeholders = unique.map((_, i) => `?${i + 1}`).join(", ");
  const rows = await db
    .prepare(`SELECT * FROM media WHERE source_url IN (${placeholders})`)
    .bind(...unique)
    .all<MediaRow>();
  for (const row of rows.results) {
    map.set(row.source_url, row);
  }
  return map;
}

async function loadTagsForPosts(
  db: ReadDb,
  postIds: readonly number[],
): Promise<Map<number, TagRow[]>> {
  const unique = Array.from(new Set(postIds.filter((id) => id > 0)));
  const map = new Map<number, TagRow[]>();
  if (unique.length === 0) {
    return map;
  }
  const placeholders = unique.map((_, i) => `?${i + 1}`).join(", ");
  const rows = await db
    .prepare(
      `SELECT pt.post_id AS post_id, t.id AS id, t.slug AS slug, t.name AS name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.post_id IN (${placeholders}) ORDER BY t.name ASC`,
    )
    .bind(...unique)
    .all<{ post_id: number; id: number; slug: string; name: string }>();
  for (const row of rows.results) {
    const list = map.get(row.post_id) ?? [];
    list.push({ id: row.id, slug: row.slug, name: row.name });
    map.set(row.post_id, list);
  }
  return map;
}

async function loadAllTagsById(db: ReadDb, ids: readonly number[]): Promise<Map<number, TagRow>> {
  const map = new Map<number, TagRow>();
  if (ids.length === 0) return map;
  const placeholders = ids.map((_, i) => `?${i + 1}`).join(", ");
  const rows = await db
    .prepare(`SELECT id, slug, name FROM tags WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all<TagRow>();
  for (const row of rows.results) {
    map.set(row.id, row);
  }
  return map;
}

async function loadMediaForPosts(
  db: ReadDb,
  posts: readonly PostRow[],
): Promise<Map<number, MediaRow>> {
  const ids = posts
    .map((p) => p.featured_media_id)
    .filter((id): id is number => id !== null && id > 0);
  return loadMediaByIds(db, ids);
}

function firstFeaturedImage(
  posts: readonly PostRow[],
  mediaById: ReadonlyMap<number, MediaRow>,
): { url: string; width?: number; height?: number; alt: string } | null {
  for (const post of posts) {
    if (!post.featured_media_id) continue;
    const media = mediaById.get(post.featured_media_id);
    if (media && media.source_url) {
      return {
        url: media.source_url,
        ...(media.width ? { width: media.width } : {}),
        ...(media.height ? { height: media.height } : {}),
        alt: media.alt_text.trim() !== "" ? media.alt_text.trim() : plainText(post.title),
      };
    }
  }
  return null;
}

// --- Pagination & helpers ------------------------------------------------------------------------

function renderPagination(
  currentPage: number,
  totalPages: number,
  pageHref: (page: number) => string,
): string {
  if (totalPages <= 1) {
    return "";
  }
  const links: string[] = [];
  if (currentPage > 1) {
    links.push(
      `<a class="prev page-numbers" href="${escapeHtml(pageHref(currentPage - 1))}">&larr; 이전</a>`,
    );
  }
  const start = Math.max(1, currentPage - 2);
  const end = Math.min(totalPages, currentPage + 2);
  if (start > 1) {
    links.push(`<a class="page-numbers" href="${escapeHtml(pageHref(1))}">1</a>`);
    if (start > 2) links.push('<span class="page-numbers dots">&hellip;</span>');
  }
  for (let p = start; p <= end; p++) {
    if (p === currentPage) {
      links.push(`<span aria-current="page" class="page-numbers current">${p}</span>`);
    } else {
      links.push(`<a class="page-numbers" href="${escapeHtml(pageHref(p))}">${p}</a>`);
    }
  }
  if (end < totalPages) {
    if (end < totalPages - 1) links.push('<span class="page-numbers dots">&hellip;</span>');
    links.push(
      `<a class="page-numbers" href="${escapeHtml(pageHref(totalPages))}">${totalPages}</a>`,
    );
  }
  if (currentPage < totalPages) {
    links.push(
      `<a class="next page-numbers" href="${escapeHtml(pageHref(currentPage + 1))}">다음 &rarr;</a>`,
    );
  }
  return `<nav class="paging-navigation" aria-label="페이지"><div class="nav-links">${links.join("")}</div></nav>`;
}

function buildOrgAndPublisher(siteName: string, siteUrl: string) {
  const homeUrl = `${siteUrl}/`;
  const owner = { "@type": "Organization", name: siteName, url: homeUrl };
  const publisher = {
    ...owner,
    logo: { "@type": "ImageObject", url: `${siteUrl}/apple-touch-icon.png` },
  };
  return { owner, publisher };
}

function renderDiscoveryNav(
  rawQuery: string,
  siteUrl: string,
  pagesMap: ReadonlyMap<string, PostRow>,
  latestPost: PostRow | null,
  is404: boolean,
): string {
  const query = is404 ? "" : blogDataSearchKey(rawQuery);
  const stock = !is404 && (blogIsIpoText(rawQuery) || blogIsIpoText(query));
  const intent = is404 ? null : (blogFinanceIntent(rawQuery) ?? blogFinanceIntent(query));
  const housing = !stock && (intent === "schedule" || intent === "score");
  const loan = intent === "loan";
  const heading = housing
    ? "청약 정보를 찾으시나요?"
    : loan
      ? "대출 정보를 찾으시나요?"
      : "다른 페이지 둘러보기";
  const items: string[] = [];
  for (const slug of [
    "housing-subscription-schedule",
    "housing-subscription-score",
    "loan-calculator",
  ]) {
    if (stock || ((housing || loan) && (slug === "loan-calculator" ? !loan : !housing))) {
      continue;
    }
    const page = pagesMap.get(slug);
    if (page) {
      items.push(
        `<li><a href="${escapeHtml(`${siteUrl}/${slug}/`)}">${escapeHtml(plainText(page.title))}</a></li>`,
      );
    }
  }
  if (is404 && latestPost) {
    items.push(
      `<li>최신 글 · <a href="${escapeHtml(postPermalink(siteUrl, latestPost.slug))}">${escapeHtml(plainText(latestPost.title))}</a></li>`,
    );
  }
  if (stock) {
    items.push(
      `<li><a href="${escapeHtml(`${siteUrl}/category/economy/`)}">경제 기사 보기</a></li>`,
    );
  }
  items.push(`<li><a href="${escapeHtml(`${siteUrl}/`)}">홈에서 최신 글 보기</a></li>`);
  return `<nav aria-label="다른 페이지 찾기"><h2>${escapeHtml(heading)}</h2><ul>${items.join("")}</ul></nav>`;
}

// --- Route renderers -----------------------------------------------------------------------------

async function renderHome(
  env: Env,
  page: number,
  method: string,
  hasSearchQuery: boolean,
): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const db = getReadDb(env);
  const [shell, scheduleBlock] = await Promise.all([
    loadShellData(env, db),
    page === 1 ? loadDataBlock(db, "housing-schedule") : Promise.resolve(null),
  ]);
  const excl = unindexedSqlPlaceholders(1);
  const whereSkip = excl.sql
    ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))`
    : "";

  const limit = page === 1 ? HOME_PAGE1_SIZE : LIST_PAGE_SIZE;
  const offset = page === 1 ? 0 : HOME_PAGE1_SIZE + (page - 2) * LIST_PAGE_SIZE;

  const [countRow, postsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${whereSkip}`,
      )
      .bind(...excl.binds)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${whereSkip} ORDER BY published_at DESC, id DESC LIMIT ?${excl.binds.length + 1} OFFSET ?${excl.binds.length + 2}`,
      )
      .bind(...excl.binds, limit, offset)
      .all<PostRow>(),
  ]);

  const totalPosts = countRow?.cnt ?? 0;
  const totalPages =
    totalPosts > 0 ? 1 + Math.ceil(Math.max(0, totalPosts - HOME_PAGE1_SIZE) / LIST_PAGE_SIZE) : 1;
  if (page > totalPages && totalPosts > 0) {
    return renderNotFound(env, method, shell, db);
  }
  const posts = postsRes.results;
  const mediaById = await loadMediaForPosts(db, posts);

  let mainHtml = "";
  if (page === 1) {
    mainHtml += `<header class="page-header bm-home-intro"><h1 class="page-title">아파트 청약 일정·가점 계산기·생활경제 가이드</h1><p class="taxonomy-description">${escapeHtml(env.SITE_TAGLINE || "청약 일정과 대출 금리, 생활경제 소식을 정리합니다")}</p></header>`;
    mainHtml += renderHomeScheduleSection(
      siteUrl,
      shell.pagesMap.get("housing-subscription-schedule"),
      scheduleBlock,
      shell.pagesMap,
    );
    const sortedHubs = Array.from(shell.hubCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
    if (sortedHubs.length > 0) {
      const tagsById = await loadAllTagsById(
        db,
        sortedHubs.map(([id]) => id),
      );
      const hubLis = sortedHubs
        .map(([id, cnt]) => {
          const tag = tagsById.get(id);
          if (!tag) return "";
          return `<li><a href="${escapeHtml(`${siteUrl}/tag/${encodeSlugPath(tag.slug)}/`)}">${escapeHtml(tag.name)}<span>${cnt}</span></a></li>`;
        })
        .filter(Boolean)
        .join("");
      if (hubLis) {
        mainHtml += `<nav class="bm-home-hubs" aria-label="주요 주제"><span class="bm-home-hubs__label">주요 주제</span><ul class="bm-home-hubs__list">${hubLis}</ul></nav>`;
      }
    }
  } else {
    mainHtml += `<header class="page-header bm-home-intro"><h1 class="page-title">${escapeHtml(`${siteName} 최신 글 · ${page}페이지`)}</h1></header>`;
  }

  const cards = posts
    .map((p, idx) => {
      const media = p.featured_media_id ? mediaById.get(p.featured_media_id) : undefined;
      return renderLoopArticle(p, siteUrl, media, {
        lead: page === 1 && idx === 0,
        lcp: idx === 0,
      });
    })
    .join("");
  mainHtml += cards;
  mainHtml += renderPagination(page, totalPages, (p) =>
    p === 1 ? homeUrl : `${homeUrl}page/${p}/`,
  );

  const canonical = page === 1 ? homeUrl : `${homeUrl}page/${page}/`;
  const title =
    page === 1
      ? `${siteName} - 아파트 청약 일정과 가점 계산기, 대출 이자 비교`
      : `${siteName} - ${page}페이지`;
  const description =
    page === 1
      ? "청약홈 공고에서 이번 주와 다음 주 아파트 청약 일정과 분양가를 확인하세요. 내 청약 가점을 최근 당첨 가점과 비교하고, 대출 금리별 월 상환액을 계산할 수 있습니다."
      : env.SITE_TAGLINE || "청약 일정과 대출 금리, 생활경제 소식을 정리합니다";
  const img = firstFeaturedImage(posts, mediaById);
  const { publisher } = buildOrgAndPublisher(siteName, siteUrl);

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: `home blog separate-containers${page > 1 ? " paged" : ""}`,
    currentPath: page === 1 ? "/" : `/page/${page}/`,
    navCategories: shell.navCategories,
    isHome: true,
    availablePages: shell.availablePages,
    head: {
      title,
      description,
      canonicalUrl: canonical,
      ogType: "website",
      ...(img
        ? {
            ogImage: img.url,
            ...(img.width ? { ogImageWidth: img.width } : {}),
            ...(img.height ? { ogImageHeight: img.height } : {}),
            ogImageAlt: img.alt,
          }
        : {}),
      jsonLd: [
        {
          "@type": "WebSite",
          name: siteName,
          description,
          url: homeUrl,
          inLanguage: "ko-KR",
          publisher,
          potentialAction: {
            "@type": "SearchAction",
            target: `${homeUrl}?s={search_term_string}`,
            "query-input": "required name=search_term_string",
          },
        },
      ],
    },
    mainHtml,
  });

  return htmlResponse(html, 200, method, {
    ...(!hasSearchQuery ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

async function renderCategory(
  env: Env,
  slug: string,
  page: number,
  method: string,
  hasSearchQuery: boolean,
): Promise<Response> {
  if (!isCategorySlug(slug)) {
    return renderNotFound(env, method);
  }
  const meta = getCategoryMeta(slug);
  if (!meta) {
    return renderNotFound(env, method);
  }
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const db = getReadDb(env);
  const shell = await loadShellData(env, db);
  const offset = (page - 1) * LIST_PAGE_SIZE;

  const [countRow, postsRes] = await Promise.all([
    db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug = ?1",
      )
      .bind(slug)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug = ?1 ORDER BY published_at DESC, id DESC LIMIT ?2 OFFSET ?3`,
      )
      .bind(slug, LIST_PAGE_SIZE, offset)
      .all<PostRow>(),
  ]);

  const totalPosts = countRow?.cnt ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalPosts / LIST_PAGE_SIZE));
  if (page > totalPages && totalPosts > 0) {
    return renderNotFound(env, method, shell, db);
  }
  const posts = postsRes.results;
  const mediaById = await loadMediaForPosts(db, posts);
  const baseUrl = `${siteUrl}/category/${slug}/`;
  const canonical = page === 1 ? baseUrl : `${baseUrl}page/${page}/`;
  const description =
    meta.description.trim() !== ""
      ? meta.description
      : `${siteName}에서 ${meta.name} 소식을 알기 쉽게 정리한 글을 모았습니다.`;
  const title =
    page === 1 ? `${meta.name} - ${siteName}` : `${meta.name} - ${page}페이지 - ${siteName}`;
  const img = firstFeaturedImage(posts, mediaById);
  const { publisher } = buildOrgAndPublisher(siteName, siteUrl);

  const cards = posts
    .map((p, idx) => {
      const media = p.featured_media_id ? mediaById.get(p.featured_media_id) : undefined;
      return renderLoopArticle(p, siteUrl, media, {
        lead: totalPosts === 1 && idx === 0,
        lcp: idx === 0,
      });
    })
    .join("");

  const headerHtml = `<header class="page-header"><h1 class="page-title">${escapeHtml(meta.name)}</h1>${meta.description ? `<div class="taxonomy-description"><p>${escapeHtml(meta.description)}</p></div>` : ""}</header>`;
  const mainHtml =
    headerHtml +
    (cards || '<p class="no-results">아직 등록된 글이 없습니다.</p>') +
    renderPagination(page, totalPages, (p) => (p === 1 ? baseUrl : `${baseUrl}page/${p}/`));

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: `archive category category-${slug} separate-containers`,
    currentPath: page === 1 ? `/category/${slug}/` : `/category/${slug}/page/${page}/`,
    navCategories: shell.navCategories,
    activeCategorySlug: slug,
    availablePages: shell.availablePages,
    head: {
      title,
      description,
      canonicalUrl: canonical,
      ...(!meta.indexed ? { robots: "noindex,follow" } : {}),
      ogType: "website",
      rssUrl: `${baseUrl}feed/`,
      rssTitle: `${siteName} &raquo; ${meta.name} 카테고리 피드`,
      ...(img
        ? {
            ogImage: img.url,
            ...(img.width ? { ogImageWidth: img.width } : {}),
            ...(img.height ? { ogImageHeight: img.height } : {}),
            ogImageAlt: img.alt,
          }
        : {}),
      jsonLd: [
        {
          "@type": "CollectionPage",
          name: title,
          description,
          url: canonical,
          inLanguage: "ko-KR",
          isPartOf: { "@type": "WebSite", name: siteName, url: homeUrl },
          publisher,
        },
        buildBreadcrumbs([
          ["홈", homeUrl],
          [meta.name, baseUrl],
        ]),
      ],
    },
    mainHtml,
  });

  return htmlResponse(html, 200, method, {
    ...(meta.indexed && !hasSearchQuery ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

async function renderTag(
  env: Env,
  rawSlug: string,
  page: number,
  method: string,
  hasSearchQuery: boolean,
): Promise<Response> {
  const slug = safeDecodeSegment(rawSlug);
  const db = getReadDb(env);
  const tag = await db
    .prepare("SELECT id, slug, name FROM tags WHERE slug = ?1 LIMIT 1")
    .bind(slug)
    .first<TagRow>();
  if (!tag) {
    return renderNotFound(env, method, undefined, db);
  }

  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const shell = await loadShellData(env, db);
  const excl = unindexedSqlPlaceholders(2);
  const whereSkip = excl.sql
    ? ` AND (p.category_slug IS NULL OR p.category_slug NOT IN (${excl.sql}))`
    : "";
  const offset = (page - 1) * LIST_PAGE_SIZE;

  const [countRow, postsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM posts p JOIN post_tags pt ON pt.post_id = p.id WHERE pt.tag_id = ?1 AND p.post_type = 'post' AND p.status = 'publish' AND p.is_password_protected = 0${whereSkip}`,
      )
      .bind(tag.id, ...excl.binds)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT p.* FROM posts p JOIN post_tags pt ON pt.post_id = p.id WHERE pt.tag_id = ?1 AND p.post_type = 'post' AND p.status = 'publish' AND p.is_password_protected = 0${whereSkip} ORDER BY p.published_at DESC, p.id DESC LIMIT ?${excl.binds.length + 2} OFFSET ?${excl.binds.length + 3}`,
      )
      .bind(tag.id, ...excl.binds, LIST_PAGE_SIZE, offset)
      .all<PostRow>(),
  ]);

  const totalPosts = countRow?.cnt ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalPosts / LIST_PAGE_SIZE));
  if (page > totalPages && totalPosts > 0) {
    return renderNotFound(env, method, shell, db);
  }
  const posts = postsRes.results;
  const mediaById = await loadMediaForPosts(db, posts);
  const hubCount = shell.hubCounts.get(tag.id);
  const isHub = hubCount !== undefined && hubCount >= BLOG_HUB_MIN_POSTS;
  const baseUrl = `${siteUrl}/tag/${encodeSlugPath(tag.slug)}/`;
  const canonical = page === 1 ? baseUrl : `${baseUrl}page/${page}/`;
  const latestLabel = posts[0] ? formatKstDate(posts[0].published_at, false) : "";
  const description = isHub ? `${tag.name} 관련 글 ${hubCount}편, 최근 ${latestLabel}` : "";
  const title =
    page === 1 ? `${tag.name} - ${siteName}` : `${tag.name} - ${page}페이지 - ${siteName}`;
  const img = firstFeaturedImage(posts, mediaById);
  const { publisher } = buildOrgAndPublisher(siteName, siteUrl);

  const timeline = isHub && page === 1 ? renderHubTimeline(tag.name, posts, siteUrl) : "";
  const cards = posts
    .map((p, idx) => {
      const media = p.featured_media_id ? mediaById.get(p.featured_media_id) : undefined;
      return renderLoopArticle(p, siteUrl, media, {
        lead: totalPosts === 1 && idx === 0,
        lcp: idx === 0,
      });
    })
    .join("");

  const mainHtml =
    `<header class="page-header"><h1 class="page-title">${escapeHtml(`${tag.name} · 글 ${totalPosts}편`)}</h1>${timeline}</header>` +
    (cards || '<p class="no-results">아직 등록된 글이 없습니다.</p>') +
    renderPagination(page, totalPages, (p) => (p === 1 ? baseUrl : `${baseUrl}page/${p}/`));

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: "archive tag separate-containers",
    currentPath:
      page === 1
        ? `/tag/${encodeSlugPath(tag.slug)}/`
        : `/tag/${encodeSlugPath(tag.slug)}/page/${page}/`,
    navCategories: shell.navCategories,
    availablePages: shell.availablePages,
    head: {
      title,
      ...(isHub ? { description, canonicalUrl: canonical } : { robots: "noindex,follow" }),
      includeHeadMeta: isHub,
      ogType: "website",
      ...(img && isHub
        ? {
            ogImage: img.url,
            ...(img.width ? { ogImageWidth: img.width } : {}),
            ...(img.height ? { ogImageHeight: img.height } : {}),
            ogImageAlt: img.alt,
          }
        : {}),
      ...(isHub
        ? {
            jsonLd: [
              {
                "@type": "CollectionPage",
                name: title,
                description,
                url: canonical,
                inLanguage: "ko-KR",
                isPartOf: { "@type": "WebSite", name: siteName, url: homeUrl },
                publisher,
              },
              buildBreadcrumbs([
                ["홈", homeUrl],
                [tag.name, baseUrl],
              ]),
            ],
          }
        : {}),
    },
    mainHtml,
  });

  return htmlResponse(html, 200, method, {
    ...(isHub && !hasSearchQuery ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

async function renderSearch(
  env: Env,
  rawQuery: string,
  page: number,
  method: string,
): Promise<Response> {
  const query = rawQuery.trim();
  const compact = blogDataSearchKey(query);
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const db = getReadDb(env);
  const [shell, blocks] = await Promise.all([loadShellData(env, db), loadAllDataBlocks(db)]);

  const promotedTool = page === 1 && compact ? blogDataSearchTool(compact, shell.pagesMap) : null;
  let dataLinksHtml = "";
  let hasDataLinks = false;
  if (page === 1 && compact) {
    let links: ReadonlyArray<{ url: string; title: string }> = [];
    if (promotedTool) {
      const region = blogDataSearchRegion(compact);
      const baseLink = `${siteUrl}/${promotedTool.slug}/`;
      const href = region ? `${baseLink}?region=${encodeURIComponent(region)}` : baseLink;
      const label = `${region ? `${region} · ` : ""}${plainText(promotedTool.title)}`;
      links = [{ url: href, title: label }];
    } else {
      links = blogDataComplexResults(query, siteUrl, blocks, shell.pagesMap);
    }
    if (links.length > 0) {
      hasDataLinks = true;
      const lis = links
        .map((l) => `<li><a href="${escapeHtml(l.url)}">${escapeHtml(l.title)}</a></li>`)
        .join("");
      dataLinksHtml = `<section class="bm-data-search"><h2>${promotedTool ? "도구 바로가기" : "단지 검색 결과"}</h2><ul>${lis}</ul></section>`;
    }
  }

  let posts: PostRow[] = [];
  let totalPosts = 0;
  if (query !== "") {
    const like = `%${query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const excl = unindexedSqlPlaceholders(3);
    const skipCat = excl.sql
      ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))`
      : "";
    const skipId = promotedTool ? ` AND id != ${promotedTool.id}` : "";
    const where =
      `status = 'publish' AND is_password_protected = 0` +
      ` AND (post_type = 'page' OR (post_type = 'post'${skipCat}))${skipId}` +
      ` AND (title LIKE ?1 ESCAPE '\\' OR content_html LIKE ?2 ESCAPE '\\' OR excerpt LIKE ?2 ESCAPE '\\')`;
    const offset = (page - 1) * LIST_PAGE_SIZE;
    const [countRow, listRes] = await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM posts WHERE ${where}`)
        .bind(like, like, ...excl.binds)
        .first<{ cnt: number }>(),
      db
        .prepare(
          `SELECT * FROM posts WHERE ${where} ORDER BY published_at DESC, id DESC LIMIT ?${excl.binds.length + 3} OFFSET ?${excl.binds.length + 4}`,
        )
        .bind(like, like, ...excl.binds, LIST_PAGE_SIZE, offset)
        .all<PostRow>(),
    ]);
    totalPosts = countRow?.cnt ?? 0;
    posts = listRes.results;
  }

  const totalPages = Math.max(1, Math.ceil(totalPosts / LIST_PAGE_SIZE));
  const mediaById = await loadMediaForPosts(db, posts);
  const cards = posts
    .map((p, idx) => {
      const media = p.featured_media_id ? mediaById.get(p.featured_media_id) : undefined;
      return renderLoopArticle(p, siteUrl, media, {
        lead: !hasDataLinks && totalPosts === 1 && idx === 0,
        lcp: idx === 0,
      });
    })
    .join("");

  const headerHtml = `<header class="page-header"><h1 class="page-title">${escapeHtml(`검색 결과: ${query}`)}</h1></header>`;
  let bodyHtml = dataLinksHtml;
  if (cards) {
    bodyHtml += cards;
    bodyHtml += renderPagination(page, totalPages, (p) =>
      p === 1
        ? `${siteUrl}/?s=${encodeURIComponent(query)}`
        : `${siteUrl}/page/${p}/?s=${encodeURIComponent(query)}`,
    );
  } else if (!hasDataLinks) {
    bodyHtml += `<section class="no-results"><p>찾으시는 내용이 없습니다. 다른 검색어로 시도해 보세요.</p></section>`;
    bodyHtml += renderDiscoveryNav(query, siteUrl, shell.pagesMap, null, false);
  }

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: "search search-results separate-containers",
    currentPath: "/",
    searchQuery: query,
    navCategories: shell.navCategories,
    availablePages: shell.availablePages,
    head: {
      title: `${query ? `${query} 검색 결과` : "검색"} - ${siteName}`,
      robots: "noindex,follow",
      includeHeadMeta: false,
    },
    mainHtml: headerHtml + bodyHtml,
  });

  return htmlResponse(html, 200, method);
}

async function renderPostOrPage(
  env: Env,
  rawSlug: string,
  url: URL,
  method: string,
  requireTrailingSlash = false,
): Promise<Response> {
  const slug = safeDecodeSegment(rawSlug);
  const db = getReadDb(env);
  const post = await db
    .prepare("SELECT * FROM posts WHERE slug = ?1 AND status = 'publish' LIMIT 1")
    .bind(slug)
    .first<PostRow>();
  if (!post || post.is_password_protected === 1) {
    return renderNotFound(env, method, undefined, db);
  }

  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  if (requireTrailingSlash && !/\.[a-z0-9]{1,8}$/i.test(slug)) {
    return canonicalRedirect(`${siteUrl}/${encodeSlugPath(post.slug)}/${url.search}`);
  }
  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const [shell, blocks] = await Promise.all([
    loadShellData(env, db),
    post.post_type === "page"
      ? loadAllDataBlocks(db)
      : Promise.resolve(new Map<string, OpenDataBlockRow>()),
  ]);
  const { owner, publisher } = buildOrgAndPublisher(siteName, siteUrl);
  const aboutPage = shell.pagesMap.get("about");
  const author = aboutPage ? { ...owner, url: `${siteUrl}/about/` } : owner;

  if (post.post_type === "page") {
    return renderPage(env, post, url, method, shell, blocks, author, publisher, db);
  }

  // Single post
  const nowMs = Date.now();
  const postUrl = postPermalink(siteUrl, post.slug);
  const pubMs = parseTimestampMs(post.published_at);
  const imgUrls = [...post.content_html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map(
    (m) => m[1] ?? "",
  );
  const normalizedImgUrls = imgUrls.map((u) => (u.startsWith("/") ? `${siteUrl}${u}` : u));
  const excl = unindexedSqlPlaceholders(2);
  const skipCat = excl.sql
    ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))`
    : "";
  const prevExcl = unindexedSqlPlaceholders(3);
  const prevSkipCat = prevExcl.sql
    ? ` AND (category_slug IS NULL OR category_slug NOT IN (${prevExcl.sql}))`
    : "";

  const neighborMinIso = new Date(pubMs - 3 * 86400 * 1000).toISOString();
  const neighborMaxIso = new Date(pubMs + 3 * 86400 * 1000).toISOString();
  const needsScheduleBlock =
    bmArticleTool(plainText(`${post.title}. ${post.excerpt}`))?.[0] ===
    "housing-subscription-schedule";

  const [
    featuredMediaMap,
    mediaByUrl,
    postTagsMap,
    neighborRows,
    candidateRows,
    prevRow,
    nextRow,
    scheduleBlock,
  ] = await Promise.all([
    post.featured_media_id
      ? loadMediaByIds(db, [post.featured_media_id])
      : Promise.resolve(new Map<number, MediaRow>()),
    loadMediaByUrls(db, normalizedImgUrls),
    loadTagsForPosts(db, [post.id]),
    post.category_slug
      ? db
          .prepare(
            "SELECT * FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug = ?1 AND id != ?2 AND published_at >= ?3 AND published_at <= ?4 ORDER BY published_at DESC, id DESC LIMIT 96",
          )
          .bind(post.category_slug, post.id, neighborMinIso, neighborMaxIso)
          .all<PostRow>()
      : Promise.resolve({ results: [] as PostRow[] }),
    db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND id != ?1${skipCat} ORDER BY published_at DESC, id DESC LIMIT 200`,
      )
      .bind(post.id, ...excl.binds)
      .all<PostRow>(),
    db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND id != ?1 AND published_at < ?2${prevSkipCat} ORDER BY published_at DESC, id DESC LIMIT 1`,
      )
      .bind(post.id, post.published_at, ...prevExcl.binds)
      .first<PostRow>(),
    db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND id != ?1 AND published_at > ?2${prevSkipCat} ORDER BY published_at ASC, id ASC LIMIT 1`,
      )
      .bind(post.id, post.published_at, ...prevExcl.binds)
      .first<PostRow>(),
    needsScheduleBlock ? loadDataBlock(db, "housing-schedule") : Promise.resolve(null),
  ]);

  const tags = postTagsMap.get(post.id) ?? [];
  const featuredMedia = post.featured_media_id
    ? featuredMediaMap.get(post.featured_media_id)
    : undefined;

  const neighborIds = neighborRows.results.map((r) => r.id);
  const candidateIds = candidateRows.results.map((r) => r.id);
  const allExtraTags = await loadTagsForPosts(db, [...neighborIds, ...candidateIds]);
  const followupNeighbors: FollowupPost[] = neighborRows.results.map((p) => ({
    post: p,
    tags: allExtraTags.get(p.id) ?? [],
  }));

  // Compute related posts (exact blog-magazine.php priority: housing -> shared tags -> same-category date proximity -> latest)
  const relatedPosts = selectRelatedPosts(post, tags, candidateRows.results, allExtraTags);
  const relatedMediaById = await loadMediaForPosts(db, relatedPosts);

  const mainHtml = renderFullArticle({
    post,
    tags,
    hubCounts: shell.hubCounts,
    siteUrl,
    featuredMedia,
    mediaById: relatedMediaById,
    mediaByUrl,
    availablePages: shell.availablePages,
    scheduleBlock,
    followupNeighbors,
    relatedPosts,
    prevPost: prevRow,
    nextPost: nextRow,
    nowMs,
  });

  const isUnindexed = isUnindexedCategory(post.category_slug);
  const catMeta = getCategoryMeta(post.category_slug);
  const titlePlain = plainText(post.title);
  const description =
    post.excerpt.trim() !== ""
      ? compactWhitespace(plainText(post.excerpt))
      : trimWords(stripShortcodes(post.content_html), 36, "…");
  const bodyBeforeSources = post.content_html.split(/<h2\b[^>]*>\s*참고 자료\s*<\/h2>/u)[0] ?? "";
  const wordCount = stripTags(bodyBeforeSources).trim().split(/\s+/u).filter(Boolean).length;
  const publishedW3c = toW3c(post.published_at);
  const modifiedW3c = toW3c(post.modified_at);
  const sectionTrail: Array<readonly [string, string]> = [["홈", homeUrl]];
  if (post.category_slug && catMeta) {
    sectionTrail.push([catMeta.name, `${siteUrl}/category/${post.category_slug}/`]);
  }
  sectionTrail.push([titlePlain, postUrl]);

  const articleNode: Record<string, unknown> = {
    "@type": "Article",
    headline: titlePlain,
    description,
    url: postUrl,
    mainEntityOfPage: postUrl,
    datePublished: publishedW3c,
    dateModified: modifiedW3c,
    inLanguage: "ko-KR",
    isAccessibleForFree: true,
    ...(wordCount > 0 ? { wordCount } : {}),
    author,
    publisher,
    articleSection: catMeta ? [catMeta.name] : [],
    ...(featuredMedia && featuredMedia.source_url
      ? {
          image: {
            "@type": "ImageObject",
            url: featuredMedia.source_url,
            ...(featuredMedia.width ? { width: featuredMedia.width } : {}),
            ...(featuredMedia.height ? { height: featuredMedia.height } : {}),
            caption:
              featuredMedia.alt_text.trim() !== "" ? featuredMedia.alt_text.trim() : titlePlain,
          },
        }
      : {}),
    ...(tags.length > 0 ? { keywords: tags.map((t) => plainText(t.name)) } : {}),
  };

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: "post-template-default single single-post separate-containers",
    currentPath: `/${encodeSlugPath(post.slug)}/`,
    navCategories: shell.navCategories,
    ...(post.category_slug ? { activeCategorySlug: post.category_slug } : {}),
    availablePages: shell.availablePages,
    head: {
      title: `${titlePlain} - ${siteName}`,
      description,
      canonicalUrl: postUrl,
      ...(isUnindexed ? { robots: "noindex,follow" } : {}),
      ogType: "article",
      ...(featuredMedia && featuredMedia.source_url
        ? {
            ogImage: featuredMedia.source_url,
            ...(featuredMedia.width ? { ogImageWidth: featuredMedia.width } : {}),
            ...(featuredMedia.height ? { ogImageHeight: featuredMedia.height } : {}),
            ogImageAlt:
              featuredMedia.alt_text.trim() !== "" ? featuredMedia.alt_text.trim() : titlePlain,
          }
        : {}),
      publishedTime: publishedW3c,
      modifiedTime: modifiedW3c,
      jsonLd: [articleNode, buildBreadcrumbs(sectionTrail)],
    },
    mainHtml,
    footerExtraHtml: BM_POST_FOOTER_EXTRA,
  });

  return htmlResponse(html, 200, method, {
    ...(url.search === "" ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

function selectRelatedPosts(
  current: PostRow,
  currentTags: readonly TagRow[],
  candidates: readonly PostRow[],
  tagsByPostId: ReadonlyMap<number, readonly TagRow[]>,
): PostRow[] {
  const curMs = parseTimestampMs(current.published_at);
  const distance = (p: PostRow): number => Math.abs(parseTimestampMs(p.published_at) - curMs);

  if (isHousingPost(current)) {
    return candidates
      .filter(isHousingPost)
      .sort((a, b) => {
        const diff = distance(a) - distance(b);
        return diff !== 0 ? diff : a.id - b.id;
      })
      .slice(0, 6);
  }

  const chosen: PostRow[] = [];
  const chosenIds = new Set<number>();
  const add = (list: readonly PostRow[]): void => {
    for (const p of list) {
      if (chosen.length >= 6) break;
      if (chosenIds.has(p.id)) continue;
      chosenIds.add(p.id);
      chosen.push(p);
    }
  };

  if (currentTags.length > 0) {
    const tagIds = new Set(currentTags.map((t) => t.id));
    const tagged = candidates
      .map((p) => {
        const pTags = tagsByPostId.get(p.id) ?? [];
        const shared = pTags.filter((t) => tagIds.has(t.id)).length;
        return { p, shared };
      })
      .filter((x) => x.shared > 0)
      .sort((a, b) => {
        if (b.shared !== a.shared) return b.shared - a.shared;
        return distance(a.p) - distance(b.p);
      })
      .slice(0, 18)
      .map((x) => x.p);
    add(tagged);
  }

  if (chosen.length < 6 && current.category_slug) {
    const sameCat = candidates
      .filter((p) => p.category_slug === current.category_slug && !chosenIds.has(p.id))
      .sort((a, b) => distance(a) - distance(b))
      .slice(0, 6);
    add(sameCat);
  }

  if (chosen.length < 6) {
    add(candidates);
  }
  return chosen;
}

async function renderPage(
  env: Env,
  page: PostRow,
  url: URL,
  method: string,
  shell: ShellData,
  blocks: ReadonlyMap<string, OpenDataBlockRow>,
  _author: Record<string, unknown>,
  publisher: Record<string, unknown>,
  db: ReadDb = getReadDb(env),
): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const pageUrl = `${siteUrl}/${encodeSlugPath(page.slug)}/`;
  const titlePlain = plainText(blogPreviewTitle(page.title, "page", page.slug));

  let bodyHtml = expandBlogDataShortcodes(
    page.content_html,
    page.slug,
    siteName,
    siteUrl,
    blocks,
    shell.pagesMap,
  );

  const calcKind = BLOG_CALCULATORS[page.slug];
  if (calcKind) {
    bodyHtml = renderCalculator(calcKind, bodyHtml) + bodyHtml;
  }

  // Contact form
  if (page.slug === "contact") {
    bodyHtml += await renderContactForm(db, url, siteUrl);
  }

  // Tool hub related posts
  let toolRelatedHtml = "";
  if (bmToolIntents(page.slug) !== null) {
    const excl = unindexedSqlPlaceholders(1);
    const skip = excl.sql
      ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))`
      : "";
    const candidatesRes = await db
      .prepare(
        `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${skip} ORDER BY published_at DESC, id DESC LIMIT 200`,
      )
      .bind(...excl.binds)
      .all<PostRow>();
    const related = bmToolRelatedPosts(page.slug, candidatesRes.results, 6);
    const mediaById = await loadMediaForPosts(db, related);
    toolRelatedHtml = renderRelatedCards(
      "관련 가이드 글",
      "bm-tool-related-title",
      related,
      siteUrl,
      mediaById,
      "bm-tool-related",
    );
  }

  // Page description matching blog-hardening.php
  let description = "";
  if (page.slug === "housing-subscription-schedule") {
    description =
      blogCurrentScheduleLead(blocks.get("housing-schedule")) ??
      "한국부동산원 청약홈의 아파트 청약 접수 일정과 당첨자 발표일, 최근 마감 단지의 1순위 경쟁률을 확인하세요.";
  } else if (page.slug === "housing-subscription-score") {
    description =
      "무주택 기간, 부양가족 수, 청약통장 가입 기간으로 민영주택 청약 가점을 계산하고 최근 한 달간 발표된 단지의 주택형별 최저 당첨 가점과 비교하세요.";
  } else if (page.slug === "loan-calculator") {
    description =
      "디딤돌대출과 은행별 전세자금대출 금리로 월 상환액과 총이자를 계산하세요. 원리금균등·원금균등·만기일시 상환 방식별 차이와 금리 상승 때 늘어나는 부담을 비교할 수 있습니다.";
  } else if (page.slug === "about") {
    description =
      "오늘의 온도는 청약홈과 한국주택금융공사 공공데이터 기반의 청약·대출 도구와 생활경제 해설 글을 제공하는 사이트입니다. 편집 원칙과 출처 검증 기준을 안내합니다.";
  } else if (page.slug === "subscribe") {
    description =
      "오늘의 온도의 전체 RSS 피드와 경제·사회 분야별 피드 주소, 리더 등록 방법을 안내합니다. 새 글이 올라오면 RSS로 바로 받아 볼 수 있습니다.";
  } else if (page.excerpt.trim() !== "") {
    description = compactWhitespace(plainText(page.excerpt));
  } else {
    description = trimWords(stripShortcodes(page.content_html), 36, "…");
  }

  // Modified timestamp including embedded opendata blocks
  let modifiedMs = parseTimestampMs(page.modified_at);
  for (const name of blogPageDataBlocks(page.content_html)) {
    const b = blocks.get(name);
    if (b) {
      modifiedMs = Math.max(modifiedMs, b.changed_at * 1000);
    }
  }
  const pageModified = toW3c(modifiedMs);
  const website = { "@type": "WebSite", name: siteName, url: homeUrl };
  let pageNode: Record<string, unknown>;
  if (page.slug === "loan-calculator" || page.slug === "housing-subscription-score") {
    pageNode = {
      "@type": "WebApplication",
      name: titlePlain,
      description,
      url: pageUrl,
      inLanguage: "ko-KR",
      applicationCategory: "FinanceApplication",
      operatingSystem: "All",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "KRW" },
      dateModified: pageModified,
      isPartOf: website,
      publisher,
    };
  } else if (page.slug === "housing-subscription-schedule") {
    pageNode = {
      "@type": "CollectionPage",
      name: titlePlain,
      description,
      url: pageUrl,
      inLanguage: "ko-KR",
      dateModified: pageModified,
      isPartOf: website,
      publisher,
    };
  } else {
    pageNode = {
      "@type": "WebPage",
      name: titlePlain,
      description,
      url: pageUrl,
      inLanguage: "ko-KR",
      dateModified: pageModified,
      isPartOf: website,
      publisher,
    };
  }

  const mainHtml = `<article id="post-${page.id}" class="page type-page status-publish hentry">
<div class="inside-article">
<header class="entry-header"><h1 class="entry-title">${escapeHtml(plainText(page.title))}</h1></header>
<div class="entry-content">
${bodyHtml}
</div>
</div>
</article>
${toolRelatedHtml}`;

  const cacheable = BLOG_CACHEABLE_PAGES.includes(page.slug) && url.search === "";

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: `page-template-default page page-id-${page.id} separate-containers`,
    currentPath: `/${encodeSlugPath(page.slug)}/`,
    navCategories: shell.navCategories,
    activePageSlug: page.slug,
    availablePages: shell.availablePages,
    head: {
      title: `${titlePlain} - ${siteName}`,
      description,
      canonicalUrl: pageUrl,
      ogType: "website",
      jsonLd: [
        pageNode,
        buildBreadcrumbs([
          ["홈", homeUrl],
          [titlePlain, pageUrl],
        ]),
      ],
    },
    mainHtml,
  });

  return htmlResponse(html, 200, method, {
    ...(cacheable ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

async function renderContactForm(db: ReadDb, url: URL, siteUrl: string): Promise<string> {
  const receipt =
    url.searchParams.get("inquiry") === "received"
      ? '<p role="status">문의를 접수했습니다.</p>'
      : "";
  let reference = "";
  const articleParam = url.searchParams.get("article");
  if (articleParam && /^[1-9][0-9]*$/.test(articleParam)) {
    const id = Number.parseInt(articleParam, 10);
    const article = await db
      .prepare(
        "SELECT id, slug, title FROM posts WHERE id = ?1 AND post_type = 'post' AND status = 'publish' AND is_password_protected = 0 LIMIT 1",
      )
      .bind(id)
      .first<{ id: number; slug: string; title: string }>();
    if (article) {
      reference = `<p class="blog-contact-reference">대상 글: <a href="${escapeHtml(postPermalink(siteUrl, article.slug))}">${escapeHtml(plainText(article.title))}</a></p><input type="hidden" name="blog_contact_article" value="${article.id}">`;
    }
  }
  return `<div class="comments-area"><div id="respond" class="comment-respond">
<h3 id="reply-title" class="comment-reply-title">비공개 문의</h3>
<form action="${escapeHtml(`${siteUrl}/contact/`)}" method="post" id="commentform" class="comment-form">
${receipt}
${reference}
<p class="comment-form-author"><label for="author">이름 <span class="required">*</span></label><input id="author" name="author" type="text" maxlength="245" required autocomplete="name"></p>
<p class="comment-form-email"><label for="email">이메일 <span class="required">*</span></label><input id="email" name="email" type="email" maxlength="100" required autocomplete="email"></p>
<p class="comment-form-comment"><label for="comment">문의 내용</label><textarea id="comment" name="comment" cols="45" rows="8" maxlength="${INQUIRY_MAX_CHARS}" required></textarea></p>
<div aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;"><label>웹사이트<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
<p class="form-submit"><input name="submit" type="submit" id="submit" class="submit" value="문의 보내기"></p>
</form>
</div></div>`;
}

async function handleContactPost(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return plainResponse("Invalid form submission\n", 400, "no-store", request.method);
  }
  const formText = (key: string): string => {
    const v = form.get(key);
    return typeof v === "string" ? v : "";
  };
  const honeypot = formText("website").trim();
  if (honeypot !== "") {
    return new Response(null, {
      status: 303,
      headers: withBaseHeaders(
        new Headers({ Location: `${siteUrl}/contact/?inquiry=received#respond` }),
      ),
    });
  }
  const authorName = (formText("author") || formText("name")).trim().slice(0, 245);
  const authorEmail = formText("email").trim().slice(0, 100);
  const content = formText("comment").trim().slice(0, INQUIRY_MAX_CHARS);
  if (!authorName || !authorEmail || !authorEmail.includes("@") || !content) {
    return plainResponse(
      "이름, 이메일, 문의 내용을 모두 입력해 주세요.\n",
      400,
      "no-store",
      request.method,
    );
  }

  let articleId: number | null = null;
  const rawArticle = formText("blog_contact_article").trim();
  if (/^[1-9][0-9]*$/.test(rawArticle)) {
    const id = Number.parseInt(rawArticle, 10);
    const exists = await env.DB.prepare(
      "SELECT id FROM posts WHERE id = ?1 AND post_type = 'post' AND status = 'publish' AND is_password_protected = 0 LIMIT 1",
    )
      .bind(id)
      .first<{ id: number }>();
    if (exists) {
      articleId = exists.id;
    }
  }

  const clientIp = (request.headers.get("CF-Connecting-IP") ?? "").slice(0, 100);
  const createdAt = new Date().toISOString();

  await env.DB.prepare(
    "INSERT INTO inquiries (article_id, author_name, author_email, content, client_ip, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
  )
    .bind(articleId, authorName, authorEmail, content, clientIp, createdAt)
    .run();

  if (env.STAGING_MODE !== "true" && env.SLACK_BOT_TOKEN && env.SLACK_CHANNEL_ID) {
    const apiBase = (env.SLACK_API_URL || "https://slack.com/api").replace(/\/+$/, "");
    const escapeSlack = (s: string): string =>
      s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const articleNote = articleId ? `\n대상 글 ID: ${articleId}` : "";
    const text = `[문의 접수] ${escapeSlack(authorName)} (${escapeSlack(authorEmail)})${articleNote}\n${escapeSlack(content.slice(0, 500))}`;
    const slackPromise = fetch(`${apiBase}/chat.postMessage`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: env.SLACK_CHANNEL_ID,
        text,
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
        ...(env.SLACK_THREAD_TS ? { thread_ts: env.SLACK_THREAD_TS } : {}),
      }),
      signal: AbortSignal.timeout(SLACK_NOTIFY_TIMEOUT_MS),
    }).catch(() => undefined);
    ctx.waitUntil(slackPromise);
  }

  return new Response(null, {
    status: 303,
    headers: withBaseHeaders(
      new Headers({ Location: `${siteUrl}/contact/?inquiry=received#respond` }),
    ),
  });
}

async function renderComplexPage(
  env: Env,
  rawKey: string,
  url: URL,
  method: string,
  requireTrailingSlash: boolean,
): Promise<Response> {
  const key = safeDecodeSegment(rawKey);
  const db = getReadDb(env);
  if (!isValidComplexKey(key)) {
    return renderNotFound(env, method, undefined, db);
  }
  const complex = await loadComplexByKey(db, key);
  if (!complex) {
    return renderNotFound(env, method, undefined, db);
  }
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const pagePath = complexPagePath(complex.key);
  if (requireTrailingSlash) {
    return canonicalRedirect(`${siteUrl}${pagePath}${url.search}`);
  }

  const siteName = env.SITE_NAME || "오늘의 온도";
  const homeUrl = `${siteUrl}/`;
  const canonicalUrl = `${siteUrl}${pagePath}`;
  const todayIso = toKstParts(Date.now()).isoDate;
  const shell = await loadShellData(env, db);
  const { publisher } = buildOrgAndPublisher(siteName, siteUrl);
  const title = buildComplexTitle(complex, siteName);
  const description = buildComplexDescription(complex);

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: "page-template-default page separate-containers",
    currentPath: pagePath,
    navCategories: shell.navCategories,
    availablePages: shell.availablePages,
    head: {
      title,
      description,
      canonicalUrl,
      ogType: "website",
      jsonLd: [
        {
          "@type": "WebPage",
          name: title,
          description,
          url: canonicalUrl,
          inLanguage: "ko-KR",
          dateModified: toW3c(complex.updatedAt),
          isPartOf: { "@type": "WebSite", name: siteName, url: homeUrl },
          publisher,
        },
        buildBreadcrumbs([
          ["홈", homeUrl],
          ["아파트 청약 일정", `${siteUrl}/housing-subscription-schedule/`],
          [complex.name, canonicalUrl],
        ]),
      ],
    },
    mainHtml: renderComplexMainHtml(complex, siteUrl, todayIso),
  });

  return htmlResponse(html, 200, method, {
    ...(url.search === "" ? { cacheControl: PUBLIC_CACHE_CONTROL } : {}),
  });
}

async function renderNotFound(
  env: Env,
  method: string,
  preloadedShell?: ShellData,
  db: ReadDb = getReadDb(env),
): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const shell = preloadedShell ?? (await loadShellData(env, db));
  const excl = unindexedSqlPlaceholders(1);
  const skip = excl.sql ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))` : "";
  const latest = await db
    .prepare(
      `SELECT ${POST_SUMMARY_COLUMNS} FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${skip} ORDER BY published_at DESC, id DESC LIMIT 1`,
    )
    .bind(...excl.binds)
    .first<PostRow>();

  const mainHtml = `<section class="no-results not-found">
<header class="page-header"><h1 class="page-title">페이지를 찾을 수 없습니다</h1></header>
<div class="page-content">
<p>주소를 확인하거나 찾으려는 단지명이나 주제를 검색해 보세요.</p>
</div>
${renderDiscoveryNav("", siteUrl, shell.pagesMap, latest, true)}
</section>`;

  const html = renderLayout({
    env,
    cssVersion: shell.cssVersion,
    bodyClass: "error404 separate-containers",
    currentPath: "/404/",
    navCategories: shell.navCategories,
    availablePages: shell.availablePages,
    head: {
      title: `페이지를 찾을 수 없습니다 - ${siteName}`,
      robots: "noindex,follow",
      includeHeadMeta: false,
    },
    mainHtml,
  });

  return htmlResponse(html, 404, method);
}

// --- RSS 2.0 & Sitemap XML -----------------------------------------------------------------------

function toRssDate(input: string): string {
  const ms = parseTimestampMs(input);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toUTCString();
}

async function renderRssFeed(
  env: Env,
  categorySlug: string | null,
  method: string,
): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const siteName = env.SITE_NAME || "오늘의 온도";
  const tagline = env.SITE_TAGLINE || "청약 일정과 대출 금리, 생활경제 소식을 정리합니다";
  const db = getReadDb(env);
  let posts: PostRow[] = [];
  let feedTitle = siteName;
  let feedLink = `${siteUrl}/`;
  let selfUrl = `${siteUrl}/feed/`;
  let feedDesc = tagline;

  if (categorySlug) {
    if (!isCategorySlug(categorySlug)) {
      return renderNotFound(env, method, undefined, db);
    }
    const meta = getCategoryMeta(categorySlug);
    if (!meta) {
      return renderNotFound(env, method, undefined, db);
    }
    feedTitle = `${meta.name} – ${siteName}`;
    feedLink = `${siteUrl}/category/${categorySlug}/`;
    selfUrl = `${feedLink}feed/`;
    feedDesc = meta.description || tagline;
    const res = await db
      .prepare(
        "SELECT * FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug = ?1 ORDER BY published_at DESC, id DESC LIMIT 20",
      )
      .bind(categorySlug)
      .all<PostRow>();
    posts = res.results;
  } else {
    const excl = unindexedSqlPlaceholders(1);
    const skip = excl.sql
      ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))`
      : "";
    const res = await db
      .prepare(
        `SELECT * FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${skip} ORDER BY published_at DESC, id DESC LIMIT 20`,
      )
      .bind(...excl.binds)
      .all<PostRow>();
    posts = res.results;
  }

  const lastBuild = posts[0] ? toRssDate(posts[0].modified_at) : new Date().toUTCString();
  const items = posts
    .map((p) => {
      const link = postPermalink(siteUrl, p.slug);
      const titlePlain = plainText(p.title);
      const desc =
        p.excerpt.trim() !== ""
          ? plainText(p.excerpt)
          : trimWords(stripTags(p.content_html), 40, "…");
      const content = renderFeedItemContent(p, siteUrl).replaceAll("]]>", "]]]]><![CDATA[>");
      const catMeta = getCategoryMeta(p.category_slug);
      const catEl = catMeta ? `<category><![CDATA[${catMeta.name}]]></category>` : "";
      return `<item>
<title>${escapeXml(titlePlain)}</title>
<link>${escapeXml(link)}</link>
<guid isPermaLink="true">${escapeXml(link)}</guid>
<pubDate>${escapeXml(toRssDate(p.published_at))}</pubDate>
${catEl}
<description><![CDATA[${desc.replaceAll("]]>", "]]]]><![CDATA[>")}]]></description>
<content:encoded><![CDATA[${content}]]></content:encoded>
</item>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${escapeXml(feedTitle)}</title>
<atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>
<link>${escapeXml(feedLink)}</link>
<description>${escapeXml(feedDesc)}</description>
<lastBuildDate>${escapeXml(lastBuild)}</lastBuildDate>
<language>ko-KR</language>
${items}
</channel>
</rss>`;

  const headers = withBaseHeaders(
    new Headers({
      "Content-Type": "application/rss+xml; charset=utf-8",
      ...(categorySlug === null
        ? { "Cache-Control": FEED_CACHE_CONTROL }
        : { "Cache-Control": "public, max-age=300" }),
    }),
  );
  return new Response(method === "HEAD" ? null : xml, { status: 200, headers });
}

async function renderSitemap(env: Env, method: string): Promise<Response> {
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const homeUrl = `${siteUrl}/`;
  const db = getReadDb(env);
  const [blocks, pagesMap, hubCounts, complexes] = await Promise.all([
    loadAllDataBlocks(db),
    loadPublishedPages(db),
    loadHubCounts(db),
    loadComplexCatalog(db),
  ]);

  const excl = unindexedSqlPlaceholders(1);
  const skip = excl.sql ? ` AND (category_slug IS NULL OR category_slug NOT IN (${excl.sql}))` : "";

  const [postsRes, latestPostRow, catLastmodRes] = await Promise.all([
    db
      .prepare(
        `SELECT slug, modified_at FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${skip} ORDER BY modified_at DESC`,
      )
      .bind(...excl.binds)
      .all<{ slug: string; modified_at: string }>(),
    db
      .prepare(
        `SELECT modified_at FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0${skip} ORDER BY modified_at DESC LIMIT 1`,
      )
      .bind(...excl.binds)
      .first<{ modified_at: string }>(),
    db
      .prepare(
        "SELECT category_slug, MAX(modified_at) AS lastmod FROM posts WHERE post_type = 'post' AND status = 'publish' AND is_password_protected = 0 AND category_slug IS NOT NULL GROUP BY category_slug",
      )
      .all<{ category_slug: string; lastmod: string }>(),
  ]);

  const entries: Array<{ loc: string; lastmod?: string }> = [];

  // 1. Homepage (with housing-schedule changed_at when fresher)
  let homeLastmodMs = latestPostRow ? parseTimestampMs(latestPostRow.modified_at) : 0;
  const schedBlock = blocks.get("housing-schedule");
  if (
    schedBlock &&
    blogCurrentScheduleLead(schedBlock) !== null &&
    pagesMap.has("housing-subscription-schedule") &&
    schedBlock.changed_at * 1000 > homeLastmodMs
  ) {
    homeLastmodMs = schedBlock.changed_at * 1000;
  }
  entries.push({
    loc: homeUrl,
    ...(homeLastmodMs > 0 ? { lastmod: toW3c(homeLastmodMs) } : {}),
  });

  // 2. Published pages (including embedded opendata block changed_at)
  for (const page of pagesMap.values()) {
    let modMs = parseTimestampMs(page.modified_at);
    for (const name of blogPageDataBlocks(page.content_html)) {
      const b = blocks.get(name);
      if (b && b.changed_at * 1000 > modMs) {
        modMs = b.changed_at * 1000;
      }
    }
    entries.push({
      loc: `${siteUrl}/${encodeSlugPath(page.slug)}/`,
      ...(Number.isFinite(modMs) && modMs > 0 ? { lastmod: toW3c(modMs) } : {}),
    });
  }

  // 3. Indexable posts ordered by modified_at DESC
  for (const p of postsRes.results) {
    entries.push({
      loc: postPermalink(siteUrl, p.slug),
      lastmod: toW3c(p.modified_at),
    });
  }

  // 4. Listed categories with posts
  const unlisted = new Set<string>(unlistedCategories());
  for (const row of catLastmodRes.results) {
    if (unlisted.has(row.category_slug)) continue;
    const meta = getCategoryMeta(row.category_slug);
    if (!meta || !meta.indexed || !meta.listed) continue;
    entries.push({
      loc: `${siteUrl}/category/${row.category_slug}/`,
      lastmod: toW3c(row.lastmod),
    });
  }

  // 5. Hub tags (>= BLOG_HUB_MIN_POSTS indexable posts)
  const hubIds = Array.from(hubCounts.keys());
  if (hubIds.length > 0) {
    const hubPlaceholders = hubIds.map((_, i) => `?${i + 1}`).join(", ");
    const skipHub = excl.sql
      ? ` AND (p.category_slug IS NULL OR p.category_slug NOT IN (${excl.binds.map((_, i) => `?${hubIds.length + 1 + i}`).join(", ")}))`
      : "";
    const tagRows = await db
      .prepare(
        `SELECT t.slug AS slug, MAX(p.modified_at) AS lastmod FROM tags t JOIN post_tags pt ON pt.tag_id = t.id JOIN posts p ON p.id = pt.post_id WHERE t.id IN (${hubPlaceholders}) AND p.post_type = 'post' AND p.status = 'publish' AND p.is_password_protected = 0${skipHub} GROUP BY t.id, t.slug`,
      )
      .bind(...hubIds, ...excl.binds)
      .all<{ slug: string; lastmod: string }>();
    for (const t of tagRows.results) {
      entries.push({
        loc: `${siteUrl}/tag/${encodeSlugPath(t.slug)}/`,
        lastmod: toW3c(t.lastmod),
      });
    }
  }

  // 6. Permanent apartment complex landing pages
  for (const complex of complexes) {
    entries.push({
      loc: `${siteUrl}${complexPagePath(complex.key)}`,
      lastmod: toW3c(complex.updatedAt),
    });
  }

  const urlsXml = entries
    .map(
      (e) =>
        `<url><loc>${escapeXml(e.loc)}</loc>${e.lastmod ? `<lastmod>${escapeXml(e.lastmod)}</lastmod>` : ""}</url>`,
    )
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urlsXml}
</urlset>`;

  const headers = withBaseHeaders(
    new Headers({
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": SITEMAP_CACHE_CONTROL,
    }),
  );
  return new Response(method === "HEAD" ? null : xml, { status: 200, headers });
}

// --- Media & static asset handlers ---------------------------------------------------------------

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeMediaKey(key: string): boolean {
  if (!key.startsWith("wp-content/uploads/")) return false;
  if (key.includes("\\") || hasControlChars(key)) return false;
  const segments = key.split("/");
  if (segments.some((s) => s === "..")) return false;
  return true;
}

async function handleMedia(request: Request, env: Env, pathname: string): Promise<Response> {
  const rawKey = pathname.replace(/^\/+/, "");
  const rawSegments = rawKey.split("/");
  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    const decoded = safeDecodeSegment(seg);
    if (
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChars(decoded)
    ) {
      return plainResponse("Bad Request\n", 400, "no-store", request.method);
    }
    decodedSegments.push(decoded);
  }
  const decodedKey = decodedSegments.join("/");
  if (!isSafeMediaKey(rawKey) || !isSafeMediaKey(decodedKey)) {
    return plainResponse("Bad Request\n", 400, "no-store", request.method);
  }

  const method = request.method.toUpperCase();
  const obj =
    method === "HEAD"
      ? ((await env.MEDIA.head(rawKey)) ??
        (decodedKey !== rawKey ? await env.MEDIA.head(decodedKey) : null))
      : ((await env.MEDIA.get(rawKey)) ??
        (decodedKey !== rawKey ? await env.MEDIA.get(decodedKey) : null));
  if (!obj) {
    return plainResponse("Not Found\n", 404, "no-store", method);
  }
  const etag = obj.httpEtag;
  if (etagMatches(request.headers.get("If-None-Match"), etag)) {
    const headers = withBaseHeaders(
      new Headers({
        ETag: etag,
        "Cache-Control": MEDIA_CACHE_CONTROL,
      }),
    );
    return new Response(null, { status: 304, headers });
  }
  const contentType =
    obj.httpMetadata?.contentType ??
    (rawKey.endsWith(".webp")
      ? "image/webp"
      : rawKey.endsWith(".png")
        ? "image/png"
        : rawKey.endsWith(".jpg") || rawKey.endsWith(".jpeg")
          ? "image/jpeg"
          : rawKey.endsWith(".svg")
            ? "image/svg+xml"
            : "application/octet-stream");
  const headers = withBaseHeaders(
    new Headers({
      "Content-Type": contentType,
      "Cache-Control": MEDIA_CACHE_CONTROL,
      ETag: etag,
    }),
  );
  if (typeof obj.size === "number") {
    headers.set("Content-Length", String(obj.size));
  }
  if (method === "HEAD" || !("body" in obj) || !(obj.body instanceof ReadableStream)) {
    return new Response(null, { status: 200, headers });
  }
  return new Response(obj.body, { status: 200, headers });
}

async function handleMagazineCss(request: Request, env: Env): Promise<Response> {
  const cached = await getMagazineCss(env);
  if (!cached) {
    return plainResponse("Not Found\n", 404, "no-store", request.method);
  }
  if (etagMatches(request.headers.get("If-None-Match"), cached.etag)) {
    return new Response(null, {
      status: 304,
      headers: withBaseHeaders(
        new Headers({
          ETag: cached.etag,
          "Cache-Control": CSS_CACHE_CONTROL,
        }),
      ),
    });
  }
  return new Response(request.method === "HEAD" ? null : cached.css, {
    status: 200,
    headers: withBaseHeaders(
      new Headers({
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": CSS_CACHE_CONTROL,
        ETag: cached.etag,
      }),
    ),
  });
}

// --- Main public router --------------------------------------------------------------------------

async function routeInner(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname;
  const host = url.hostname.toLowerCase();

  // 1. Apex host handling (jclee.me)
  if (host === "jclee.me") {
    if (method === "GET" || method === "HEAD") {
      if (path === "/ads.txt") {
        return plainResponse(getAdsTxtBody(env), 200, SPECIAL_TXT_CACHE_CONTROL, method);
      }
      if (isIndexNowKeyCandidatePath(path)) {
        const indexNowKey = await getIndexNowKey(env);
        if (indexNowKey !== "" && path === `/${indexNowKey}.txt`) {
          return plainResponse(indexNowKey, 200, SPECIAL_TXT_CACHE_CONTROL, method);
        }
      }
    }
    const target = `https://blog.jclee.me${path.startsWith("/") ? path : "/"}${url.search}`;
    return canonicalRedirect(target);
  }

  // 2. Security denials (403)
  if (isSecurityBlockedPath(path)) {
    return plainResponse("Forbidden\n", 403, "no-store", method);
  }

  // 3. Contact POST
  if (method === "POST" && (path === "/contact" || path === "/contact/")) {
    return handleContactPost(request, env, ctx);
  }

  if (method !== "GET" && method !== "HEAD") {
    return plainResponse("Method Not Allowed\n", 405, "no-store", method, {
      Allow: path === "/contact" || path === "/contact/" ? "GET, HEAD, POST" : "GET, HEAD",
    });
  }

  // 4. Special static/verification endpoints
  if (path === "/ads.txt") {
    return plainResponse(getAdsTxtBody(env), 200, SPECIAL_TXT_CACHE_CONTROL, method);
  }
  if (isIndexNowKeyCandidatePath(path)) {
    const indexNowKey = await getIndexNowKey(env);
    if (indexNowKey !== "" && path === `/${indexNowKey}.txt`) {
      return plainResponse(indexNowKey, 200, SPECIAL_TXT_CACHE_CONTROL, method);
    }
  }
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  if (path === "/robots.txt") {
    const body = `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /wp-admin/\nDisallow: /*?s=\n\nSitemap: ${siteUrl}/wp-sitemap.xml\n`;
    return plainResponse(body, 200, ROBOTS_CACHE_CONTROL, method);
  }
  if (path === "/favicon.svg") {
    return new Response(method === "HEAD" ? null : BM_ICON_SVG, {
      status: 200,
      headers: withBaseHeaders(
        new Headers({
          "Content-Type": "image/svg+xml",
          "Cache-Control": ICON_CACHE_CONTROL,
        }),
      ),
    });
  }
  if (path === "/favicon.ico" || path === "/apple-touch-icon.png") {
    return new Response(method === "HEAD" ? null : getIconPngBytes(), {
      status: 200,
      headers: withBaseHeaders(
        new Headers({
          "Content-Type": "image/png",
          "Cache-Control": ICON_CACHE_CONTROL,
        }),
      ),
    });
  }
  if (path === "/wp-content/mu-plugins/blog-magazine.css") {
    return handleMagazineCss(request, env);
  }
  if (path.startsWith("/wp-content/uploads/")) {
    return handleMedia(request, env, path);
  }

  // 5. Permanent removals (410 Gone)
  if (
    path === "/news-sitemap.xml" ||
    /^\/wp-sitemap-(?:users|posts-[a-z0-9_-]+|taxonomies-[a-z0-9_-]+)-\d+\.xml$/.test(path)
  ) {
    return goneResponse(method);
  }

  // 6. Author redirects
  if (path.startsWith("/author/") || path === "/author" || url.searchParams.has("author")) {
    return canonicalRedirect(`${siteUrl}/`);
  }

  // 7. Sitemaps & main feed
  if (path === "/wp-sitemap.xml" || path === "/sitemap.xml") {
    return renderSitemap(env, method);
  }
  if (path === "/feed") {
    return canonicalRedirect(`${siteUrl}/feed/`);
  }
  if (path === "/feed/") {
    return renderRssFeed(env, null, method);
  }

  // 8. Search (?s=...)
  if (url.searchParams.has("s")) {
    const pageMatch = /^\/page\/([^/]+)\/?$/.exec(path);
    const page = pageMatch
      ? (isValidPageNum(pageMatch[1]) ?? 1)
      : (isValidPageNum(url.searchParams.get("paged") ?? undefined) ?? 1);
    return renderSearch(env, url.searchParams.get("s") ?? "", page, method);
  }

  const hasSearchQuery = url.search !== "";

  // 9. Home & pagination
  if (path === "/") {
    return renderHome(env, 1, method, hasSearchQuery);
  }
  const homePageMatch = /^\/page\/([^/]+)\/?$/.exec(path);
  if (homePageMatch) {
    const page = isValidPageNum(homePageMatch[1]);
    if (page === null) return renderNotFound(env, method);
    if (page === 1) {
      return canonicalRedirect(`${siteUrl}/`);
    }
    if (!path.endsWith("/")) {
      return canonicalRedirect(`${siteUrl}/page/${page}/${url.search}`);
    }
    return renderHome(env, page, method, hasSearchQuery);
  }

  // 10. Category archives & feeds
  const catFeedMatch = /^\/category\/([^/]+)\/feed\/?$/.exec(path);
  if (catFeedMatch && catFeedMatch[1]) {
    const catSlug = safeDecodeSegment(catFeedMatch[1]);
    if (!path.endsWith("/") && isCategorySlug(catSlug)) {
      return canonicalRedirect(`${siteUrl}/category/${catSlug}/feed/`);
    }
    return renderRssFeed(env, catSlug, method);
  }
  const catPageMatch = /^\/category\/([^/]+)\/page\/([^/]+)\/?$/.exec(path);
  if (catPageMatch && catPageMatch[1]) {
    const catSlug = safeDecodeSegment(catPageMatch[1]);
    const page = isValidPageNum(catPageMatch[2]);
    if (page === null) return renderNotFound(env, method);
    if (!path.endsWith("/") && isCategorySlug(catSlug)) {
      return canonicalRedirect(`${siteUrl}/category/${catSlug}/page/${page}/${url.search}`);
    }
    return renderCategory(env, catSlug, page, method, hasSearchQuery);
  }
  const catMatch = /^\/category\/([^/]+)\/?$/.exec(path);
  if (catMatch && catMatch[1]) {
    const catSlug = safeDecodeSegment(catMatch[1]);
    if (!path.endsWith("/") && isCategorySlug(catSlug)) {
      return canonicalRedirect(`${siteUrl}/category/${catSlug}/${url.search}`);
    }
    return renderCategory(env, catSlug, 1, method, hasSearchQuery);
  }

  // 11. Tag archives
  const tagPageMatch = /^\/tag\/([^/]+)\/page\/([^/]+)\/?$/.exec(path);
  if (tagPageMatch && tagPageMatch[1]) {
    const page = isValidPageNum(tagPageMatch[2]);
    if (page === null) return renderNotFound(env, method);
    if (!path.endsWith("/")) {
      const db = getReadDb(env);
      const tag = await db
        .prepare("SELECT slug FROM tags WHERE slug = ?1 LIMIT 1")
        .bind(safeDecodeSegment(tagPageMatch[1]))
        .first<{ slug: string }>();
      if (!tag) return renderNotFound(env, method, undefined, db);
      return canonicalRedirect(
        `${siteUrl}/tag/${encodeSlugPath(tag.slug)}/page/${page}/${url.search}`,
      );
    }
    return renderTag(env, tagPageMatch[1], page, method, hasSearchQuery);
  }
  const tagMatch = /^\/tag\/([^/]+)\/?$/.exec(path);
  if (tagMatch && tagMatch[1]) {
    if (!path.endsWith("/")) {
      const db = getReadDb(env);
      const tag = await db
        .prepare("SELECT slug FROM tags WHERE slug = ?1 LIMIT 1")
        .bind(safeDecodeSegment(tagMatch[1]))
        .first<{ slug: string }>();
      if (!tag) return renderNotFound(env, method, undefined, db);
      return canonicalRedirect(`${siteUrl}/tag/${encodeSlugPath(tag.slug)}/${url.search}`);
    }
    return renderTag(env, tagMatch[1], 1, method, hasSearchQuery);
  }

  // 11b. Apartment complex detail pages (/housing/<key>/)
  const housingMatch = /^\/housing\/([^/]+)\/?$/.exec(path);
  if (housingMatch && housingMatch[1]) {
    return renderComplexPage(env, housingMatch[1], url, method, !path.endsWith("/"));
  }

  // 12. Single-segment post/page slug (or 410 Gone for retired posts)
  const slugMatch = /^\/([^/]+)\/?$/.exec(path);
  if (slugMatch && slugMatch[1]) {
    const rawSlug = slugMatch[1];
    const response = await renderPostOrPage(env, rawSlug, url, method, !path.endsWith("/"));
    if (response.status === 404 && url.search === "") {
      const decoded = safeDecodeSegment(rawSlug);
      const retired = await getReadDb(env)
        .prepare(
          "SELECT 1 AS found FROM posts WHERE post_type = 'post' AND slug = ?1 AND status IN ('draft', 'trash') LIMIT 1",
        )
        .bind(decoded)
        .first<{ found: number }>();
      if (retired) {
        return goneResponse(method);
      }
    }
    return response;
  }

  return renderNotFound(env, method);
}

export async function handlePublicRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const method = request.method.toUpperCase();
  const isAnon = !request.headers.get("Authorization") && !request.headers.get("Cookie");
  const cache = getDefaultCache();
  const reqUrl = new URL(request.url);
  const useEdgeCache =
    cache !== null &&
    env.STAGING_MODE !== "true" &&
    (method === "GET" || method === "HEAD") &&
    reqUrl.search === "" &&
    isAnon;

  const cacheKey = useEdgeCache ? new Request(request.url, { method: "GET" }) : null;
  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const etag = hit.headers.get("ETag");
      if (etag && etagMatches(request.headers.get("If-None-Match"), etag)) {
        const headers = withBaseHeaders(new Headers({ ETag: etag }));
        const cc = hit.headers.get("Cache-Control");
        if (cc) headers.set("Cache-Control", cc);
        return new Response(null, { status: 304, headers });
      }
      return method === "HEAD"
        ? new Response(null, { status: hit.status, headers: hit.headers })
        : hit;
    }
  }

  const response = await routeInner(request, env, ctx);
  if (cache && cacheKey && method === "GET" && isEdgeCacheableResponse(response)) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}
