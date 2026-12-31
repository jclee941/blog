import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractComplexIndex, publishOpenData } from "../src/automation/opendata";
import { beginRun } from "../src/automation/runlog";
import type { Env, OpenDataBlockRow } from "../src/types";
import {
  COMPLEX_CATALOG_KEY,
  buildComplexDescription,
  buildComplexTitle,
  isValidComplexKey,
  loadComplexByKey,
  loadComplexCatalog,
  mergeComplexSnapshots,
  parseComplexCatalog,
  renderComplexMainHtml,
  type ComplexSnapshot,
} from "../src/web/complex-page";
import { PUBLIC_CACHE_CONTROL, handlePublicRequest } from "../src/web/routes";
import { blogDataNoticeLinks, blogHomeScheduleNotices } from "../src/web/tools";

const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../migrations/0001_initial.sql"), "utf8");
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  Reflect.deleteProperty(globalThis, "caches");
});

class MockD1PreparedStatement {
  readonly #db: Database;
  readonly #sql: string;
  readonly #params: unknown[];

  constructor(db: Database, sql: string, params: unknown[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): MockD1PreparedStatement {
    return new MockD1PreparedStatement(this.#db, this.#sql, values);
  }

  async first<T = unknown>(): Promise<T | null> {
    const row = this.#db.query(this.#sql).get(...(this.#params as never[])) as T | null | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{
    results: T[];
    success: true;
    meta: Record<string, unknown>;
  }> {
    const results = this.#db.query(this.#sql).all(...(this.#params as never[])) as T[];
    return { results, success: true, meta: {} };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const res = this.#db.prepare(this.#sql).run(...(this.#params as never[]));
    return {
      success: true,
      meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) },
    };
  }
}

