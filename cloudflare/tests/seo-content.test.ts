import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleAdminRequest } from "../src/automation/admin";
import { cutExcerpt } from "../src/automation/markdown";
import { screeningOrder } from "../src/automation/trends";
import { runVisitorsReport } from "../src/automation/visitors-workflow";
import type { Env, PostRow } from "../src/types";
import { renderLayout } from "../src/web/layout";
import {
  BM_PARTNERS_BANNER,
  bmArticleTool,
  isCoupangPartnersEnabled,
  renderArticleToolNav,
  renderFullArticle,
  renderPartnersBanner,
} from "../src/web/render-article";
import { handlePublicRequest } from "../src/web/routes";

const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../migrations/0001_initial.sql"), "utf8");
const TREND_SAFETY_PROMPT = readFileSync(
  join(import.meta.dir, "../../prompts/trend-safety.md"),
  "utf8",
);
const TREND_ARTICLE_PROMPT = readFileSync(
  join(import.meta.dir, "../../prompts/trend-article.md"),
  "utf8",
);
const LAYOUT_SRC = readFileSync(join(import.meta.dir, "../src/web/layout.ts"), "utf8");
const RENDER_ARTICLE_SRC = readFileSync(
  join(import.meta.dir, "../src/web/render-article.ts"),
  "utf8",
);

const ALL_PAGES = new Set([
  "about",
  "subscribe",
  "housing-subscription-schedule",
  "housing-subscription-score",
  "loan-calculator",
  "contact",
  "privacy-policy",
]);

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

  async first<T = unknown>(): Promise<T | null> {
    const row = this.#db.query(this.#sql).get(...(this.#params as never[])) as T | null | undefined;
    return row ?? null;
  }

  async all<T = unknown>(): Promise<{ results: T[]; success: true; meta: Record<string, never> }> {
    const rows = this.#db.query(this.#sql).all(...(this.#params as never[])) as T[];
    return { results: rows, success: true, meta: {} };
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const result = this.#db.query(this.#sql).run(...(this.#params as never[]));
    return { success: true, meta: { changes: result.changes } };
  }
}

