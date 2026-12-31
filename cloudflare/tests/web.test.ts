import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env, OpenDataBlockRow, PostRow, TagRow } from "../src/types";
import {
  BLOG_CACHEABLE_PAGES,
  BLOG_CATEGORIES,
  BLOG_HUB_MIN_POSTS,
  unindexedCategories,
  unlistedCategories,
} from "../src/web/categories";
import { formatKstDate, kstMondayOfWeek, truncateWidth } from "../src/web/escape";
import { blogFinanceIntent, blogIsIpoText } from "../src/web/intent";
import {
  bmArticleSources,
  bmCover,
  bmFollowupContent,
  bmToc,
  renderReadTime,
} from "../src/web/render-article";
import { PUBLIC_CACHE_CONTROL, handlePublicRequest } from "../src/web/routes";
import {
  blogArticleScheduleNotices,
  blogCurrentScheduleLead,
  blogDataComplexIndex,
  blogDataComplexResults,
  blogDataNoticeLinks,
  blogDataSearchRegion,
  blogDataSearchTool,
  blogHomeScheduleNotices,
  expandBlogDataShortcodes,
  renderCalculator,
} from "../src/web/tools";

const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../migrations/0001_initial.sql"), "utf8");
const FINANCE_INTENT_CASES = JSON.parse(
  readFileSync(join(import.meta.dir, "./fixtures/finance-intent.json"), "utf8"),
) as Record<string, "score" | "schedule" | "loan" | null>;

// Minimal D1 adapter backed by bun:sqlite
class MockD1PreparedStatement {
  readonly #db: Database;
  readonly #sql: string;
  #params: unknown[];