function createMockD1(): { d1: D1Database; db: Database; sessionConstraints: string[] } {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  const sessionConstraints: string[] = [];
  const d1 = {
    prepare(sql: string) {
      return new MockD1PreparedStatement(db, sql);
    },
    withSession(constraint?: string) {
      sessionConstraints.push(constraint ?? "");
      return {
        prepare(sql: string) {
          return new MockD1PreparedStatement(db, sql);
        },
      };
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
  return { d1, db, sessionConstraints };
}

function createMockR2(): R2Bucket {
  const store = new Map<string, string>([
    ["assets/blog-magazine.css", ".bm-apt{padding:1rem}.bm-home-tools{display:flex}"],
  ]);
  return {
    async head(key: string) {
      const body = store.get(key);
      if (body === undefined) return null;
      return {
        key,
        size: body.length,
        httpEtag: '"css-etag"',
        httpMetadata: { contentType: "text/css" },
      };
    },
    async get(key: string) {
      const body = store.get(key);
      if (body === undefined) return null;
      const bytes = new TextEncoder().encode(body);
      return {
        key,
        size: bytes.byteLength,
        httpEtag: '"css-etag"',
        httpMetadata: { contentType: "text/css" },
        body: new Blob([bytes]).stream(),
        async text() {
          return body;
        },
      };
    },
  } as unknown as R2Bucket;
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    MEDIA: createMockR2(),
    IMAGES: {} as ImagesBinding,
    WRITER_LOCK: {} as DurableObjectNamespace,
    DAILY_WORKFLOW: {} as Workflow,
    VISITORS_WORKFLOW: {} as Workflow,
    SITE_URL: "https://blog.jclee.me",
    SITE_NAME: "오늘의 온도",
    SITE_TAGLINE: "청약 일정과 대출 금리, 생활경제 소식을 정리합니다",
    GA4_MEASUREMENT_ID: "",
    GA4_PROPERTY_ID: "",
    GSC_PROPERTY_ID: "",
    ADSENSE_CLIENT: "",
    NAVER_VERIFICATION: "",
    STAGING_MODE: "true",
    FEED_TOPICS: "false",
    GOOGLE_NEWS_FALLBACK: "false",
    MAX_NEW_ARTICLES: "1",
    TOPIC_PRIORITY: "none",
    TOPIC_EXCLUDE: "",
    TOPIC_REQUIRE_LASTING: "true",
    PUBLISH_PERIOD: "day",
    MIN_ARTICLE_CHARS: "1200",
    IMAGE_MODEL: "test",
    LLM_BASE_URL: "https://llm.example.test",
    LLM_MODEL: "test",
    LLM_FALLBACK_MODEL: "",
    DEEP_RESEARCH_MODELS: "",
    LLM_TIMEOUT_MS: "5000",
    LLM_STRICT_JSON: "true",
    DATA_GO_KR_BASE_URL: "https://apis.data.go.kr",
    ODCLOUD_BASE_URL: "https://api.odcloud.kr/api",
    TRENDS_RSS_URL: "https://trends.example.test/rss",
    GOOGLE_NEWS_BASE_URL: "https://news.example.test",
    SLACK_API_URL: "https://slack.example.test/api",
    DATA_GO_KR_SERVICE_KEY: "test-key",
    ...overrides,
  };
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

function seedPages(db: Database): void {
  const now = "2026-12-20T00:00:00.000Z";
  const insert = db.prepare(
    `INSERT INTO posts (slug, post_type, status, title, excerpt, content_html, category_slug, featured_media_id, comment_status, is_managed, is_password_protected, published_at, modified_at)
     VALUES (?, 'page', 'publish', ?, '', ?, NULL, NULL, 'closed', 1, 0, ?, ?)`,
  );
  insert.run(
    "housing-subscription-schedule",
    "아파트 청약 일정",
    '[blog_data name="housing-schedule"]',
    now,
    now,
  );
  insert.run(
    "housing-subscription-score",
    "청약 가점 계산기",
    '[blog_data name="housing-scores"]',
    now,
    now,
  );
  insert.run("loan-calculator", "대출 이자 계산기", '[blog_data name="loan-didimdol"]', now, now);
}

function sampleComplex(overrides: Partial<ComplexSnapshot> = {}): ComplexSnapshot {
  return {
    key: "2026001-2026002",
    name: "래미안 테스트자이",
    region: "서울 강남구",
    supplyRegion: "서울",
    kind: "민영",
    households: 520,
    reception: { from: "2026-12-21", to: "2026-12-23" },
    phases: [
      { key: "special", label: "특별공급", from: "2026-12-21", to: "2026-12-21" },
      { key: "rank1-local", label: "1순위 해당지역", from: "2026-12-22", to: "2026-12-22" },
    ],
    winners: "2026-12-30",
    contract: { from: "2027-01-11", to: "2027-01-13" },
    moveIn: "202906",
    priceCap: true,
    url: "https://www.applyhome.co.kr/ai/aia/selectAPTLttotPblancDetail.do?houseManageNo=2026001",
    models: [
      { type: "059.98A", amount: 65000 },
      { type: "084.94A", amount: 85000 },
      { type: "114.00B", amount: null },
    ],
    competition: {
      supply: 120,
      applications: 2400,
      rate: 20,
      top: { type: "084.94A", rate: 35.5 },
    },
    scoreCutoffs: {
      lowest: 62,
      highest: 74,
      plans: [
        { plan: "59㎡A", lowest: 62 },
        { plan: "84㎡A", lowest: 67 },
      ],
    },
    updatedAt: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

function seedCatalog(db: Database, entries: readonly ComplexSnapshot[]): void {
  db.prepare(
    "INSERT OR REPLACE INTO kv_options (key, value_json, updated_at) VALUES (?, ?, ?)",
  ).run(COMPLEX_CATALOG_KEY, JSON.stringify(entries), Math.floor(Date.now() / 1000));
}

describe("complex-page catalog parsing and merging", () => {
  test("validates complex keys strictly", () => {
    expect(isValidComplexKey("2026001-2026002")).toBe(true);
    expect(isValidComplexKey("2026001")).toBe(true);
    expect(isValidComplexKey("x6162-2026002")).toBe(true);
    expect(isValidComplexKey("")).toBe(false);
    expect(isValidComplexKey("../etc")).toBe(false);
    expect(isValidComplexKey("2026001-bad")).toBe(false);
    expect(isValidComplexKey("x616-2026002")).toBe(false);
    expect(isValidComplexKey("1".repeat(161))).toBe(false);
  });

  test("parseComplexCatalog rejects malformed entries and strips unsafe URLs", () => {
    expect(parseComplexCatalog(null)).toEqual([]);
    expect(parseComplexCatalog("{not-json")).toEqual([]);
    expect(parseComplexCatalog('{"key":"2026001-2026002"}')).toEqual([]);

    const parsed = parseComplexCatalog(
      JSON.stringify([
        sampleComplex({ url: "javascript:alert(1)" }),
        sampleComplex({ key: "2026001-2026002", name: "중복 무시" }),
        {
          ...sampleComplex({ key: "2026009-2026010" }),
          reception: { from: "2026-12-30", to: "2026-12-20" },
        },
        { ...sampleComplex({ key: "bad-key" }) },
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe("래미안 테스트자이");
    expect(parsed[0]?.url).toBeNull();
  });

  test("mergeComplexSnapshots preserves closed complexes and rich fields across partial updates", () => {
    const existing = [
      sampleComplex({
        key: "2026001-2026002",
        competition: null,
        scoreCutoffs: null,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }),
      sampleComplex({
        key: "2025999-2025998",
        name: "종료된 구단지",
        reception: { from: "2026-10-01", to: "2026-10-03" },
        updatedAt: "2026-10-05T00:00:00.000Z",
      }),
    ];

    // Identical schedule snapshot should not bump updatedAt or mark changed
    const unchanged = mergeComplexSnapshots(
      existing,
      [
        sampleComplex({
          key: "2026001-2026002",
          competition: null,
          scoreCutoffs: null,
          updatedAt: "2026-12-25T00:00:00.000Z",
        }),
      ],
      "2026-12-25T00:00:00.000Z",
    );
    expect(unchanged.didChange).toBe(false);
    expect(unchanged.changedKeys).toEqual([]);
    expect(unchanged.catalog.find((c) => c.key === "2026001-2026002")?.updatedAt).toBe(
      "2026-12-20T00:00:00.000Z",
    );

    // Partial score update preserves previously saved models while adding scoreCutoffs
    const merged = mergeComplexSnapshots(
      existing,
      [
        sampleComplex({
          key: "2026001-2026002",
          models: [],
          competition: null,
          scoreCutoffs: { lowest: 65, highest: 75, plans: [{ plan: "84㎡A", lowest: 65 }] },
          updatedAt: "2026-12-31T00:00:00.000Z",
        }),
      ],
      "2026-12-31T00:00:00.000Z",
    );
    expect(merged.didChange).toBe(true);
    expect(merged.changedKeys).toEqual(["2026001-2026002"]);
    expect(merged.catalog).toHaveLength(2);
    const updated = merged.catalog.find((c) => c.key === "2026001-2026002");
    expect(updated?.models).toHaveLength(3);
    expect(updated?.scoreCutoffs?.lowest).toBe(65);
    expect(updated?.updatedAt).toBe("2026-12-31T00:00:00.000Z");
    expect(merged.catalog.find((c) => c.key === "2025999-2025998")?.name).toBe("종료된 구단지");
  });

  test("mergeComplexSnapshots caps catalog cleanly and omits evicted keys from changedKeys", () => {
    const many = Array.from({ length: 205 }, (_, idx) => {
      const month = String(Math.floor(idx / 28) + 1).padStart(2, "0");
      const day = String((idx % 28) + 1).padStart(2, "0");
      return sampleComplex({
        key: `2026${String(idx).padStart(3, "0")}-${idx + 1}`,
        name: `단지 ${idx}`,
        reception: { from: `2026-${month}-${day}`, to: `2026-${month}-${day}` },
      });
    });
    const merged = mergeComplexSnapshots([], many, "2026-12-31T00:00:00.000Z", 200);
    expect(merged.catalog).toHaveLength(200);
    expect(merged.changedKeys).toHaveLength(200);
    // Earliest key should be evicted
    expect(merged.catalog.some((c) => c.key === "2026000-1")).toBe(false);
    expect(merged.changedKeys).not.toContain("2026000-1");
  });

  test("loadComplexCatalog and loadComplexByKey degrade safely on corrupt or empty kv_options", async () => {
    const { d1, db } = createMockD1();
    expect(await loadComplexCatalog(d1)).toEqual([]);
    expect(await loadComplexByKey(d1, "2026001-2026002")).toBeNull();

    db.prepare("INSERT INTO kv_options (key, value_json, updated_at) VALUES (?, ?, ?)").run(
      COMPLEX_CATALOG_KEY,
      "{broken",
      1,
    );
    expect(await loadComplexCatalog(d1)).toEqual([]);
  });
});

describe("complex-page rendering helpers", () => {
  test("renders semantic SEO markup, prices, loan-calculator links, competition, scores, and escapes HTML", () => {
    const complex = sampleComplex({
      name: '힐스테이트 <테스트> "1차"',
    });
    const title = buildComplexTitle(complex, "오늘의 온도");
    const description = buildComplexDescription(complex);
    const html = renderComplexMainHtml(complex, "https://blog.jclee.me", "2026-12-22");

    expect(title).toBe('힐스테이트 <테스트> "1차" 분양가·청약 일정·경쟁률 - 오늘의 온도');
    expect(description).toContain("서울 강남구 520세대 민영주택");
    expect(description).toContain("최고 분양가 6억 5,000만~8억 5,000만 원");
    expect(description).toContain("1순위 평균 경쟁률 20.0 대 1");
    expect(description).toContain("해당지역 최저 당첨 가점 62점");

    expect(html).toContain("inside-article");
    expect(html).toContain("entry-header");
    expect(html).toContain("entry-content");
    expect(html).toContain("bm-data");
    expect(html).toContain("bm-apt");
    expect(html).toContain("bm-home-tools");
    expect(html).toContain("bm-apt__status--active");
    expect(html).toContain("힐스테이트 &lt;테스트&gt; &quot;1차&quot;");
    expect(html).not.toContain("<테스트>");
    expect(html).toContain('href="/loan-calculator/#plan-price=65000"');
    expect(html).toContain('href="/loan-calculator/#plan-price=85000"');
    expect(html).toContain('data-plan-price="85000"');
    expect(html).toContain("35.5 대 1 (84㎡A)");
    expect(html).toContain('data-cutoff="62" data-plan="59㎡A"');
    expect(html).toContain('rel="noopener">청약홈 모집공고 바로가기</a>');
    expect(html).toContain("https://blog.jclee.me/housing-subscription-schedule/");
    expect(html).toContain("https://blog.jclee.me/housing-subscription-score/");
    expect(html).toContain("https://blog.jclee.me/loan-calculator/");
    expect(html).not.toContain("\u2014");
  });

  test("handles missing models, competition, scores, and unsafe URL gracefully", () => {
    const complex = sampleComplex({
      url: null,
      models: [],
      competition: null,
      scoreCutoffs: null,
    });
    const html = renderComplexMainHtml(complex, "https://blog.jclee.me", "2026-12-28");
    expect(html).toContain("현재 공개된 주택형별 분양가 정보가 없습니다.");
    expect(html).toContain("bm-apt__status--ended");
    expect(html).not.toContain('id="complex-competition"');
    expect(html).not.toContain('id="complex-scores"');
    expect(html).not.toContain("공식 모집공고 바로가기");
    expect(html).not.toContain("15098905/openapi.do");
  });
});

describe("complex-page public router & sitemap integration", () => {
  test("serves /housing/<key>/ with edge caching, JSON-LD, D1 read session, 301 redirect, and 404 for unknown keys", async () => {
    const { d1, db, sessionConstraints } = createMockD1();
    seedPages(db);
    seedCatalog(db, [sampleComplex()]);
    const env = makeEnv(d1);

    const res = await handlePublicRequest(
      new Request("https://blog.jclee.me/housing/2026001-2026002/"),
      env,
      makeCtx(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(PUBLIC_CACHE_CONTROL);
    expect(sessionConstraints).toContain("first-unconstrained");
    const html = await res.text();
    expect(html).toContain(
      "<title>래미안 테스트자이 분양가·청약 일정·경쟁률 - 오늘의 온도</title>",
    );
    expect(html).toContain(
      '<link rel="canonical" href="https://blog.jclee.me/housing/2026001-2026002/">',
    );
    expect(html).toContain('<meta name="description"');
    expect(html).toContain('"@type":"WebPage"');
    expect(html).toContain('"@type":"BreadcrumbList"');
    expect(html).toContain(
      '<h1 class="entry-title">래미안 테스트자이 분양가·청약 일정·경쟁률</h1>',
    );
    expect(html).toContain('href="/loan-calculator/#plan-price=85000"');
    expect(html).not.toContain("\u2014");

    // HEAD returns empty body with cache control
    const headRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/housing/2026001-2026002/", { method: "HEAD" }),
      env,
      makeCtx(),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Cache-Control")).toBe(PUBLIC_CACHE_CONTROL);
    expect(await headRes.text()).toBe("");

    // Missing trailing slash redirects 301 preserving query string
    const redirectRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/housing/2026001-2026002?utm=test"),
      env,
      makeCtx(),
    );
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.get("Location")).toBe(
      "https://blog.jclee.me/housing/2026001-2026002/?utm=test",
    );

    // Query string disables PUBLIC_CACHE_CONTROL on rendered page
    const queryRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/housing/2026001-2026002/?utm=test"),
      env,
      makeCtx(),
    );
    expect(queryRes.status).toBe(200);
    expect(queryRes.headers.get("Cache-Control")).toBe("no-store, private");

    // Unknown and invalid keys return 404 (no redirect)
    for (const badPath of [
      "/housing/9999999-9999999/",
      "/housing/9999999-9999999",
      "/housing/bad..key/",
      "/housing/invalid-key!/",
    ]) {
      const notFoundRes = await handlePublicRequest(
        new Request(`https://blog.jclee.me${badPath}`),
        env,
        makeCtx(),
      );
      expect(notFoundRes.status).toBe(404);
    }

    // Both /wp-sitemap.xml and /sitemap.xml include /housing/<key>/
    for (const sitemapPath of ["/wp-sitemap.xml", "/sitemap.xml"]) {
      const smRes = await handlePublicRequest(
        new Request(`https://blog.jclee.me${sitemapPath}`),
        env,
        makeCtx(),
      );
      expect(smRes.status).toBe(200);
      const xml = await smRes.text();
      expect(xml).toContain("<loc>https://blog.jclee.me/housing/2026001-2026002/</loc>");
      expect(xml).toContain("<lastmod>2026-12-24T10:00:00+09:00</lastmod>");
    }
  });
});

describe("publishOpenData complex catalog persistence, links, and purging", () => {
  test("persists snapshots, adds detail links while preserving attributes, and purges only changed complex URLs", async () => {
    const { d1, db } = createMockD1();
    seedPages(db);

    const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
    const dayOffset = (offset: number): string =>
      new Date(kstNow.getTime() + offset * 86_400_000).toISOString().slice(0, 10);

    const activeAnnouncement = {
      HOUSE_MANAGE_NO: "2026100",
      PBLANC_NO: "2026200",
      HOUSE_NM: "아크로 테스트 리버",
      HOUSE_DTL_SECD_NM: "민영",
      SUBSCRPT_AREA_CODE_NM: "서울",
      HSSPLY_ADRES: "서울특별시 서초구 반포동 1",
      TOT_SUPLY_HSHLDCO: 300,
      RCEPT_BGNDE: dayOffset(0),
      RCEPT_ENDDE: dayOffset(2),
      SPSPLY_RCEPT_BGNDE: dayOffset(0),
      SPSPLY_RCEPT_ENDDE: dayOffset(0),
      GNRL_RNK1_CRSPAREA_RCPTDE: dayOffset(1),
      GNRL_RNK1_CRSPAREA_ENDDE: dayOffset(1),
      PRZWNER_PRESNATN_DE: dayOffset(7),
      CNTRCT_CNCLS_BGNDE: dayOffset(14),
      CNTRCT_CNCLS_ENDDE: dayOffset(16),
      MVN_PREARNGE_YM: "202901",
      PARCPRC_ULS_AT: "Y",
      PBLANC_URL: "https://www.applyhome.co.kr/notice/2026100",
    };

    const scoredAnnouncement = {
      HOUSE_MANAGE_NO: "2026300",
      PBLANC_NO: "2026400",
      HOUSE_NM: "래미안 마감 테스트",
      HOUSE_DTL_SECD_NM: "민영",
      SUBSCRPT_AREA_CODE_NM: "경기",
      HSSPLY_ADRES: "경기도 성남시 분당구",
      TOT_SUPLY_HSHLDCO: 450,
      RCEPT_BGNDE: dayOffset(-10),
      RCEPT_ENDDE: dayOffset(-8),
      PRZWNER_PRESNATN_DE: dayOffset(-3),
      CNTRCT_CNCLS_BGNDE: dayOffset(3),
      CNTRCT_CNCLS_ENDDE: dayOffset(5),
      MVN_PREARNGE_YM: "202812",
      PARCPRC_ULS_AT: "N",
      PBLANC_URL: "https://www.applyhome.co.kr/notice/2026300",
    };

    const didimdolXml = `<response><body><item><applyDy>${dayOffset(-5).replaceAll("-", "")}</applyDy><interest_10y_2000>2.65</interest_10y_2000><interest_15y_2000>2.75</interest_15y_2000><interest_20y_2000>2.85</interest_20y_2000><interest_30y_2000>2.95</interest_30y_2000><interest_10y_4000>2.95</interest_10y_4000><interest_15y_4000>3.05</interest_15y_4000><interest_20y_4000>3.15</interest_20y_4000><interest_30y_4000>3.25</interest_30y_4000><interest_10y_6000>3.25</interest_10y_6000><interest_15y_6000>3.35</interest_15y_6000><interest_20y_6000>3.45</interest_20y_6000><interest_30y_6000>3.55</interest_30y_6000></item></body></response>`;
    const jeonseXml = `<response><body><items><item><organId>테스트은행</organId><bssYmdStart>${dayOffset(-7).replaceAll("-", "")}</bssYmdStart><bssYmdEnd>${dayOffset(-1).replaceAll("-", "")}</bssYmdEnd><interest4_1>3.45</interest4_1></item></items></body></response>`;

    const deletedUrls: string[] = [];
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        default: {
          async delete(req: Request) {
            deletedUrls.push(req.url);
            return true;
          },
        },
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith("/getAPTLttotPblancDetail")) {
        return Response.json({
          data: [activeAnnouncement, scoredAnnouncement],
          matchCount: 2,
          page: 1,
          currentCount: 2,
        });
      }
      if (url.pathname.endsWith("/getAPTLttotPblancMdl")) {
        return Response.json({
          data: [{ HOUSE_TY: "084.94A", LTTOT_TOP_AMOUNT: 92000 }],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/getAPTLttotPblancCmpet")) {
        return Response.json({
          data: [{ HOUSE_TY: "084.94A", SUBSCRPT_RANK_CODE: 1, SUPLY_HSHLDCO: 50, REQ_CNT: 750 }],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/getAptLttotPblancScore")) {
        return Response.json({
          data: [{ HOUSE_TY: "084.94A", RESIDE_SENM: "해당지역", LWET_SCORE: 64, TOP_SCORE: 76 }],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/getAPTApsPrzwnerStat")) {
        return Response.json({
          data: [
            {
              STAT_DE: dayOffset(-15).slice(0, 7).replace("-", ""),
              SUBSCRPT_AREA_CODE_NM: "서울",
              RESIDE_SECD_NM: "해당지역",
              LWET_SCORE: 60,
              MED_SCORE: 65,
              AVRG_SCORE: 66.5,
              TOP_SCORE: 74,
            },
          ],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/didimdol-info")) return new Response(didimdolXml);
      if (url.pathname.endsWith("/rate-list")) return new Response(jeonseXml);
      return Response.json({ data: [], matchCount: 0, page: 1, currentCount: 0 });
    }) as unknown as typeof fetch;

    const env = makeEnv(d1, { STAGING_MODE: "false" });
    beginRun();
    const first = await publishOpenData(env, AbortSignal.timeout(10_000));
    expect(first.failed).toEqual([]);
    expect(first.published).toEqual([
      "housing-schedule",
      "housing-scores",
      "loan-didimdol",
      "loan-jeonse",
    ]);

    // Verify catalog persisted in kv_options with merged models + competition + scoreCutoffs
    const catalog = await loadComplexCatalog(d1);
    expect(catalog).toHaveLength(2);
    const active = catalog.find((c) => c.key === "2026100-2026200");
    expect(active?.models[0]?.amount).toBe(92000);
    const scored = catalog.find((c) => c.key === "2026300-2026400");
    expect(scored?.competition?.rate).toBe(15);
    expect(scored?.scoreCutoffs?.lowest).toBe(64);
    expect(scored?.scoreCutoffs?.highest).toBe(76);

    // Verify edge cache purged both changed complex pages and sitemaps
    expect(deletedUrls).toContain("https://blog.jclee.me/housing/2026100-2026200/");
    expect(deletedUrls).toContain("https://blog.jclee.me/housing/2026300-2026400/");
    expect(deletedUrls).toContain("https://blog.jclee.me/wp-sitemap.xml");
    expect(deletedUrls).toContain("https://blog.jclee.me/sitemap.xml");

    // Verify HTML links and preserved attributes/compatibility
    const schedBlock = db
      .query("SELECT * FROM opendata_blocks WHERE name = 'housing-schedule'")
      .get() as OpenDataBlockRow;
    const scoreBlock = db
      .query("SELECT * FROM opendata_blocks WHERE name = 'housing-scores'")
      .get() as OpenDataBlockRow;

    expect(schedBlock.html).toContain('href="/housing/2026100-2026200/"');
    expect(schedBlock.html).toContain('href="/housing/2026300-2026400/"');
    expect(scoreBlock.html).toContain('href="/housing/2026300-2026400/"');
    // Official Applyhome link stays first anchor inside h3 / td:first-child
    expect(schedBlock.html).toContain(
      '<h3><a href="https://www.applyhome.co.kr/notice/2026100" rel="noopener">아크로 테스트 리버</a></h3>',
    );
    expect(schedBlock.html).toContain(
      '<td><a href="https://www.applyhome.co.kr/notice/2026300" rel="noopener">래미안 마감 테스트</a><small>',
    );
    expect(await extractComplexIndex(schedBlock.html)).toHaveLength(2);
    expect(blogHomeScheduleNotices(schedBlock.html, dayOffset(0))).toHaveLength(1);
    const linked = blogDataNoticeLinks(
      "housing-schedule",
      schedBlock.html,
      "housing-subscription-schedule",
      "https://blog.jclee.me",
      scoreBlock,
      {
        id: 2,
        slug: "housing-subscription-score",
        post_type: "page",
        status: "publish",
        title: "청약 가점 계산기",
        excerpt: "",
        content_html: '[blog_data name="housing-scores"]',
        category_slug: null,
        featured_media_id: null,
        comment_status: "closed",
        is_managed: 1,
        is_password_protected: 0,
        published_at: "",
        modified_at: "",
      },
    );
    expect(linked).toContain("#housing-scores-2026300-2026400");

    // Second identical run should NOT purge complex URLs again
    deletedUrls.length = 0;
    beginRun();
    const second = await publishOpenData(env, AbortSignal.timeout(10_000));
    expect(second.failed).toEqual([]);
    expect(deletedUrls).toEqual([]);
  });
});