function createEnv(overrides: Partial<Env> = {}) {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  const d1 = {
    prepare: (sql: string) => new MockD1PreparedStatement(db, sql),
    batch: async (stmts: MockD1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    withSession: () => d1,
  } as unknown as D1Database;

  const r2 = {
    async head(key: string) {
      if (key === "assets/blog-magazine.css") {
        return { etag: "css-1", httpMetadata: { contentType: "text/css; charset=utf-8" } };
      }
      return null;
    },
    async get(key: string) {
      if (key === "assets/blog-magazine.css") {
        const css = "body{background:#faf6ef;}";
        return {
          etag: "css-1",
          httpEtag: '"css-1"',
          httpMetadata: { contentType: "text/css; charset=utf-8" },
          body: new TextEncoder().encode(css),
          text: async () => css,
        };
      }
      return null;
    },
  } as unknown as R2Bucket;

  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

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
    GA4_MEASUREMENT_ID: "G-KQED2C9VRH",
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

  return { env, db, ctx };
}

function makePost(overrides: Partial<PostRow> = {}): PostRow {
  return {
    id: 101,
    slug: "tax-reform-summary",
    post_type: "post",
    status: "publish",
    title: "2026년 종부세 개편안 주요 변경 기준",
    excerpt: "공제 금액과 적용 대상 기준이 달라집니다.",
    content_html:
      "<p>국토부와 기재부가 개편안을 발표했습니다.</p><h2>참고 자료</h2><ul><li><a href='https://www.korea.kr/news/1'>보도자료</a></li></ul>",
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

function insertPost(db: Database, post: PostRow): void {
  db.query(
    `INSERT INTO posts (id, slug, post_type, status, title, excerpt, content_html, category_slug, featured_media_id, comment_status, is_managed, is_password_protected, published_at, modified_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  ).run(
    post.id,
    post.slug,
    post.post_type,
    post.status,
    post.title,
    post.excerpt,
    post.content_html,
    post.category_slug,
    post.featured_media_id,
    post.comment_status,
    post.is_managed,
    post.is_password_protected,
    post.published_at,
    post.modified_at,
  );
}

describe("CWV webfont loading and head markers", () => {
  test("renders Pretendard and Noto Serif KR as non-render-blocking preload links with noscript fallback", () => {
    const { env } = createEnv();
    const html = renderLayout({
      env,
      cssVersion: "css-1",
      bodyClass: "home blog",
      currentPath: "/",
      navCategories: [{ slug: "economy", name: "경제", count: 5 }],
      isHome: true,
      availablePages: ALL_PAGES,
      head: {
        title: "오늘의 온도",
        description: "실용 경제 정보",
        canonicalUrl: "https://blog.jclee.me/",
        jsonLd: [{ "@type": "WebSite", name: "오늘의 온도", url: "https://blog.jclee.me/" }],
      },
      mainHtml: "<section class='bm-home-schedule'></section>",
    });

    const fontUrls = [
      "https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css",
      "https://cdn.jsdelivr.net/npm/@fontsource/noto-serif-kr@5.3.1/700.css",
    ];
    for (const href of fontUrls) {
      expect(html).toContain(
        `<link rel="preload" as="style" href="${href}" crossorigin="anonymous" onload="this.onload=null;this.rel='stylesheet'">`,
      );
      expect(html).toContain(
        `<noscript><link rel="stylesheet" href="${href}" crossorigin="anonymous"></noscript>`,
      );
      // Ensure no render-blocking stylesheet link exists outside <noscript>.
      const withoutNoscript = html.replace(/<noscript>[\s\S]*?<\/noscript>/gu, "");
      expect(withoutNoscript).not.toContain(`<link rel="stylesheet" href="${href}"`);
    }

    // Existing head markers checked by verify-parity.ts and web.test.ts stay intact.
    expect(html).toContain(
      '<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin="anonymous">',
    );
    expect(html).toContain('id="blog-magazine-css"');
    expect(html).toContain("blog-magazine.css?ver=css-1");
    expect(html).toContain("application/ld+json");
    expect(html).toContain("G-KQED2C9VRH");
    expect(html).toContain("ca-pub-9262018159348215");
    expect(html).toContain("오늘의 온도");
  });

  test("contains no U+2014 em-dash in edited reader-facing web files", () => {
    expect(LAYOUT_SRC).not.toContain("\u2014");
    expect(RENDER_ARTICLE_SRC).not.toContain("\u2014");
  });
});

describe("COUPANG_PARTNERS_ENABLED toggle", () => {
  test("defaults to enabled and disables only when explicitly set to false", () => {
    expect(isCoupangPartnersEnabled({})).toBe(true);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: "" })).toBe(true);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: "true" })).toBe(true);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: "1" })).toBe(true);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: "false" })).toBe(false);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: "FALSE" })).toBe(false);
    expect(isCoupangPartnersEnabled({ COUPANG_PARTNERS_ENABLED: " false " })).toBe(false);

    expect(renderPartnersBanner()).toBe(BM_PARTNERS_BANNER);
    expect(renderPartnersBanner(true)).toBe(BM_PARTNERS_BANNER);
    expect(renderPartnersBanner(false)).toBe("");
  });

  test("renderFullArticle honors partnersEnabled flag", () => {
    const post = makePost();
    const baseCtx = {
      post,
      tags: [],
      hubCounts: new Map<number, number>(),
      siteUrl: "https://blog.jclee.me",
      featuredMedia: null,
      mediaById: new Map(),
      mediaByUrl: new Map(),
      availablePages: ALL_PAGES,
      scheduleBlock: null,
      followupNeighbors: [],
      relatedPosts: [],
    };
    expect(renderFullArticle(baseCtx)).toContain('class="bm-partners"');
    expect(renderFullArticle({ ...baseCtx, partnersEnabled: true })).toContain(
      'class="bm-partners"',
    );
    const disabled = renderFullArticle({ ...baseCtx, partnersEnabled: false });
    expect(disabled).not.toContain('class="bm-partners"');
    expect(disabled).not.toContain("ads-partners.coupang.com");
  });

  test("handlePublicRequest suppresses Coupang Partners banner when COUPANG_PARTNERS_ENABLED is false", async () => {
    const post = makePost();
    const disabledSetup = createEnv({ COUPANG_PARTNERS_ENABLED: "false" });
    insertPost(disabledSetup.db, post);
    insertPost(
      disabledSetup.db,
      makePost({
        id: 201,
        slug: "housing-subscription-schedule",
        post_type: "page",
        title: "일정",
      }),
    );
    const disabledRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/tax-reform-summary/"),
      disabledSetup.env,
      disabledSetup.ctx,
    );
    expect(disabledRes.status).toBe(200);
    const disabledHtml = await disabledRes.text();
    expect(disabledHtml).not.toContain("bm-partners");
    expect(disabledHtml).not.toContain("ads-partners.coupang.com");
    expect(disabledHtml).toContain("청약·대출 도구 바로가기");
    expect(disabledHtml).toContain('class="bm-disclosure"');
    expect(disabledHtml).toContain('class="bm-subscribe"');

    const enabledSetup = createEnv();
    insertPost(enabledSetup.db, post);
    const enabledRes = await handlePublicRequest(
      new Request("https://blog.jclee.me/tax-reform-summary/"),
      enabledSetup.env,
      enabledSetup.ctx,
    );
    expect(enabledRes.status).toBe(200);
    const enabledHtml = await enabledRes.text();
    expect(enabledHtml).toContain('class="bm-partners"');
    expect(enabledHtml).toContain("ads-partners.coupang.com");

    // Also verify renderLayout directly strips exact banner markup when disabled.
    const layoutOff = renderLayout({
      env: disabledSetup.env,
      cssVersion: "css-1",
      bodyClass: "single-post",
      currentPath: "/tax-reform-summary/",
      navCategories: [],
      availablePages: ALL_PAGES,
      head: { title: "테스트" },
      mainHtml: `<article><div class="bm-disclosure">고지</div>\n${BM_PARTNERS_BANNER}\n<footer></footer></article>`,
    });
    expect(layoutOff).not.toContain("bm-partners");
    expect(layoutOff).toContain('class="bm-disclosure"');
    expect(layoutOff).toContain("<footer></footer>");
  });
});

describe("contextual internal tool linking in render-article", () => {
  test("appends lightweight core tool nav before subscribe/disclosure when bmArticleTool is null on economy/society", () => {
    const taxPost = makePost({ category_slug: "economy" });
    expect(bmArticleTool(`${taxPost.title}. ${taxPost.excerpt}`)).toBeNull();
    const html = renderFullArticle({
      post: taxPost,
      tags: [],
      hubCounts: new Map<number, number>(),
      siteUrl: "https://blog.jclee.me",
      featuredMedia: null,
      mediaById: new Map(),
      mediaByUrl: new Map(),
      availablePages: ALL_PAGES,
      scheduleBlock: null,
      followupNeighbors: [],
      relatedPosts: [],
    });

    expect(html).not.toContain('class="bm-tool-cta"');
    expect(html).toContain('class="bm-hubs bm-tool-nav"');
    expect(html).toContain("청약·대출 도구 바로가기");
    expect(html).toContain('href="https://blog.jclee.me/housing-subscription-schedule/"');
    expect(html).toContain('href="https://blog.jclee.me/housing-subscription-score/"');
    expect(html).toContain('href="https://blog.jclee.me/loan-calculator/"');

    const navIdx = html.indexOf('class="bm-hubs bm-tool-nav"');
    const shareIdx = html.indexOf('class="bm-share"');
    const subscribeIdx = html.indexOf('class="bm-subscribe"');
    const disclosureIdx = html.indexOf('class="bm-disclosure"');
    expect(navIdx).toBeGreaterThan(shareIdx);
    expect(navIdx).toBeLessThan(subscribeIdx);
    expect(navIdx).toBeLessThan(disclosureIdx);

    const societyPost = makePost({
      id: 102,
      slug: "pension-change",
      category_slug: "society",
      title: "국민연금 보험료율 단계적 인상 기준",
      excerpt: "가입 기간과 납부 상한액 변경 내용을 확인하세요.",
    });
    const societyNav = renderArticleToolNav(societyPost, "https://blog.jclee.me", ALL_PAGES);
    expect(societyNav).toContain("청약·대출 도구 바로가기");
  });

  test("preserves bmArticleTool CTA and skips fallback nav when an intent tool matches", () => {
    const loanPost = makePost({
      id: 103,
      slug: "mortgage-rate-cut",
      category_slug: "economy",
      title: "주담대 금리 0.25%p 인하 기준",
      excerpt: "디딤돌대출 월 상환액 변화를 계산합니다.",
    });
    expect(bmArticleTool(`${loanPost.title}. ${loanPost.excerpt}`)?.[0]).toBe("loan-calculator");

    const html = renderFullArticle({
      post: loanPost,
      tags: [],
      hubCounts: new Map<number, number>(),
      siteUrl: "https://blog.jclee.me",
      featuredMedia: null,
      mediaById: new Map(),
      mediaByUrl: new Map(),
      availablePages: ALL_PAGES,
      scheduleBlock: null,
      followupNeighbors: [],
      relatedPosts: [],
    });
    expect(html).toContain('class="bm-tool-cta"');
    expect(html).toContain('data-blog-tool="loan-calculator"');
    expect(html).not.toContain("bm-tool-nav");
  });

  test("links only available tool pages and skips non-indexed, unrelated, or protected posts", () => {
    const taxPost = makePost({ category_slug: "economy" });
    const partial = renderArticleToolNav(
      taxPost,
      "https://blog.jclee.me/",
      new Set(["loan-calculator", "housing-subscription-schedule"]),
    );
    expect(partial).toContain("https://blog.jclee.me/housing-subscription-schedule/");
    expect(partial).toContain("https://blog.jclee.me/loan-calculator/");
    expect(partial).not.toContain("housing-subscription-score");

    expect(renderArticleToolNav(taxPost, "https://blog.jclee.me", new Set(["about"]))).toBe("");
    expect(
      renderArticleToolNav(
        makePost({ is_password_protected: 1 }),
        "https://blog.jclee.me",
        ALL_PAGES,
      ),
    ).toBe("");
    for (const slug of ["developer-tools", "sports", "entertainment", "tech", "life", "digest"]) {
      expect(
        renderArticleToolNav(makePost({ category_slug: slug }), "https://blog.jclee.me", ALL_PAGES),
      ).toBe("");
    }
  });
});

describe("editorial search-intent screening", () => {
  test("demotes ephemeral wire items without actionable changes while keeping actionable ones promoted", () => {
    const official = new Set(["국토교통부", "금융위원회"]);
    const clusters = [
      { keyword: "국토부, 주택시장 전망 세미나 개최", news: [{ outlet: "국토교통부" }] },
      { keyword: "금융위, 가계대출 라운드테이블", news: [{ outlet: "금융위원회" }] },
      {
        keyword: "호반써밋 에디션 위례 견본주택, 개관 3일간 6000여 명 방문",
        news: [{ outlet: "한국경제" }],
      },
      { keyword: "LH·SH, 주거복지 업무협약(MOU) 체결", news: [{ outlet: "국토교통부" }] },
      { keyword: "국토부 장관 표창 대상 수상", news: [{ outlet: "국토교통부" }] },
      { keyword: "OO은행, 금리 포럼 참가 사전 신청 접수", news: [{ outlet: "매일경제" }] },
      { keyword: "기타 일반 소식", news: [{ outlet: "매일경제" }] },
      { keyword: "OO아파트 견본주택 개관, 분양가·청약 일정 공개", news: [{ outlet: "한국경제" }] },
      { keyword: "국토부, 청약 제도 개편 세미나 개최", news: [{ outlet: "국토교통부" }] },
      { keyword: "보금자리론 금리 0.2%p 인하", news: [{ outlet: "매일경제" }] },
      { keyword: "백화점 VIP 원데이 패스 프로모션", news: [{ outlet: "매일경제" }] },
      { keyword: "국토부 정례 브리핑", news: [{ outlet: "국토교통부" }] },
    ];

    const ordered = screeningOrder(clusters, official).map((c) => c.keyword);
    expect(ordered.length).toBe(clusters.length);

    // Actionable items and official policy releases stay ahead of rest and ephemeral wire items.
    expect(ordered.slice(0, 2)).toEqual([
      "국토부, 청약 제도 개편 세미나 개최",
      "국토부 정례 브리핑",
    ]);
    // Practical items interleave with official release items before rest.
    expect(ordered.slice(2, 4)).toEqual([
      "OO아파트 견본주택 개관, 분양가·청약 일정 공개",
      "보금자리론 금리 0.2%p 인하",
    ]);
    // Non-ephemeral rest items come before demoted ephemeral wire items.
    const restStart = ordered.indexOf("기타 일반 소식");
    const promoStart = ordered.indexOf("백화점 VIP 원데이 패스 프로모션");
    const ephemeralItems = [
      "국토부, 주택시장 전망 세미나 개최",
      "금융위, 가계대출 라운드테이블",
      "호반써밋 에디션 위례 견본주택, 개관 3일간 6000여 명 방문",
      "LH·SH, 주거복지 업무협약(MOU) 체결",
      "국토부 장관 표창 대상 수상",
      "OO은행, 금리 포럼 참가 사전 신청 접수",
    ];
    for (const item of ephemeralItems) {
      expect(ordered.indexOf(item)).toBeGreaterThan(restStart);
      expect(ordered.indexOf(item)).toBeGreaterThan(promoStart);
    }
  });

  test("trend prompts explicitly deny and discourage low-search-value ephemeral wire phrasing", () => {
    expect(TREND_SAFETY_PROMPT).toContain("세미나 개최");
    expect(TREND_SAFETY_PROMPT).toContain("라운드테이블");
    expect(TREND_SAFETY_PROMPT).toContain("견본주택 방문");
    expect(TREND_ARTICLE_PROMPT).toContain("라운드테이블");
    expect(TREND_ARTICLE_PROMPT).toContain("견본주택 방문");
  });
});

describe("audit follow-up fixes (admin inspect, sitemap cleanup abort, cutExcerpt dates)", () => {
  test("handleSeoInspect returns structured 504 on abort/timeout and 502 on upstream failure", async () => {
    const { env, ctx } = createEnv({
      ADMIN_TOKEN: "test-admin-token",
      GOOGLE_OAUTH_REFRESH_TOKEN: "refresh",
      GOOGLE_OAUTH_CLIENT_ID: "client-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
    });
    const originalFetch = globalThis.fetch;
    try {
      let mode: "timeout" | "error" = "timeout";
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("oauth2.googleapis.com/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        if (url.includes("/sitemaps")) {
          if (mode === "timeout") {
            throw new DOMException("timed out", "TimeoutError");
          }
          throw new TypeError("upstream unreachable");
        }
        return Response.json({});
      }) as typeof fetch;

      const makeReq = () =>
        new Request("https://blog.jclee.me/admin/seo/inspect", {
          method: "POST",
          headers: {
            Authorization: "Bearer test-admin-token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ urls: ["https://blog.jclee.me/"] }),
        });

      const timeoutRes = await handleAdminRequest(makeReq(), env, ctx);
      expect(timeoutRes.status).toBe(504);
      expect(await timeoutRes.json()).toEqual({ ok: false, error: "gsc-inspect-timeout" });

      mode = "error";
      const errRes = await handleAdminRequest(makeReq(), env, ctx);
      expect(errRes.status).toBe(502);
      expect(await errRes.json()).toEqual({ ok: false, error: "gsc-inspect-failed" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("runVisitorsReport stops retired sitemap cleanup and rethrows when signal aborts", async () => {
    const { env } = createEnv({
      STAGING_MODE: "false",
      GOOGLE_OAUTH_REFRESH_TOKEN: "refresh",
      GOOGLE_OAUTH_CLIENT_ID: "client-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
    });
    const controller = new AbortController();
    const deleteCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (url.includes("oauth2.googleapis.com/token")) {
          return Response.json({ access_token: "tok", expires_in: 3600 });
        }
        if (url.includes("/sitemaps") && method === "GET") {
          return Response.json({
            sitemap: [
              { path: "https://blog.jclee.me/news-sitemap.xml", errors: "0", warnings: "0" },
              {
                path: "https://blog.jclee.me/wp-sitemap-users-1.xml",
                errors: "0",
                warnings: "0",
              },
            ],
          });
        }
        if (url.includes("/sitemaps/") && method === "DELETE") {
          deleteCalls.push(url);
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        }
        return Response.json({});
      }) as typeof fetch;

      await expect(runVisitorsReport(env, controller.signal, false)).rejects.toThrow("aborted");
      expect(deleteCalls.length).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("cutExcerpt does not break inside spaced Korean dates like 2026. 12. 31.", () => {
    const firstSentence =
      "정부가 주택 청약 가점 산정 방식과 신혼부부 특별공급 소득 기준을 전면 정비하고 세부 시행령과 적용 대상을 확정해 공식 발표했습니다.";
    expect(firstSentence.length).toBeGreaterThanOrEqual(60);
    // Position "2026. 12." inside [60, 155) and "31." beyond 155 so only the date dots sit in the cut window.
    const secondClause = `${"세부 기준과 절차를 단계별로 안내하며 적용 대상 주택과 소득 요건을 함께 확인하도록 권고했습니다 "
      .repeat(3)
      .slice(
        0,
        146 - firstSentence.length,
      )}2026. 12. 31. 까지 제출된 입주자 모집 공고분부터 순차 반영되며 이후 공고는 개정 요건을 따르게 됩니다.`;
    const withEarlierSentence = `${firstSentence} ${secondClause}`;
    expect(withEarlierSentence.length).toBeGreaterThan(155);
    expect(cutExcerpt(withEarlierSentence)).toBe(firstSentence);

    const noEarlierSentence =
      "정부가 주택 청약 가점 산정 방식과 신혼부부 특별공급 소득 기준을 전면 정비하고 세부 시행령을 확정해 순차 적용할 최종 기준일과 검증 절차를 안내하는 문장입니다 "
        .repeat(2)
        .slice(0, 146) + " 2026. 12. 31. 까지 제출된 입주자 모집 공고분부터 순차 반영됩니다";
    expect(noEarlierSentence.length).toBeGreaterThan(155);
    const cut2 = cutExcerpt(noEarlierSentence);
    expect(cut2).not.toEndWith("2026.");
    expect(cut2).not.toEndWith("12.");
    expect(cut2).toEndWith("…");

    const boundaryDate = `${"가".repeat(148)} 2026. 12. 31. 까지 이어지는 긴 안내 문장입니다`;
    expect(boundaryDate.length).toBeGreaterThan(155);
    const cut3 = cutExcerpt(boundaryDate);
    expect(cut3).not.toEndWith("2026.");
    expect(cut3).toEndWith("…");
  });
});