  constructor(db: Database, sql: string, params: unknown[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): MockD1PreparedStatement {
    return new MockD1PreparedStatement(this.#db, this.#sql, values);
  }

  // Convert numbered SQLite ?1..?N to ordered params as bun:sqlite supports ?1 natively.
  async first<T = unknown>(): Promise<T | null> {
    const stmt = this.#db.query(this.#sql);
    const row = stmt.get(...(this.#params as never[])) as T | null | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{
    results: T[];
    success: true;
    meta: Record<string, unknown>;
  }> {
    const stmt = this.#db.query(this.#sql);
    const results = stmt.all(...(this.#params as never[])) as T[];
    return { results, success: true, meta: {} };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const stmt = this.#db.prepare(this.#sql);
    const res = stmt.run(...(this.#params as never[]));
    return {
      success: true,
      meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) },
    };
  }
}

function createMockD1(): { d1: D1Database; db: Database } {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  const d1 = {
    prepare(sql: string) {
      return new MockD1PreparedStatement(db, sql);
    },
    async batch(stmts: MockD1PreparedStatement[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
  return { d1, db };
}

interface StoredObject {
  readonly data: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
}

function createMockR2(): {
  r2: R2Bucket;
  store: Map<string, StoredObject>;
  calls: { get: number; head: number };
} {
  const store = new Map<string, StoredObject>();
  const calls = { get: 0, head: 0 };
  const r2 = {
    async head(key: string) {
      calls.head += 1;
      const obj = store.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.data.byteLength,
        httpEtag: `"${obj.etag}"`,
        httpMetadata: { contentType: obj.contentType },
      };
    },
    async get(key: string) {
      calls.get += 1;
      const obj = store.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.data.byteLength,
        httpEtag: `"${obj.etag}"`,
        httpMetadata: { contentType: obj.contentType },
        body: new Blob([obj.data as unknown as BlobPart]).stream(),
        async text() {
          return new TextDecoder().decode(obj.data);
        },
        async arrayBuffer() {
          return obj.data.buffer.slice(
            obj.data.byteOffset,
            obj.data.byteOffset + obj.data.byteLength,
          );
        },
      };
    },
    async put(
      key: string,
      value: string | Uint8Array,
      options?: { httpMetadata?: { contentType?: string } },
    ) {
      const data = typeof value === "string" ? new TextEncoder().encode(value) : value;
      store.set(key, {
        data,
        contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
        etag: `etag-${key}-${data.byteLength}`,
      });
    },
  } as unknown as R2Bucket;
  return { r2, store, calls };
}

function createMockEnv(overrides: Partial<Env> = {}): {
  env: Env;
  db: Database;
  store: Map<string, StoredObject>;
  r2Calls: { get: number; head: number };
  ctx: ExecutionContext;
  waitPromises: Promise<unknown>[];
} {
  const { d1, db } = createMockD1();
  const { r2, store, calls: r2Calls } = createMockR2();
  const waitPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waitPromises.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  store.set("assets/blog-magazine.css", {
    data: new TextEncoder().encode("body{background:#faf6ef;}"),
    contentType: "text/css; charset=utf-8",
    etag: "css-1",
  });
  const env: Env = {
    DB: d1,
    MEDIA: r2,
    IMAGES: {} as ImagesBinding,
    WRITER_LOCK: {} as DurableObjectNamespace,
    DAILY_WORKFLOW: {} as Workflow,
    VISITORS_WORKFLOW: {} as Workflow,
    SITE_URL: "https://blog.jclee.me",
    SITE_NAME: "오늘의 온도",
    SITE_TAGLINE: "청약 일정과 대출 금리, 생활경제 소식을 정리합니다",
    GA4_MEASUREMENT_ID: "G-TEST1234",
    GA4_PROPERTY_ID: "properties/1",
    GSC_PROPERTY_ID: "https://blog.jclee.me/",
    ADSENSE_CLIENT: "ca-pub-9262018159348215",
    NAVER_VERIFICATION: "naver-verify-token",
    STAGING_MODE: "false",
    FEED_TOPICS: "true",
    GOOGLE_NEWS_FALLBACK: "false",
    MAX_NEW_ARTICLES: "1",
    TOPIC_PRIORITY: "economy",
    TOPIC_EXCLUDE: "entertainment,sports,tech,life",
    TOPIC_REQUIRE_LASTING: "true",
    PUBLISH_PERIOD: "day",
    MIN_ARTICLE_CHARS: "1800",
    IMAGE_MODEL: "test-img",
    LLM_BASE_URL: "https://example.invalid/v1",
    LLM_MODEL: "test-llm",
    LLM_FALLBACK_MODEL: "",
    DEEP_RESEARCH_MODELS: "",
    LLM_TIMEOUT_MS: "10000",
    LLM_STRICT_JSON: "true",
    DATA_GO_KR_BASE_URL: "https://apis.data.go.kr",
    ODCLOUD_BASE_URL: "https://api.odcloud.kr/api",
    TRENDS_RSS_URL: "https://trends.google.com/trending/rss?geo=KR",
    GOOGLE_NEWS_BASE_URL: "https://news.google.com",
    SLACK_API_URL: "https://slack.com/api",
    ...overrides,
  };
  return { env, db, store, r2Calls, ctx, waitPromises };
}

function makePostRow(overrides: Partial<PostRow> = {}): PostRow {
  return {
    id: 1,
    slug: "test-post",
    post_type: "post",
    status: "publish",
    title: "테스트 기사 제목",
    excerpt: "요약 문장입니다.",
    content_html: "<p>본문 내용입니다.</p>",
    category_slug: "economy",
    featured_media_id: null,
    comment_status: "closed",
    is_managed: 0,
    is_password_protected: 0,
    published_at: "2026-12-20T01:00:00Z",
    modified_at: "2026-12-20T01:00:00Z",
    ...overrides,
  };
}

function seedBasePages(db: Database): void {
  const insert = db.prepare(
    `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, is_managed, published_at, modified_at)
     VALUES (?1, 'page', 'publish', ?2, '', ?3, 1, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
  );
  insert.run("about", "소개", "<p>소개 페이지입니다.</p>");
  insert.run("subscribe", "구독", "<p>구독 안내입니다.</p>");
  insert.run("contact", "문의", "<p>문의 안내입니다.</p>");
  insert.run("privacy-policy", "개인정보처리방침", "<p>방침입니다.</p>");
  insert.run(
    "housing-subscription-schedule",
    "아파트 청약 일정",
    '[blog_data name="housing-schedule"]<p>청약 일정 설명</p>',
  );
  insert.run(
    "housing-subscription-score",
    "청약 가점 계산기",
    '[blog_data name="housing-scores"]<p>청약 가점 설명</p>',
  );
  insert.run(
    "loan-calculator",
    "대출 이자 계산기",
    '[blog_data name="loan-didimdol"][blog_data name="loan-jeonse"]<p>대출 설명</p>',
  );
}

describe("intent classifier parity", () => {
  test("passes every case in fixtures/finance-intent.json", () => {
    const entries = Object.entries(FINANCE_INTENT_CASES);
    expect(entries.length).toBeGreaterThan(20);
    for (const [text, expected] of entries) {
      expect(blogFinanceIntent(text)).toBe(expected);
    }
  });

  test("blogIsIpoText identifies IPO / 공모주 terms", () => {
    expect(blogIsIpoText("공모주 청약 일정")).toBe(true);
    expect(blogIsIpoText("IPO 흥행")).toBe(true);
    expect(blogIsIpoText("청약 증거금 10조")).toBe(true);
    expect(blogIsIpoText("아파트 특별공급 접수")).toBe(false);
  });
});

describe("categories parity", () => {
  test("has all 11 categories matching blog-hardening.php", () => {
    expect(Object.keys(BLOG_CATEGORIES)).toEqual([
      "developer-tools",
      "server-operation",
      "automation",
      "trends",
      "entertainment",
      "sports",
      "economy",
      "society",
      "tech",
      "life",
      "digest",
    ]);
    expect(BLOG_HUB_MIN_POSTS).toBe(5);
    expect(unindexedCategories()).toEqual([
      "trends",
      "entertainment",
      "sports",
      "tech",
      "life",
      "digest",
    ]);
    expect(unlistedCategories()).toEqual([
      "automation",
      "trends",
      "entertainment",
      "sports",
      "tech",
      "life",
      "digest",
    ]);
    expect(BLOG_CACHEABLE_PAGES).toContain("loan-calculator");
    expect(BLOG_CACHEABLE_PAGES).not.toContain("contact");
  });
});

describe("article rendering helpers", () => {
  test("bmArticleSources adds publisher prefix and single-source note", () => {
    const single =
      '<p>본문</p><h2>참고 자료</h2><ul><li><a href="https://biz.chosun.com/real_estate/1">조선비즈 기사</a></li></ul>';
    const out = bmArticleSources(single, "https://blog.jclee.me/sample/");
    expect(out).toContain('class="bm-source-note"');
    expect(out).toContain("조선비즈 원문 한 건을 바탕으로 정리했습니다.");
    expect(out).toContain("<strong>조선비즈</strong> · 조선비즈 기사");
    expect(out).toContain('id="bm-article-sources"');

    const multi =
      '<h2>참고 자료</h2><ul><li><a href="https://www.yna.co.kr/view/1">기사1</a></li><li><a href="https://www.mohw.go.kr/board/1">보도자료</a></li></ul>';
    const multiOut = bmArticleSources(multi, "https://blog.jclee.me/sample/");
    expect(multiOut).not.toContain("bm-source-note");
    expect(multiOut).toContain("<strong>연합뉴스</strong>");
    expect(multiOut).toContain("<strong>보건복지부</strong>");
  });

  test("bmToc creates TOC for >=4 H2 headings excluding 참고 자료", () => {
    const four =
      '<div class="bm-keypoints"><ul><li>요약</li></ul></div>' +
      "<h2>배경</h2><p>a</p><h2>주요 변화</h2><p>b</p><h2>신청 방법</h2><p>c</p><h2>유의사항</h2><p>d</p><h2>참고 자료</h2><ul></ul>";
    const out = bmToc(four);
    expect(out).toContain('class="bm-toc"');
    expect(out).toContain('id="section-1"');
    expect(out).toContain('id="section-4"');
    expect(out).not.toContain('id="section-5"');

    const three =
      "<p>도입</p><h2>배경</h2><p>a</p><h2>변화</h2><p>b</p><h2>정리</h2><p>c</p><h2>참고 자료</h2><ul></ul>";
    expect(bmToc(three)).not.toContain('class="bm-toc"');
  });

  test("bmFollowupContent links matching 48h follow-up with new numeric detail and rejects mismatches", () => {
    const sharedTags: TagRow[] = [
      { id: 1, slug: "retirement-age", name: "정년 연장" },
      { id: 2, slug: "pension", name: "국민연금" },
    ];
    const prior = makePostRow({
      id: 10,
      slug: "prior-retirement",
      title: "정년 연장 논의 본격화",
      excerpt: "정년 연장 방안이 국민연금 개편과 함께 검토됩니다.",
      content_html: "<p>기존 안은 63세 기준입니다.</p><h2>참고 자료</h2><ul></ul>",
      published_at: "2026-12-20T01:00:00Z",
    });
    const followup = makePostRow({
      id: 11,
      slug: "followup-retirement",
      title: "정년 연장 65세 단계 시행안 제시",
      excerpt: "정년 연장을 국민연금 수급 연령과 맞춰 65세로 올리는 방안이 나왔습니다.",
      content_html:
        '<div class="bm-keypoints"><ul><li>단계적으로 65세 적용</li></ul></div>' +
        '<p>정부는 <a href="https://www.korea.kr/news/policy/1">2028년 65세 단계 적용</a> 방안을 제시했다.</p>' +
        '<h2>참고 자료</h2><ul><li><a href="https://www.korea.kr/news/policy/1">정책브리핑 원문</a></li></ul>',
      published_at: "2026-12-21T01:00:00Z",
    });
    const nowMs = Date.parse("2026-12-22T00:00:00Z");

    const banner = bmFollowupContent(
      { post: followup, tags: sharedTags },
      [{ post: prior, tags: sharedTags }],
      "https://blog.jclee.me",
      nowMs,
    );
    expect(banner).toContain('class="bm-followup"');
    expect(banner).toContain("이전 기사");
    expect(banner).toContain("https://blog.jclee.me/prior-retirement/");
    expect(banner).toContain("https://www.korea.kr/news/policy/1");

    // Reverse banner on prior article
    const reverseBanner = bmFollowupContent(
      { post: prior, tags: sharedTags },
      [{ post: followup, tags: sharedTags }],
      "https://blog.jclee.me",
      nowMs,
    );
    expect(reverseBanner).toContain("이 기사의 후속 보도");
    expect(reverseBanner).toContain("https://blog.jclee.me/followup-retirement/");

    // Reject if missing second shared tag
    expect(
      bmFollowupContent(
        { post: followup, tags: [{ id: 1, slug: "retirement-age", name: "정년 연장" }] },
        [{ post: prior, tags: sharedTags }],
        "https://blog.jclee.me",
        nowMs,
      ),
    ).toBe("");

    // Reject if >48h apart
    const oldPrior = { ...prior, published_at: "2026-12-10T01:00:00Z" };
    expect(
      bmFollowupContent(
        { post: followup, tags: sharedTags },
        [{ post: oldPrior, tags: sharedTags }],
        "https://blog.jclee.me",
        nowMs,
      ),
    ).toBe("");

    // Reject if category is unindexed
    const unindexedFollowup = { ...followup, category_slug: "life" };
    expect(
      bmFollowupContent(
        { post: unindexedFollowup, tags: sharedTags },
        [{ post: prior, tags: sharedTags }],
        "https://blog.jclee.me",
        nowMs,
      ),
    ).toBe("");
  });

  test("bmCover renders deterministic SVG cover and LCP photo attributes", () => {
    const post = makePostRow({ slug: "sample-slug", title: "한강 자이 분양가 분석" });
    const svgCover = bmCover(post, "https://blog.jclee.me", null, true, "368px");
    expect(svgCover).toContain("bm-cover--");
    expect(svgCover).toContain("bm-cover__art");
    expect(svgCover).toContain("경제");

    const photoCover = bmCover(
      post,
      "https://blog.jclee.me",
      {
        id: 5,
        slug: "sample-img",
        r2_key: "wp-content/uploads/sample.webp",
        source_url: "https://blog.jclee.me/wp-content/uploads/sample.webp",
        mime_type: "image/webp",
        width: 1200,
        height: 675,
        alt_text: "샘플 이미지",
        caption: "설명 캡션",
        sizes_json: JSON.stringify([
          {
            file: "sample-768.webp",
            width: 768,
            height: 432,
            url: "https://blog.jclee.me/wp-content/uploads/sample-768.webp",
          },
        ]),
        created_at: "2026-12-20T00:00:00Z",
      },
      false,
      "720px",
      true,
    );
    expect(photoCover).toContain('fetchpriority="high"');
    expect(photoCover).toContain('loading="eager"');
    expect(photoCover).toContain("sample-768.webp 768w");
    expect(photoCover).toContain("<figcaption>설명 캡션</figcaption>");

    // Also supports WordPress-style size-name object map in sizes_json
    const objectMapCover = bmCover(
      post,
      "https://blog.jclee.me",
      {
        id: 6,
        slug: "sample-img-map",
        r2_key: "wp-content/uploads/sample.webp",
        source_url: "https://blog.jclee.me/wp-content/uploads/sample.webp",
        mime_type: "image/webp",
        width: 1200,
        height: 675,
        alt_text: "맵 이미지",
        caption: "",
        sizes_json: JSON.stringify({
          medium: {
            file: "sample-300.webp",
            width: 300,
            height: 169,
            url: "https://blog.jclee.me/wp-content/uploads/sample-300.webp",
          },
          large: {
            file: "sample-1024.webp",
            width: 1024,
            height: 576,
            url: "https://blog.jclee.me/wp-content/uploads/sample-1024.webp",
          },
        }),
        created_at: "2026-12-20T00:00:00Z",
      },
      true,
      "368px",
      false,
    );
    expect(objectMapCover).toContain("sample-300.webp 300w");
    expect(objectMapCover).toContain("sample-1024.webp 1024w");
    expect(objectMapCover).toContain("sample.webp 1200w");
  });

  test("renderReadTime shows updated time only when diff >= 600s", () => {
    const base = makePostRow({
      published_at: "2026-12-20T01:00:00Z",
      modified_at: "2026-12-20T01:05:00Z",
    });
    const nowMs = Date.parse("2026-12-24T00:00:00Z");
    expect(renderReadTime(base, nowMs)).not.toContain("bm-updated");
    const edited = { ...base, modified_at: "2026-12-20T02:30:00Z" };
    expect(renderReadTime(edited, nowMs)).toContain("bm-updated");
  });

  test("escape helpers handle KST dates and CJK width truncation", () => {
    expect(formatKstDate("2026-12-23T16:00:00Z")).toBe("2026년 12월 24일");
    expect(truncateWidth("가나다라마바사아자차", 10)).toBe("가나다라…");
    expect(kstMondayOfWeek("2026-12-24T00:00:00Z")).toBe("2026-12-21");
  });
});

describe("calculators and opendata blocks", () => {
  test("renderCalculator produces loan and score markup with JS and noscript", () => {
    const loan = renderCalculator(
      "loan",
      '<div id="loan-didimdol"></div><div id="loan-jeonse"></div>',
    );
    expect(loan).toContain('data-calc="loan"');
    expect(loan).toContain("bm-plan-bridge");
    expect(loan).toContain("#loan-didimdol");
    expect(loan).toContain("#loan-jeonse");
    expect(loan).toContain("blogPlanPrice");
    expect(loan).toContain("data-print-loan");
    expect(loan).toContain("<noscript>");

    const score = renderCalculator("score");
    expect(score).toContain('data-calc="score"');
    expect(score).toContain('name="homeless"');
    expect(score).toContain('name="spouse"');
    expect(score).toContain("scoreComparison");
  });

  test("schedule lead, home notices, complex index, cross-links, and search helpers", () => {
    const nowMs = Date.parse("2026-12-24T03:00:00Z"); // Thursday 2026-12-24 KST, Monday is 2026-12-21
    const nowSec = Math.floor(nowMs / 1000);
    const scheduleHtml =
      '<p data-week-start="2026-12-21">이번 주 서울 1곳 청약 접수</p>' +
      '<div class="bm-schedule-nav"></div>' +
      '<section data-schedule-week="this">' +
      '<article class="bm-apt" id="housing-week-2026-12-21-2026001-2026002" data-complex-key="2026001-2026002" data-complex-name="래미안 테스트자이" data-supply-region="서울" data-as-of="2026-12-24">' +
      '<h3><a href="https://www.applyhome.co.kr">래미안 테스트자이</a></h3>' +
      '<dl><div data-event-key="special" data-start="2026-12-25" data-end="2026-12-25"><dt>특별공급</dt><dd>12월 25일</dd></div>' +
      '<div data-event-key="winner" data-start="2026-12-30" data-end="2026-12-30"><dt>당첨자 발표</dt><dd>12월 30일</dd></div></dl>' +
      "</article></section>" +
      '<table data-schedule-results="closed"><tbody>' +
      '<tr id="housing-closed-2026001-2026002" data-complex-key="2026001-2026002" data-supply-region="서울"><td>래미안 테스트자이</td><td>10:1</td></tr>' +
      "</tbody></table>";
    const scoresHtml =
      '<table class="bm-cutoffs"><tbody>' +
      '<tr id="housing-scores-2026001-2026002" data-complex-key="2026001-2026002" data-complex-name="래미안 테스트자이"><td>래미안 테스트자이</td><td><span data-plan="84A" data-cutoff="62">62점</span></td></tr>' +
      "</tbody></table>";

    const schedBlock: OpenDataBlockRow = {
      name: "housing-schedule",
      html: scheduleHtml,
      complexes_json: JSON.stringify(blogDataComplexIndex(scheduleHtml)),
      checked_at: nowSec - 60,
      changed_at: nowSec - 60,
    };
    const scoreBlock: OpenDataBlockRow = {
      name: "housing-scores",
      html: scoresHtml,
      complexes_json: JSON.stringify(blogDataComplexIndex(scoresHtml)),
      checked_at: nowSec - 60,
      changed_at: nowSec - 60,
    };

    expect(blogCurrentScheduleLead(schedBlock, nowMs)).toBe("이번 주 서울 1곳 청약 접수");
    const homeNotices = blogHomeScheduleNotices(scheduleHtml, "2026-12-24");
    expect(homeNotices).toHaveLength(1);
    expect(homeNotices[0]?.label).toBe("특별공급");
    expect(homeNotices[0]?.from).toBe("2026-12-25");

    const articleNotices = blogArticleScheduleNotices(
      "래미안 테스트자이 분양가 공개",
      schedBlock,
      nowMs,
    );
    expect(articleNotices.length).toBeGreaterThanOrEqual(1);
    expect(articleNotices[0]?.[0]).toBe("#housing-week-2026-12-21-2026001-2026002");

    const pages = new Map<string, PostRow>([
      [
        "housing-subscription-schedule",
        makePostRow({
          id: 100,
          slug: "housing-subscription-schedule",
          post_type: "page",
          title: "아파트 청약 일정",
          content_html: '[blog_data name="housing-schedule"]',
        }),
      ],
      [
        "housing-subscription-score",
        makePostRow({
          id: 101,
          slug: "housing-subscription-score",
          post_type: "page",
          title: "청약 가점 계산기",
          content_html: '[blog_data name="housing-scores"]',
        }),
      ],
    ]);
    const blocks = new Map<string, OpenDataBlockRow>([
      ["housing-schedule", schedBlock],
      ["housing-scores", scoreBlock],
    ]);

    const crossLinked = blogDataNoticeLinks(
      "housing-schedule",
      scheduleHtml,
      "housing-subscription-schedule",
      "https://blog.jclee.me",
      scoreBlock,
      pages.get("housing-subscription-score"),
    );
    expect(crossLinked).toContain("#housing-scores-2026001-2026002");
    expect(crossLinked).toContain("당첨 가점 보기");

    const expanded = expandBlogDataShortcodes(
      '[blog_data name="housing-schedule"]',
      "housing-subscription-schedule",
      "오늘의 온도",
      "https://blog.jclee.me",
      blocks,
      pages,
    );
    expect(expanded).toContain("bm-schedule-filter");
    expect(expanded).toContain("PRODID:-//오늘의 온도//청약 일정//KO");
    expect(expanded).toContain(".ics");

    expect(blogDataSearchRegion("서울특별시청약일정")).toBe("서울");
    expect(blogDataSearchRegion("경기아파트청약일정")).toBe("경기");
    expect(blogDataSearchTool("대출이자계산기", pages)).toBeNull(); // loan page not seeded in map
    expect(blogDataSearchTool("청약가점계산기", pages)?.slug).toBe("housing-subscription-score");

    const complexHits = blogDataComplexResults("래미안", "https://blog.jclee.me", blocks, pages);
    expect(complexHits.some((h) => h.url.includes("#housing-week-"))).toBe(true);
    expect(complexHits.some((h) => h.url.includes("#housing-scores-"))).toBe(true);
  });
});

describe("public worker router", () => {
  test("apex host jclee.me serves /ads.txt & indexnow key and 301 redirects everything else", async () => {
    const { env, db, ctx } = createMockEnv();
    db.prepare("INSERT INTO kv_options (key, value_json, updated_at) VALUES (?1, ?2, ?3)").run(
      "indexnow_key",
      JSON.stringify("test-indexnow-key-value"),
      1700000000,
    );

    const ads = await handlePublicRequest(new Request("https://jclee.me/ads.txt"), env, ctx);
    expect(ads.status).toBe(200);
    expect(await ads.text()).toBe("google.com, pub-9262018159348215, DIRECT, f08c47fec0942fa0\n");

    const key = await handlePublicRequest(
      new Request("https://jclee.me/test-indexnow-key-value.txt"),
      env,
      ctx,
    );
    expect(key.status).toBe(200);
    expect(await key.text()).toBe("test-indexnow-key-value");

    const redir = await handlePublicRequest(new Request("https://jclee.me/about/?x=1"), env, ctx);
    expect(redir.status).toBe(301);
    expect(redir.headers.get("Location")).toBe("https://blog.jclee.me/about/?x=1");
  });

  test("security denials return 403 while /.well-known/ is allowed through", async () => {
    const { env, ctx } = createMockEnv();
    const blocked = [
      "/.env",
      "/.git/config",
      "/wp-config.php",
      "/wp-config-sample.php",
      "/wp-settings.php",
      "/wp-load.php",
      "/wp-blog-header.php",
      "/xmlrpc.php",
    ];
    for (const path of blocked) {
      const res = await handlePublicRequest(new Request(`https://blog.jclee.me${path}`), env, ctx);
      expect(res.status).toBe(403);
    }
    const wellKnown = await handlePublicRequest(
      new Request("https://blog.jclee.me/.well-known/acme-challenge/abc"),
      env,
      ctx,
    );
    expect(wellKnown.status).toBe(404);
  });

  test("410 Gone for /news-sitemap.xml, /wp-sitemap-users-1.xml, and retired slugs", async () => {
    const { env, db, ctx } = createMockEnv();
    db.prepare(
      "INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at) VALUES (?1, 'post', 'trash', '삭제글', '', '', 'economy', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')",
    ).run("retired-article");
    db.prepare(
      "INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at) VALUES (?1, 'post', 'draft', '초안글', '', '', 'economy', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')",
    ).run("draft-article");

    for (const p of [
      "/news-sitemap.xml",
      "/wp-sitemap-users-1.xml",
      "/retired-article/",
      "/draft-article",
    ]) {
      const res = await handlePublicRequest(new Request(`https://blog.jclee.me${p}`), env, ctx);
      expect(res.status).toBe(410);
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    }
    // Query string bypasses retired-slug 410 per blog-hardening.php
    const withQuery = await handlePublicRequest(
      new Request("https://blog.jclee.me/retired-article/?preview=1"),
      env,
      ctx,
    );
    expect(withQuery.status).toBe(404);
  });

  test("R2 media supports immutable caching, ETag 304, HEAD via head(), path validation, and 404", async () => {
    const { env, store, r2Calls, ctx } = createMockEnv();
    store.set("wp-content/uploads/2026/12/photo.webp", {
      data: new Uint8Array([82, 73, 70, 70]),
      contentType: "image/webp",
      etag: "img-abc",
    });

    const ok = await handlePublicRequest(
      new Request("https://blog.jclee.me/wp-content/uploads/2026/12/photo.webp"),
      env,
      ctx,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(ok.headers.get("Content-Type")).toBe("image/webp");
    const etag = ok.headers.get("ETag") ?? "";
    expect(etag).toBe('"img-abc"');

    const notMod = await handlePublicRequest(
      new Request("https://blog.jclee.me/wp-content/uploads/2026/12/photo.webp", {
        headers: { "If-None-Match": etag },
      }),
      env,
      ctx,
    );
    expect(notMod.status).toBe(304);

    const getBeforeHead = r2Calls.get;
    const head = await handlePublicRequest(
      new Request("https://blog.jclee.me/wp-content/uploads/2026/12/photo.webp", {
        method: "HEAD",
      }),
      env,
      ctx,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(r2Calls.head).toBeGreaterThanOrEqual(1);
    expect(r2Calls.get).toBe(getBeforeHead);

    // Reject encoded traversal/slashes, backslashes, and control chars in decoded R2 keys
    const badCases: ReadonlyArray<readonly [string, number]> = [
      ["/wp-content/uploads/a/..%2fsecret.webp", 403], // blocked by dotfile guard before media handler
      ["/wp-content/uploads/a%5csecret.webp", 400],
      ["/wp-content/uploads/bad%00key.webp", 400],
    ];
    for (const [badPath, expectedStatus] of badCases) {
      const bad = await handlePublicRequest(
        new Request(`https://blog.jclee.me${badPath}`),
        env,
        ctx,
      );
      expect(bad.status).toBe(expectedStatus);
    }

    const missing = await handlePublicRequest(
      new Request("https://blog.jclee.me/wp-content/uploads/2026/12/missing.webp"),
      env,
      ctx,
    );
    expect(missing.status).toBe(404);
  });

  test("home, post, hub tag, sitemap, RSS feed, and contact POST work end-to-end", async () => {
    const { env, db, ctx } = createMockEnv();
    seedBasePages(db);

    const tagId = Number(
      db.prepare("INSERT INTO tags (slug, name) VALUES ('housing-hub', '주택청약허브')").run()
        .lastInsertRowid,
    );
    const thinTagId = Number(
      db.prepare("INSERT INTO tags (slug, name) VALUES ('thin-tag', '얇은태그')").run()
        .lastInsertRowid,
    );

    const insertPost = db.prepare(
      `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at)
       VALUES (?1, 'post', 'publish', ?2, ?3, ?4, ?5, ?6, ?7)`,
    );
    const linkTag = db.prepare("INSERT INTO post_tags (post_id, tag_id) VALUES (?1, ?2)");

    const postIds: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const id = Number(
        insertPost.run(
          `post-${i}`,
          `아파트 분양 분석 ${i}`,
          `이번 주 청약 일정 핵심 정리 ${i}.`,
          `<div class="bm-keypoints"><ul><li>핵심 포인트 ${i}</li></ul></div>` +
            "<h2>개요</h2><p>가</p><h2>분양가</h2><p>나</p><h2>일정</h2><p>다</p><h2>전략</h2><p>라</p>" +
            '<h2>참고 자료</h2><ul><li><a href="https://www.yna.co.kr/view/1">연합뉴스 기사</a></li></ul>',
          "economy",
          `2026-12-2${i <= 4 ? i : 4}T0${i}:00:00Z`,
          `2026-12-2${i <= 4 ? i : 4}T0${i}:00:00Z`,
        ).lastInsertRowid,
      );
      postIds.push(id);
      linkTag.run(id, tagId);
      if (i === 1) linkTag.run(id, thinTagId);
    }
    const firstPostId = postIds[0] ?? 0;

    // Add an unindexed post and a digest post
    insertPost.run(
      "sports-hidden",
      "야구 경기 결과",
      "스포츠 요약",
      "<p>스포츠 본문</p>",
      "sports",
      "2026-12-24T08:00:00Z",
      "2026-12-24T08:00:00Z",
    );
    insertPost.run(
      "daily-digest-1",
      "하루 정리 12월 24일",
      "오늘의 정리",
      '<p>오늘 <a href="/category/economy/">경제</a> 소식입니다.</p>',
      "digest",
      "2026-12-24T09:00:00Z",
      "2026-12-24T09:00:00Z",
    );

    // Home page
    const home = await handlePublicRequest(new Request("https://blog.jclee.me/"), env, ctx);
    expect(home.status).toBe(200);
    expect(home.headers.get("Cache-Control")).toBe(PUBLIC_CACHE_CONTROL);
    const homeHtml = await home.text();
    expect(homeHtml).toContain("bm-home-schedule");
    expect(homeHtml).toContain("bm-home-hubs");
    expect(homeHtml).toContain("주택청약허브");
    expect(homeHtml).not.toContain("야구 경기 결과");
    expect(homeHtml).toContain("googletagmanager.com/gtag/js?id=G-TEST1234");
    expect(homeHtml).toContain("ca-pub-9262018159348215");
    expect(homeHtml).toContain("naver-verify-token");
    // GeneratePress loop-item DOM for blog-magazine.css parity
    expect(homeHtml).toContain("bm-lead");
    expect(homeHtml).toContain('class="inside-article"');
    expect(homeHtml).toContain('<h2 class="entry-title">');
    expect(homeHtml).toContain('class="entry-summary"');

    // Query-string requests omit PUBLIC_CACHE_CONTROL
    for (const qUrl of [
      "https://blog.jclee.me/?utm_source=test",
      "https://blog.jclee.me/category/economy/?ref=1",
      "https://blog.jclee.me/tag/housing-hub/?ref=1",
      "https://blog.jclee.me/post-1/?ref=1",
    ]) {
      const qRes = await handlePublicRequest(new Request(qUrl), env, ctx);
      expect(qRes.status).toBe(200);
      expect(qRes.headers.get("Cache-Control")).not.toBe(PUBLIC_CACHE_CONTROL);
    }

    // Hub tag vs thin tag
    const hub = await handlePublicRequest(
      new Request("https://blog.jclee.me/tag/housing-hub/"),
      env,
      ctx,
    );
    expect(hub.status).toBe(200);
    const hubHtml = await hub.text();
    expect(hubHtml).toContain('class="bm-timeline"');
    expect(hubHtml).toContain("CollectionPage");
    expect(hubHtml).not.toContain("noindex,follow");
    expect(hubHtml).toMatch(
      /<header class="page-header">[\s\S]*?<section class="bm-timeline"[\s\S]*?<\/header>/,
    );

    const thin = await handlePublicRequest(
      new Request("https://blog.jclee.me/tag/thin-tag/"),
      env,
      ctx,
    );
    expect(thin.status).toBe(200);
    expect(await thin.text()).toContain("noindex,follow");

    // Single post
    const postRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/post-1/"),
      env,
      ctx,
    );
    expect(postRes.status).toBe(200);
    const postHtml = await postRes.text();
    expect(postHtml).toContain('class="bm-toc"');
    expect(postHtml).toContain('class="bm-source-note"');
    expect(postHtml).toContain('class="bm-tool-cta"');
    expect(postHtml).toContain('class="bm-hubs"');
    expect(postHtml).toContain('class="bm-related"');
    expect(postHtml).toContain('class="bm-share"');
    expect(postHtml).toContain('class="bm-subscribe"');
    expect(postHtml).toContain('class="bm-disclosure"');
    expect(postHtml).toContain('class="bm-partners"');
    expect(postHtml).toContain('class="bm-progress"');

    // Sitemap excludes unindexed posts and thin tags, includes hub tag and posts
    const sitemapRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/wp-sitemap.xml"),
      env,
      ctx,
    );
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("Cache-Control")).toBe(
      "public, max-age=300, stale-if-error=86400",
    );
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain("https://blog.jclee.me/post-1/");
    expect(sitemapXml).toContain("https://blog.jclee.me/tag/housing-hub/");
    expect(sitemapXml).not.toContain("sports-hidden");
    expect(sitemapXml).not.toContain("thin-tag");

    // Main RSS feed excludes unindexed posts
    const feedRes = await handlePublicRequest(new Request("https://blog.jclee.me/feed/"), env, ctx);
    expect(feedRes.status).toBe(200);
    const feedXml = await feedRes.text();
    expect(feedXml).toContain("bm-disclosure");
    expect(feedXml).toContain("bm-sources");
    expect(feedXml).not.toContain("sports-hidden");

    // Digest category feed rewrites relative /category/ URLs and appends digest subscription
    const digestFeed = await handlePublicRequest(
      new Request("https://blog.jclee.me/category/digest/feed/"),
      env,
      ctx,
    );
    expect(digestFeed.status).toBe(200);
    const digestXml = await digestFeed.text();
    expect(digestXml).toContain('href="https://blog.jclee.me/category/economy/"');
    expect(digestXml).toContain("bm-digest-subscribe");

    // Author redirect
    const authorRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/?author=1"),
      env,
      ctx,
    );
    expect(authorRes.status).toBe(301);
    expect(authorRes.headers.get("Location")).toBe("https://blog.jclee.me/");

    // Search tool promotion
    const searchRes = await handlePublicRequest(
      new Request(
        "https://blog.jclee.me/?s=%EC%84%9C%EC%9A%B8%EC%B2%AD%EC%95%BD%EC%9D%BC%EC%A0%95",
      ),
      env,
      ctx,
    );
    expect(searchRes.status).toBe(200);
    expect(await searchRes.text()).toContain("region=%EC%84%9C%EC%9A%B8");

    // Contact GET with article reference and receipt
    const getContact = await handlePublicRequest(
      new Request(`https://blog.jclee.me/contact/?article=${firstPostId}&inquiry=received`),
      env,
      ctx,
    );
    expect(getContact.status).toBe(200);
    const contactHtml = await getContact.text();
    expect(contactHtml).toContain("문의를 접수했습니다.");
    expect(contactHtml).toContain("아파트 분양 분석 1");
    expect(contactHtml).toContain(`value="${firstPostId}"`);

    // Contact POST inserts into D1 and redirects 303
    const formData = new FormData();
    formData.set("author", "홍길동");
    formData.set("email", "hong@example.com");
    formData.set("comment", "정정 요청합니다.");
    formData.set("blog_contact_article", String(firstPostId));
    const postContact = await handlePublicRequest(
      new Request("https://blog.jclee.me/contact/", { method: "POST", body: formData }),
      env,
      ctx,
    );
    expect(postContact.status).toBe(303);
    expect(postContact.headers.get("Location")).toBe(
      "https://blog.jclee.me/contact/?inquiry=received#respond",
    );
    const rows = db.query("SELECT * FROM inquiries").all() as Array<{
      author_name: string;
      author_email: string;
      article_id: number | null;
      status: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.author_name).toBe("홍길동");
    expect(rows[0]?.article_id).toBe(firstPostId);
    expect(rows[0]?.status).toBe("pending");

    // Honeypot silently redirects without inserting
    const spamForm = new FormData();
    spamForm.set("author", "Spam");
    spamForm.set("email", "spam@example.com");
    spamForm.set("comment", "Buy now");
    spamForm.set("website", "https://spam.invalid");
    const spamRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/contact/", { method: "POST", body: spamForm }),
      env,
      ctx,
    );
    expect(spamRes.status).toBe(303);
    expect((db.query("SELECT COUNT(*) AS c FROM inquiries").get() as { c: number }).c).toBe(1);
  });

  test("contact Slack notification escapes control chars, disables mrkdwn/unfurl, and skips staging", async () => {
    const slackCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      slackCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const prod = createMockEnv({
        STAGING_MODE: "false",
        SLACK_BOT_TOKEN: "xoxb-test-token",
        SLACK_CHANNEL_ID: "C12345",
      });
      const fd = new FormData();
      fd.set("author", "<!channel> A&B");
      fd.set("email", "user@example.com");
      fd.set("comment", "Check <https://evil.invalid|link> & more");
      const prodRes = await handlePublicRequest(
        new Request("https://blog.jclee.me/contact/", { method: "POST", body: fd }),
        prod.env,
        prod.ctx,
      );
      expect(prodRes.status).toBe(303);
      await Promise.all(prod.waitPromises);
      expect(slackCalls).toHaveLength(1);
      const sent = slackCalls[0]?.body;
      expect(sent?.["mrkdwn"]).toBe(false);
      expect(sent?.["unfurl_links"]).toBe(false);
      expect(sent?.["unfurl_media"]).toBe(false);
      const rawText = sent?.["text"];
      const text = typeof rawText === "string" ? rawText : "";
      expect(text).toContain("&lt;!channel&gt; A&amp;B");
      expect(text).toContain("&lt;https://evil.invalid|link&gt; &amp; more");

      const staging = createMockEnv({
        STAGING_MODE: "true",
        SLACK_BOT_TOKEN: "xoxb-test-token",
        SLACK_CHANNEL_ID: "C12345",
      });
      const stRes = await handlePublicRequest(
        new Request("https://blog.jclee.me/contact/", { method: "POST", body: fd }),
        staging.env,
        staging.ctx,
      );
      expect(stRes.status).toBe(303);
      await Promise.all(staging.waitPromises);
      expect(slackCalls).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("no U+2014 em-dash in cloudflare/src/web files", () => {
    const webDir = join(import.meta.dir, "../src/web");
    for (const file of [
      "categories.ts",
      "intent.ts",
      "escape.ts",
      "layout.ts",
      "tools.ts",
      "render-article.ts",
      "routes.ts",
    ]) {
      const content = readFileSync(join(webDir, file), "utf8");
      expect(content.includes("\u2014")).toBe(false);
    }
  });

  test("SEO routing: trailing-slash 301 redirects, legacy WP sub-sitemap 410s, robots.txt, and IndexNow lookup skipping", async () => {
    const { env, db, ctx } = createMockEnv();
    seedBasePages(db);

    db.prepare("INSERT INTO tags (slug, name) VALUES ('housing-hub', '주택청약허브')").run();
    db.prepare(
      `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at)
       VALUES ('seo-post', 'post', 'publish', 'SEO 테스트 글', '설명 문장입니다.', '<p>가 나 다 라 마</p>', 'economy', '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at)
       VALUES ('retired-no-slash', 'post', 'draft', '삭제글', '', '', 'economy', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
    ).run();

    // Legacy WP sub-sitemaps return 410 Gone
    for (const sm of [
      "/wp-sitemap-posts-page-1.xml",
      "/wp-sitemap-posts-post-1.xml",
      "/wp-sitemap-taxonomies-category-1.xml",
      "/wp-sitemap-taxonomies-post_tag-1.xml",
    ]) {
      const res = await handlePublicRequest(new Request(`https://blog.jclee.me${sm}`), env, ctx);
      expect(res.status).toBe(410);
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    }

    // Trailing-slash 301 redirects for canonical URLs
    const redirects: ReadonlyArray<readonly [string, string]> = [
      ["/seo-post", "https://blog.jclee.me/seo-post/"],
      ["/seo-post?utm_source=x", "https://blog.jclee.me/seo-post/?utm_source=x"],
      ["/about", "https://blog.jclee.me/about/"],
      ["/category/economy", "https://blog.jclee.me/category/economy/"],
      ["/category/economy/page/2", "https://blog.jclee.me/category/economy/page/2/"],
      ["/category/economy/feed", "https://blog.jclee.me/category/economy/feed/"],
      ["/tag/housing-hub", "https://blog.jclee.me/tag/housing-hub/"],
      ["/tag/housing-hub/page/2", "https://blog.jclee.me/tag/housing-hub/page/2/"],
      ["/feed", "https://blog.jclee.me/feed/"],
      ["/page/2", "https://blog.jclee.me/page/2/"],
    ];
    for (const [fromPath, expectedLocation] of redirects) {
      const res = await handlePublicRequest(
        new Request(`https://blog.jclee.me${fromPath}`),
        env,
        ctx,
      );
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe(expectedLocation);
    }

    // Retired non-trailing-slash slug stays 410 and missing slug stays 404
    const retired = await handlePublicRequest(
      new Request("https://blog.jclee.me/retired-no-slash"),
      env,
      ctx,
    );
    expect(retired.status).toBe(410);

    const missing = await handlePublicRequest(
      new Request("https://blog.jclee.me/does-not-exist"),
      env,
      ctx,
    );
    expect(missing.status).toBe(404);

    // robots.txt contents
    const robots = await handlePublicRequest(
      new Request("https://blog.jclee.me/robots.txt"),
      env,
      ctx,
    );
    expect(robots.status).toBe(200);
    const robotsBody = await robots.text();
    expect(robotsBody).toContain("Allow: /");
    expect(robotsBody).toContain("Disallow: /*?s=");
    expect(robotsBody).toContain("Sitemap: https://blog.jclee.me/wp-sitemap.xml");

    // Verify kv_options (indexnow_key) is NOT queried on /robots.txt or /
    const kvQueries: string[] = [];
    const origPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) => {
      if (sql.includes("kv_options")) kvQueries.push(sql);
      return origPrepare(sql);
    };
    await handlePublicRequest(new Request("https://blog.jclee.me/robots.txt"), env, ctx);
    await handlePublicRequest(new Request("https://blog.jclee.me/"), env, ctx);
    expect(kvQueries).toHaveLength(0);
    env.DB.prepare = origPrepare;
  });

  test("semantic SEO markup: topical home H1, non-empty loan H2s, complete page descriptions, and Article JSON-LD", async () => {
    const { env, db, ctx } = createMockEnv();
    seedBasePages(db);
    db.prepare(
      `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, published_at, modified_at)
       VALUES ('article-ld', 'post', 'publish', '청약 자금 계획 가이드', '완전한 문장 요약입니다.', '<p>첫 문장 테스트 본문입니다.</p><h2>참고 자료</h2><ul><li><a href="https://www.yna.co.kr/view/1">연합뉴스</a></li></ul>', 'economy', '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z')`,
    ).run();

    // Homepage page 1 uses <p class="main-title"> in header and topical <h1> in main
    const home = await (
      await handlePublicRequest(new Request("https://blog.jclee.me/"), env, ctx)
    ).text();
    expect(home).toContain('<p class="main-title">');
    expect(home).not.toContain('<h1 class="main-title">');
    expect(home).toMatch(
      /<main[\s\S]*<h1 class="page-title">아파트 청약 일정·가점 계산기·생활경제 가이드<\/h1>/,
    );

    // /loan-calculator/ has no empty <h2> tags
    const loan = await (
      await handlePublicRequest(new Request("https://blog.jclee.me/loan-calculator/"), env, ctx)
    ).text();
    expect(loan).not.toContain("<h2></h2>");
    expect(loan).not.toContain('<h2 id="bm-plan-price"></h2>');
    expect(loan).toContain('<p id="bm-plan-price" class="bm-plan-bridge__title"></p>');

    // /about/ and /subscribe/ have complete sentence meta descriptions
    const about = await (
      await handlePublicRequest(new Request("https://blog.jclee.me/about/"), env, ctx)
    ).text();
    expect(about).toMatch(/<meta name="description" content="[^"]+\."/);

    const subscribe = await (
      await handlePublicRequest(new Request("https://blog.jclee.me/subscribe/"), env, ctx)
    ).text();
    expect(subscribe).toMatch(/<meta name="description" content="[^"]+\."/);

    // Article JSON-LD includes isAccessibleForFree: true and wordCount
    const article = await (
      await handlePublicRequest(new Request("https://blog.jclee.me/article-ld/"), env, ctx)
    ).text();
    const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(article);
    expect(ldMatch).not.toBeNull();
    const ld = JSON.parse(ldMatch?.[1] ?? "{}") as {
      "@graph": Array<Record<string, unknown>>;
    };
    const articleNode = ld["@graph"].find((n) => n["@type"] === "Article");
    expect(articleNode?.["isAccessibleForFree"]).toBe(true);
    expect(articleNode?.["wordCount"]).toBe(4);
  });

  test("edge cache stores public XML, robots, CSS, and media responses and returns 304 on ETag match", async () => {
    const { env, db, store, ctx, waitPromises } = createMockEnv();
    seedBasePages(db);
    store.set("wp-content/uploads/2026/12/cache-test.webp", {
      data: new Uint8Array([82, 73, 70, 70]),
      contentType: "image/webp",
      etag: "img-cache-1",
    });

    const cached = new Map<string, Response>();
    const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        default: {
          async match(req: Request) {
            return cached.get(req.url)?.clone();
          },
          async put(req: Request, res: Response) {
            cached.set(req.url, res.clone());
          },
          async delete(req: Request) {
            return cached.delete(req.url);
          },
        },
      },
    });

    try {
      const urls = [
        "https://blog.jclee.me/wp-sitemap.xml",
        "https://blog.jclee.me/robots.txt",
        "https://blog.jclee.me/feed/",
        "https://blog.jclee.me/wp-content/mu-plugins/blog-magazine.css",
        "https://blog.jclee.me/wp-content/uploads/2026/12/cache-test.webp",
      ];
      for (const u of urls) {
        const res = await handlePublicRequest(new Request(u), env, ctx);
        expect(res.status).toBe(200);
      }
      await Promise.all(waitPromises);
      for (const u of urls) {
        expect(cached.has(u)).toBe(true);
      }

      // ETag 304 on cached media hit
      const notModified = await handlePublicRequest(
        new Request("https://blog.jclee.me/wp-content/uploads/2026/12/cache-test.webp", {
          headers: { "If-None-Match": '"img-cache-1"' },
        }),
        env,
        ctx,
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("ETag")).toBe('"img-cache-1"');

      // Non-cacheable contact page stays out of edge cache
      const contact = await handlePublicRequest(
        new Request("https://blog.jclee.me/contact/"),
        env,
        ctx,
      );
      expect(contact.status).toBe(200);
      await Promise.all(waitPromises);
      expect(cached.has("https://blog.jclee.me/contact/")).toBe(false);
    } finally {
      if (origCaches) {
        Object.defineProperty(globalThis, "caches", origCaches);
      } else {
        delete (globalThis as Record<string, unknown>)["caches"];
      }
    }
  });
});
