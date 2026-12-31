import { afterEach, describe, expect, mock, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import type { WorkerSettings } from "../src/automation/env";
import type { Article, Source } from "../src/automation/schema";
import type { Env } from "../src/types";

await mock.module("cloudflare:workers", () => ({
  DurableObject: class DurableObject<E = unknown> {
    protected ctx: DurableObjectState;
    protected env: E;
    constructor(ctx: DurableObjectState, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  WorkflowEntrypoint: class WorkflowEntrypoint<E = unknown> {
    protected ctx: ExecutionContext;
    protected env: E;
    constructor(ctx: ExecutionContext, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

await mock.module("cloudflare:workflows", () => ({
  NonRetryableError: class NonRetryableError extends Error {
    constructor(message: string, name = "NonRetryableError") {
      super(message);
      this.name = name;
    }
  },
}));

const {
  default: workerEntrypoint,
  INTERNAL_CRON_HOST,
  INTERNAL_CRON_PATH,
} = await import("../src/index");
const { buildMigrateUpsertSql, handleAdminRequest, sanitizeR2Key, verifyAdminAuth } =
  await import("../src/automation/admin");
const { extractArcFusionBody, extractNewsArticleText, extractNextRscArticleBody, fetchSource } =
  await import("../src/automation/collect");
const { classifyFailureCode, DailyArticleWorkflow, isRetryableFailure, LEASE_TTL_MS } =
  await import("../src/automation/daily-workflow");
const {
  consumeDeepResearchSse,
  deepResearchStreamUrl,
  enrichWithDeepResearch,
  rankResearchUrls,
  researchAuthorityTier,
  sanitizeResearchBrief,
} = await import("../src/automation/deep-research");
const { publishDigest } = await import("../src/automation/digest");
const { buildIndexNowTargets, cleanupStaleGscSitemaps, deleteGscSitemap, pingIndexNow } =
  await import("../src/automation/discovery");
const { parseSettings } = await import("../src/automation/env");
const {
  clusterFeedRows,
  collectFeeds,
  DEFAULT_FEEDS,
  FeedConfigItemSchema,
  parseFeedItems,
  storyTokens,
} = await import("../src/automation/feeds");
const { createServiceAccountJwt, getGoogleAccessToken } =
  await import("../src/automation/google-auth");
const {
  classifyHttpFetchError,
  isHttpTimeoutOrCancelledError,
  isIpLiteral,
  isTransientHttpNetworkError,
  redirectTarget,
  request,
  WorkerError,
} = await import("../src/automation/http");
const { bodySectionIndices, cutExcerpt, extractMarkdownLinks, renderMarkdownSafe, renderPostHtml } =
  await import("../src/automation/markdown");
const { classify, consumeChatCompletionSse, repairModelArticleOutput } =
  await import("../src/automation/model");
const {
  competition,
  cutoffs,
  extractComplexIndex,
  fetchOpenDataDocument,
  normalizeOpenDataHtmlForDiff,
  publishOpenData,
} = await import("../src/automation/opendata");
const { beginRun, bindRunCollector, record, runEvents } = await import("../src/automation/runlog");
const { clearPromptCache, seedPromptForTest } = await import("../src/automation/prompts");
const {
  ArticleIdSchema,
  ArticleSchema,
  HashSchema,
  LeaseSchema,
  sha256Hex,
  SourceIdSchema,
  SourceSchema,
} = await import("../src/automation/schema");
const { CfBlogStore, withR2Retry, WriterLockClient, WriterLockDO } =
  await import("../src/automation/storage");
const { checkPublicContent, citationLinks, unlinkedSections, validateArticle } =
  await import("../src/automation/validate");
const { parseCohortState, runVisitorsReport } = await import("../src/automation/visitors-workflow");
const { many, parseXml } = await import("../src/automation/xml");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearPromptCache();
});

function makeMockEnv(overrides: Partial<Env> = {}): Env {
  const r2Store = new Map<string, { body: Uint8Array; contentType?: string }>();
  const mockR2 = {
    async get(key: string) {
      const entry = r2Store.get(key);
      if (!entry) return null;
      return {
        body: new ReadableStream(),
        size: entry.body.byteLength,
        httpEtag: '"etag"',
        httpMetadata: { contentType: entry.contentType },
        async text() {
          return new TextDecoder().decode(entry.body);
        },
        async arrayBuffer() {
          return entry.body.buffer.slice(
            entry.body.byteOffset,
            entry.body.byteOffset + entry.body.byteLength,
          );
        },
      };
    },
    async head(key: string) {
      const entry = r2Store.get(key);
      if (!entry) return null;
      return {
        size: entry.body.byteLength,
        httpEtag: '"etag"',
        httpMetadata: { contentType: entry.contentType },
      };
    },
    async put(key: string, value: ArrayBuffer | Uint8Array | string, opts?: R2PutOptions) {
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      const contentType =
        opts?.httpMetadata && !(opts.httpMetadata instanceof Headers)
          ? opts.httpMetadata.contentType
          : undefined;
      r2Store.set(key, {
        body: bytes,
        ...(contentType !== undefined ? { contentType } : {}),
      });
      return { size: bytes.byteLength };
    },
  } as unknown as R2Bucket;

  const batchedQueries: string[] = [];
  const mockDb = {
    prepare(query: string) {
      const stmt = {
        query,
        params: [] as unknown[],
        bind(...args: unknown[]) {
          stmt.params = args;
          return stmt;
        },
        async first() {
          return { count: 0 };
        },
        async all() {
          return { results: [], success: true, meta: { changes: 0 } };
        },
        async run() {
          return { results: [], success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: readonly { query?: string }[]) {
      for (const s of stmts) {
        if (s.query) batchedQueries.push(s.query);
      }
      return stmts.map(() => ({ results: [], success: true, meta: { changes: 1 } }));
    },
  } as unknown as D1Database;

  return {
    DB: mockDb,
    MEDIA: mockR2,
    IMAGES: {} as ImagesBinding,
    WRITER_LOCK: {} as DurableObjectNamespace,
    DAILY_WORKFLOW: {} as Workflow,
    VISITORS_WORKFLOW: {} as Workflow,
    SITE_URL: "https://blog.jclee.me",
    SITE_NAME: "오늘의 온도",
    SITE_TAGLINE: "청약 일정과 대출 금리, 생활경제 소식을 정리합니다",
    GA4_MEASUREMENT_ID: "G-TEST",
    GA4_PROPERTY_ID: "properties/123",
    GSC_PROPERTY_ID: "https://blog.jclee.me/",
    ADSENSE_CLIENT: "ca-pub-test",
    NAVER_VERIFICATION: "test",
    STAGING_MODE: "false",
    FEED_TOPICS: "true",
    GOOGLE_NEWS_FALLBACK: "false",
    MAX_NEW_ARTICLES: "1",
    TOPIC_PRIORITY: "economy",
    TOPIC_EXCLUDE: "entertainment,sports,tech,life",
    TOPIC_REQUIRE_LASTING: "true",
    PUBLISH_PERIOD: "day",
    MIN_ARTICLE_CHARS: "1800",
    IMAGE_MODEL: "gemini-nano-banana-2.1",
    LLM_BASE_URL: "https://gateway.jclee.me/v1",
    LLM_MODEL: "gemini-helium",
    LLM_FALLBACK_MODEL: "ais-helium,gemini-4-neon,ais-4-neon",
    DEEP_RESEARCH_MODELS: "deep-research-preview-04-2026",
    LLM_TIMEOUT_MS: "240000",
    LLM_STRICT_JSON: "true",
    DATA_GO_KR_BASE_URL: "https://apis.data.go.kr",
    ODCLOUD_BASE_URL: "https://api.odcloud.kr/api",
    TRENDS_RSS_URL: "https://trends.google.com/trending/rss?geo=KR",
    GOOGLE_NEWS_BASE_URL: "https://news.google.com",
    SLACK_API_URL: "https://slack.com/api",
    LLM_API_KEY: "test-secret-llm-key",
    DATA_GO_KR_SERVICE_KEY: "test-secret-opendata-key",
    ADMIN_TOKEN: "super-secret-admin-token-1234",
    ...overrides,
  };
}

function makeSettings(overrides: Partial<Env> = {}): WorkerSettings {
  return parseSettings(makeMockEnv(overrides));
}

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function makeSampleSource(
  url: string,
  content: string,
  title = "공식 기사",
): Promise<Source> {
  const contentHash = await sha256Hex(content);
  const id = SourceIdSchema.parse(await sha256Hex(`${url}\n${contentHash}`));
  return SourceSchema.parse({
    id,
    url,
    title,
    fetchedAt: "2026-12-24T01:00:00.000Z",
    publishedAt: "2026-12-24T00:00:00.000Z",
    content,
    contentHash,
  });
}

async function makeSampleArticle(
  sources: readonly Source[],
  overrides: Record<string, unknown> = {},
): Promise<Article> {
  const first = sources[0];
  if (!first) throw new Error("needs at least one source");
  return ArticleSchema.parse({
    id: ArticleIdSchema.parse("daily-2026-12-24"),
    slug: "didimdol-rate-guide",
    title: "디딤돌대출 금리 조건 정리",
    description: "주택금융공사 디딤돌대출 최신 금리와 소득 기준을 정리합니다.",
    category: "economy",
    tags: ["디딤돌대출", "주택금융"],
    language: "ko",
    publishedAt: "2026-12-24T01:05:00.000Z",
    updatedAt: "2026-12-24T01:05:00.000Z",
    keyPoints: ["연 소득 구간별 금리가 달라집니다", "최장 30년 만기를 선택할 수 있습니다"],
    markdown: [
      `도입 문단에서 [공식 발표](${first.url}) 내용을 요약합니다.`,
      "",
      "## 금리 구조",
      `세부 금리는 [안내 자료](${first.url})에서 확인할 수 있습니다.`,
      "",
      "## 신청 방법",
      `신청 절차도 [공식 안내](${first.url})에 나와 있습니다.`,
    ].join("\n"),
    sources: sources.map((s) => ({
      sourceId: s.id,
      url: s.url,
      title: s.title,
      fetchedAt: s.fetchedAt,
      contentHash: s.contentHash,
    })),
    evidence: sources.map((s) => ({
      sourceId: s.id,
      quote: s.content.slice(0, 30),
    })),
    generation: {
      model: "gemini-helium",
      promptVersion: "trend-article-abcdef123456",
      generatedAt: "2026-12-24T01:04:00.000Z",
    },
    ...overrides,
  });
}

describe("xml.ts", () => {
  test("preserves string tag values like '04' and parses Atom attributes with @ prefix", () => {
    const refusal = parseXml(
      `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>04</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`,
    );
    const RefusalSchema = z.object({
      OpenAPI_ServiceResponse: z.object({
        cmmMsgHeader: z.object({ returnReasonCode: z.literal("04") }),
      }),
    });
    expect(RefusalSchema.parse(refusal).OpenAPI_ServiceResponse.cmmMsgHeader.returnReasonCode).toBe(
      "04",
    );

    const atom = parseXml(
      `<feed><entry><title type="html">제목</title><link href="https://example.com/1" rel="alternate"/></entry></feed>`,
    );
    const AtomSchema = z.object({
      feed: z.object({
        entry: many(
          z.object({
            title: z.object({ "#text": z.string(), "@type": z.string() }),
            link: many(z.object({ "@href": z.string(), "@rel": z.string() })),
          }),
        ),
      }),
    });
    const parsed = AtomSchema.parse(atom);
    expect(parsed.feed.entry).toHaveLength(1);
    expect(parsed.feed.entry[0]?.link[0]?.["@href"]).toBe("https://example.com/1");
  });

  test("many<T> normalizes undefined, empty string, single item, and arrays", () => {
    const schema = many(z.string());
    expect(schema.parse(undefined)).toEqual([]);
    expect(schema.parse("")).toEqual([]);
    expect(schema.parse("one")).toEqual(["one"]);
    expect(schema.parse(["a", "b"])).toEqual(["a", "b"]);
  });
});

describe("markdown.ts", () => {
  test("blocks raw HTML, markdown images, and javascript: links", () => {
    expect(() => renderMarkdownSafe("정상 <script>alert(1)</script>")).toThrow(WorkerError);
    expect(() => renderMarkdownSafe("본문 ![alt](https://example.com/a.png)")).toThrow(WorkerError);
    expect(() => renderMarkdownSafe("[클릭](javascript:alert(1))")).toThrow(WorkerError);
    expect(() => extractMarkdownLinks("본문 ![img](https://example.com/x.png)")).toThrow(
      WorkerError,
    );
  });

  test("extracts citation links cleanly and renders post HTML with keypoints, figures, and references", async () => {
    const source = await makeSampleSource(
      "https://www.hf.go.kr/notice/1",
      "한국주택금융공사 디딤돌대출 금리 안내 본문입니다. 연 소득 구간별 금리가 적용됩니다.",
      "주택금융공사 공지",
    );
    const article = await makeSampleArticle([source], {
      markdown: [
        `도입 [공지](${source.url})`,
        "",
        "## 첫 번째 섹션",
        `내용 [공지](${source.url})`,
        "",
        "## 두 번째 섹션",
        `내용 [공지](${source.url})`,
        "",
        "## 세 번째 섹션",
        `내용 [공지](${source.url})`,
      ].join("\n"),
    });

    const links = extractMarkdownLinks(article.markdown);
    expect(links).toHaveLength(4);
    expect(links.every((l) => l === source.url)).toBe(true);

    expect(bodySectionIndices(1)).toEqual([]);
    expect(bodySectionIndices(2)).toEqual([1]);
    expect(bodySectionIndices(3)).toEqual([1, 2]);
    expect(bodySectionIndices(4)).toEqual([1, 3]);

    const rendered = renderPostHtml(article, {
      featured: {
        id: 10,
        source_url: "https://blog.jclee.me/wp-content/uploads/cf/a-featured.webp",
        alt_text: "대표 이미지",
        caption: "대표 설명",
      },
      body: [
        {
          id: 11,
          source_url: "https://blog.jclee.me/wp-content/uploads/cf/a-body.webp",
          alt_text: "본문 1",
          caption: "본문 1 설명",
        },
        {
          id: 12,
          source_url: "https://blog.jclee.me/wp-content/uploads/cf/a-body-2.webp",
          alt_text: "본문 2",
          caption: "본문 2 설명",
        },
      ],
    });

    expect(rendered.featured_media).toBe(10);
    expect(rendered.content).toContain(
      '<div class="bm-keypoints"><p class="bm-keypoints__title">핵심 요약</p>',
    );
    expect(rendered.content).toContain('class="wp-image-11"');
    expect(rendered.content).toContain('class="wp-image-12"');
    expect(rendered.content).toContain("<h2>참고 자료</h2>");
    expect(rendered.content).toContain(`href="${source.url}"`);
    // Figure 11 sits before 2nd H2, Figure 12 sits before 3rd H2
    const fig1Idx = rendered.content.indexOf("wp-image-11");
    const h2SecondIdx = rendered.content.indexOf("<h2>두 번째 섹션</h2>");
    const fig2Idx = rendered.content.indexOf("wp-image-12");
    const h2ThirdIdx = rendered.content.indexOf("<h2>세 번째 섹션</h2>");
    expect(fig1Idx).toBeLessThan(h2SecondIdx);
    expect(h2SecondIdx).toBeLessThan(fig2Idx);
    expect(fig2Idx).toBeLessThan(h2ThirdIdx);

    const longText = "첫 문장입니다. ".repeat(30);
    expect(cutExcerpt(longText).length).toBeLessThanOrEqual(155);
  });
});

describe("model.ts SSE streaming, fallback, and output repair", () => {
  test("consumeChatCompletionSse assembles delta chunks, ignores keep-alive comments, and stops at [DONE]", async () => {
    const sse = streamFromChunks([
      ": keep-alive\n\n",
      'data: {"choices":[{"delta":{"content":"{\\"decisions\\":["}}]}\n\n',
      ": heartbeat\n\n",
      'data: {"choices":[{"delta":{"content":"{\\"keyword\\":\\"청약\\",\\"allow\\":true}"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"]}"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const text = await consumeChatCompletionSse(sse);
    expect(JSON.parse(text)).toEqual({ decisions: [{ keyword: "청약", allow: true }] });
  });

  test("consumeChatCompletionSse throws model-output-truncated on finish_reason=length", async () => {
    const sse = streamFromChunks([
      'data: {"choices":[{"delta":{"content":"{\\"partial\\":true"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    await expect(consumeChatCompletionSse(sse)).rejects.toMatchObject({
      code: "model-output-truncated",
    });
  });

  test("classify uses stream: true and falls back through LLM_FALLBACK_MODEL chain on HTTP 502", async () => {
    await seedPromptForTest("trend-safety.md", "Classify topics.");
    const env = makeMockEnv();
    const settings = parseSettings(env);
    const seenRequests: { model: string; stream: boolean }[] = [];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
        stream: boolean;
      };
      seenRequests.push({ model: body.model, stream: body.stream });
      if (body.model !== "ais-4-neon") {
        return new Response("upstream bad gateway", { status: 502 });
      }
      const stream = streamFromChunks([
        'data: {"choices":[{"delta":{"content":"{\\"decisions\\":[{\\"keyword\\":\\"청약 일정\\",\\"allow\\":true,\\"category\\":\\"economy\\",\\"lasting\\":true}]}"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]);
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    const decisions = await classify(
      [{ keyword: "청약 일정", headlines: ["이번 주 청약 일정 공개"] }],
      settings,
      env.MEDIA,
      AbortSignal.timeout(10_000),
    );
    expect(seenRequests).toEqual([
      { model: "gemini-helium", stream: true },
      { model: "ais-helium", stream: true },
      { model: "gemini-4-neon", stream: true },
      { model: "ais-4-neon", stream: true },
    ]);
    expect(decisions.get("청약 일정")).toEqual({ category: "economy", lasting: true });
  });

  test("classify fails fast on HTTP 401 and 403 without trying fallback models", async () => {
    await seedPromptForTest("trend-safety.md", "Classify topics.");
    const env = makeMockEnv();
    const settings = parseSettings(env);

    for (const status of [401, 403] as const) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response("auth rejected", { status });
      }) as unknown as typeof fetch;

      await expect(
        classify(
          [{ keyword: "청약 일정", headlines: ["이번 주 청약 일정 공개"] }],
          settings,
          env.MEDIA,
          AbortSignal.timeout(10_000),
        ),
      ).rejects.toMatchObject({ code: `http-${status}` });
      expect(calls).toBe(1);
    }
  });

  test("repairModelArticleOutput restores canonical sources and filters non-verbatim quotes & placeholders", async () => {
    const src = await makeSampleSource(
      "https://www.hf.go.kr/loan/2026",
      "한국주택금융공사는 2026년 디딤돌대출 기본 금리를 연 2.65%에서 3.55%로 유지한다고 밝혔다.",
      "주택금융공사 공식 안내",
    );
    const rawModelReply = JSON.stringify({
      outline: ["개요", "금리"],
      article: {
        id: "daily-2026-12-24",
        slug: "didimdol-loan-2026",
        title: "2026년 디딤돌대출 금리 안내",
        description: "디딤돌대출 금리 구간 정리",
        category: "economy",
        tags: ["디딤돌대출"],
        language: "ko",
        publishedAt: "2026-12-24T01:05:00.000Z",
        updatedAt: "2026-12-24T01:05:00.000Z",
        keyPoints: [
          "출처가 전하는 가장 중요한 사실 한 줄",
          "기본 금리는 연 2.65%부터 적용됩니다",
          "소득 구간에 따라 금리가 달라집니다",
        ],
        markdown: `안내에 따르면 [주택금융공사](${src.url}) 금리가 유지됩니다.`,
        sources: [
          {
            sourceId: src.id,
            // Model mangled the URL and title — must be restored from template!
            url: `[${src.url}](${src.url})`,
            title: "변조된 제목",
            fetchedAt: "invalid",
            contentHash: "0".repeat(64),
          },
        ],
        evidence: [{ sourceId: src.id, quote: "원문에 없는 지어낸 인용문입니다." }],
        generation: {
          model: "gemini-helium",
          promptVersion: "trend-article-1234567890ab",
          generatedAt: "2026-12-24T01:05:00.000Z",
        },
      },
    });

    const repaired = repairModelArticleOutput(rawModelReply, {
      inputSources: [src],
      templateSources: [
        {
          sourceId: src.id,
          url: src.url,
          title: src.title,
          fetchedAt: src.fetchedAt,
          contentHash: src.contentHash,
        },
      ],
      templateEvidence: [{ sourceId: src.id, quote: src.content.slice(0, 40) }],
    });

    expect(repaired.article.sources[0]?.url).toBe(src.url);
    expect(repaired.article.sources[0]?.title).toBe(src.title);
    expect(repaired.article.evidence).toEqual([
      { sourceId: src.id, quote: src.content.slice(0, 40) },
    ]);
    expect(repaired.article.keyPoints).toEqual([
      "기본 금리는 연 2.65%부터 적용됩니다",
      "소득 구간에 따라 금리가 달라집니다",
    ]);
  });
});

describe("deep-research.ts SSE parsing and URL ranking", () => {
  test("skips : keep-alive comments, ignores thought parts, and extracts citations", async () => {
    const sse = streamFromChunks([
      ": ping 1\n\n",
      ": ping 2\r\n\r\n",
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "internal thinking...", thought: true },
                { text: "공식 기준 요약입니다. " },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://www.molit.go.kr/notice/1", title: "국토교통부" } },
              ],
            },
            content: {
              parts: [{ text: "자세한 내용은 https://www.hf.go.kr/info에서 확인합니다." }],
            },
          },
        ],
      })}\n\n`,
    ]);

    const report = await consumeDeepResearchSse(sse, "deep-research-preview-04-2026");
    expect(report.reportMarkdown).toBe(
      "공식 기준 요약입니다. 자세한 내용은 https://www.hf.go.kr/info에서 확인합니다.",
    );
    expect(report.citations.map((c) => c.url)).toEqual([
      "https://www.molit.go.kr/notice/1",
      "https://www.hf.go.kr/info",
    ]);
    expect(
      deepResearchStreamUrl("https://gateway.jclee.me/v1", "deep-research-preview-04-2026"),
    ).toBe(
      "https://gateway.jclee.me/v1beta/models/deep-research-preview-04-2026:streamGenerateContent?alt=sse",
    );
  });

  test("handles embedded SSE error payloads cleanly", async () => {
    const sse = streamFromChunks([
      ": keep-alive\n\n",
      `data: ${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota_exhausted" } })}\n\n`,
    ]);
    await expect(
      consumeDeepResearchSse(sse, "deep-research-preview-04-2026"),
    ).rejects.toMatchObject({
      code: "http-429",
    });
  });

  test("sanitizes research brief and ranks .go.kr / .or.kr first", () => {
    const brief = sanitizeResearchBrief(
      "요약 본문 [cite: 1] [국토부](https://www.molit.go.kr/a) https://example.com/b\n\n**Sources:**\n- https://a.com",
    );
    expect(brief).toBe("요약 본문 국토부");

    expect(researchAuthorityTier("https://www.molit.go.kr/a")).toBe(0);
    expect(researchAuthorityTier("https://www.applyhome.co.kr/a")).toBe(0);
    expect(researchAuthorityTier("https://www.kdi.re.kr/a")).toBe(1);
    expect(researchAuthorityTier("https://www.news.example.com/a")).toBe(2);

    const ranked = rankResearchUrls([
      { url: "https://news.example.com/1", title: "news" },
      { url: "https://www.kdi.re.kr/1", title: "kdi" },
      { url: "https://www.molit.go.kr/1", title: "molit" },
    ]);
    expect(ranked.map((r) => r.title)).toEqual(["molit", "kdi", "news"]);
  });
});

describe("validate.ts", () => {
  test("rejects secrets, internal metadata, unsafe markdown, unsupported links, and unlinked sections", async () => {
    const settings = makeSettings();
    const source = await makeSampleSource(
      "https://www.hf.go.kr/loan/1",
      "주택금융공사 금리 발표 원문입니다. 충분히 긴 내용입니다.",
    );

    const clean = await makeSampleArticle([source]);
    expect(() => checkPublicContent(clean, settings)).not.toThrow();
    expect(citationLinks(clean).has(source.url)).toBe(true);
    expect(unlinkedSections(clean)).toEqual([]);

    const withSecret = await makeSampleArticle([source], {
      description: `비밀키 ${settings.LLM_API_KEY} 노출`,
    });
    expect(() => checkPublicContent(withSecret, settings)).toThrow(
      expect.objectContaining({ code: "secret-in-output" }),
    );

    const withModelName = await makeSampleArticle([source], {
      markdown: `이 글은 gemini-helium 모델로 작성되었고 [출처](${source.url})를 참고했습니다.`,
    });
    expect(() => checkPublicContent(withModelName, settings)).toThrow(
      expect.objectContaining({ code: "internal-metadata-in-output" }),
    );

    const withFallbackModelName = await makeSampleArticle([source], {
      markdown: `이 글은 ais-4-neon 모델로 작성되었고 [출처](${source.url})를 참고했습니다.`,
    });
    expect(() => checkPublicContent(withFallbackModelName, settings)).toThrow(
      expect.objectContaining({ code: "internal-metadata-in-output" }),
    );

    const withHash = await makeSampleArticle([source], {
      markdown: `해시 ${HashSchema.parse("a".repeat(64))} 그리고 [출처](${source.url})`,
    });
    expect(() => checkPublicContent(withHash, settings)).toThrow(
      expect.objectContaining({ code: "internal-metadata-in-output" }),
    );

    const withForeignLink = await makeSampleArticle([source], {
      markdown: `[출처](${source.url}) 및 [외부](https://evil.example.com/x)`,
    });
    expect(() => citationLinks(withForeignLink)).toThrow(
      expect.objectContaining({ code: "unsupported-link" }),
    );

    const unlinked = await makeSampleArticle([source], {
      markdown: `도입 [출처](${source.url})\n\n## 링크 없는 섹션\n여기는 링크가 없습니다.`,
    });
    expect(unlinkedSections(unlinked)).toEqual(["링크 없는 섹션"]);
  });
});

describe("admin.ts auth, key sanitization, and migration", () => {
  test("fails closed when ADMIN_TOKEN is unset or mismatched", async () => {
    const noTokenEnv = makeMockEnv({ ADMIN_TOKEN: "" });
    const reqWithToken = new Request("https://blog.jclee.me/admin/health", {
      headers: { Authorization: "Bearer anything" },
    });
    expect(await verifyAdminAuth(reqWithToken, noTokenEnv)).toBe(false);

    const env = makeMockEnv({ ADMIN_TOKEN: "expected-secret-token" });
    const wrongReq = new Request("https://blog.jclee.me/admin/health", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(await verifyAdminAuth(wrongReq, env)).toBe(false);

    const res401 = await handleAdminRequest(wrongReq, env, {} as ExecutionContext);
    expect(res401.status).toBe(401);

    const okReq = new Request("https://blog.jclee.me/admin/health", {
      headers: { Authorization: "Bearer expected-secret-token" },
    });
    expect(await verifyAdminAuth(okReq, env)).toBe(true);
    const res200 = await handleAdminRequest(okReq, env, {} as ExecutionContext);
    expect(res200.status).toBe(200);
    const health = (await res200.json()) as {
      ok: boolean;
      hasLlmKey: boolean;
      llm: {
        baseUrl: string;
        model: string;
        fallbackModels: string[];
        imageModel: string;
        deepResearchModels: string[];
      };
    };
    expect(health.ok).toBe(true);
    expect(health.hasLlmKey).toBe(true);
    expect(health.llm).toEqual({
      baseUrl: "https://gateway.jclee.me/v1",
      model: "gemini-helium",
      fallbackModels: ["ais-helium", "gemini-4-neon", "ais-4-neon"],
      imageModel: "gemini-nano-banana-2.1",
      deepResearchModels: ["deep-research-preview-04-2026"],
    });
  });

  test("POST /admin/trigger/probe-llm reports served parity, missing models, and auth failures", async () => {
    const env = makeMockEnv({ ADMIN_TOKEN: "tok" });
    const req = () =>
      new Request("https://blog.jclee.me/admin/trigger/probe-llm", {
        method: "POST",
        headers: { Authorization: "Bearer tok" },
      });

    // All configured models served
    let seenUrl = "";
    let seenAuth = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenAuth = new Headers(init?.headers).get("Authorization") ?? "";
      return Response.json({
        data: [
          { id: "gemini-helium" },
          { id: "ais-helium" },
          { id: "gemini-4-neon" },
          { id: "ais-4-neon" },
          { id: "gemini-nano-banana-2.1" },
          { id: "deep-research-preview-04-2026" },
        ],
      });
    }) as unknown as typeof fetch;

    const okRes = await handleAdminRequest(req(), env, {} as ExecutionContext);
    expect(okRes.status).toBe(200);
    expect(seenUrl).toBe("https://gateway.jclee.me/v1/models");
    expect(seenAuth).toBe(`Bearer ${env.LLM_API_KEY}`);
    expect(await okRes.json()).toEqual({
      ok: true,
      job: "probe-llm",
      baseUrl: "https://gateway.jclee.me/v1",
      servedCount: 6,
      configured: [
        "gemini-helium",
        "ais-helium",
        "gemini-4-neon",
        "ais-4-neon",
        "gemini-nano-banana-2.1",
        "deep-research-preview-04-2026",
      ],
      missing: [],
    });

    // Missing model
    globalThis.fetch = (async () =>
      Response.json({ data: [{ id: "gemini-helium" }] })) as unknown as typeof fetch;
    const missingRes = await handleAdminRequest(req(), env, {} as ExecutionContext);
    expect(missingRes.status).toBe(502);
    const missingBody = (await missingRes.json()) as { ok: boolean; missing: string[] };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.missing).toEqual([
      "ais-helium",
      "gemini-4-neon",
      "ais-4-neon",
      "gemini-nano-banana-2.1",
      "deep-research-preview-04-2026",
    ]);

    // Auth rejection
    globalThis.fetch = (async () =>
      new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    const authRes = await handleAdminRequest(req(), env, {} as ExecutionContext);
    expect(authRes.status).toBe(502);
    expect(await authRes.json()).toEqual({
      ok: false,
      job: "probe-llm",
      baseUrl: "https://gateway.jclee.me/v1",
      error: "http-401",
    });

    // Missing LLM_API_KEY fails locally with 500
    const noKeyEnv = makeMockEnv({ ADMIN_TOKEN: "tok", LLM_API_KEY: "" });
    const noKeyRes = await handleAdminRequest(req(), noKeyEnv, {} as ExecutionContext);
    expect(noKeyRes.status).toBe(500);
    expect(await noKeyRes.json()).toEqual({
      ok: false,
      job: "probe-llm",
      baseUrl: "https://gateway.jclee.me/v1",
      error: "model-not-configured",
    });
  });

  test("sanitizeR2Key blocks path traversal and control characters", () => {
    expect(sanitizeR2Key("wp-content/uploads/2026/12/a.webp")).toBe(
      "wp-content/uploads/2026/12/a.webp",
    );
    expect(sanitizeR2Key("assets/prompts/article.md")).toBe("assets/prompts/article.md");
    expect(sanitizeR2Key("../etc/passwd")).toBeNull();
    expect(sanitizeR2Key("wp-content/../secret")).toBeNull();
    expect(sanitizeR2Key("/leading/slash")).toBeNull();
    expect(sanitizeR2Key("trailing/slash/")).toBeNull();
    expect(sanitizeR2Key("bad\\backslash")).toBeNull();
    expect(sanitizeR2Key("bad%00null")).toBeNull();
    expect(sanitizeR2Key("")).toBeNull();
  });

  test("migrates allow-listed tables and handles media delta skip", async () => {
    const env = makeMockEnv({ ADMIN_TOKEN: "tok" });
    const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };

    const badTable = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/migrate/db", {
        method: "POST",
        headers,
        body: JSON.stringify({ table: "sqlite_master", rows: [{ name: "x" }] }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(badTable.status).toBe(400);

    const badCol = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/migrate/db", {
        method: "POST",
        headers,
        body: JSON.stringify({ table: "tags", rows: [{ id: 1, evil_col: "drop" }] }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(badCol.status).toBe(400);

    const okDb = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/migrate/db", {
        method: "POST",
        headers,
        body: JSON.stringify({ table: "tags", rows: [{ id: 1, slug: "loan", name: "대출" }] }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(okDb.status).toBe(200);
    expect(await okDb.json()).toEqual({ ok: true, table: "tags", upserted: 1 });

    // Upload media, then delta-skip when size matches
    const upload = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/migrate/media/assets/prompts/article.md", {
        method: "PUT",
        headers: { Authorization: "Bearer tok", "Content-Type": "text/markdown" },
        body: "hello prompt",
      }),
      env,
      {} as ExecutionContext,
    );
    expect(upload.status).toBe(200);
    expect(await upload.json()).toEqual({
      status: "uploaded",
      key: "assets/prompts/article.md",
      size: 12,
    });

    const skipped = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/migrate/media/assets/prompts/article.md", {
        method: "PUT",
        headers: {
          Authorization: "Bearer tok",
          "x-if-size-matches": "12",
        },
        body: "hello prompt",
      }),
      env,
      {} as ExecutionContext,
    );
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toEqual({
      status: "skipped",
      key: "assets/prompts/article.md",
      size: 12,
    });
  });
});

describe("google-auth.ts", () => {
  test("creates a cryptographically valid RS256 Service Account JWT via WebCrypto", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );

    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    let b64 = "";
    for (const byte of pkcs8) b64 += String.fromCharCode(byte);
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(b64)}\n-----END PRIVATE KEY-----`;

    const jwt = await createServiceAccountJwt({
      clientEmail: "blog-sa@example.iam.gserviceaccount.com",
      privateKeyPem: pem,
      nowSec: 1_700_000_000,
    });

    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) throw new Error("malformed jwt");

    const decodeB64Url = (s: string) => {
      const padded =
        s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4);
      const bin = atob(padded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    };

    const header = JSON.parse(new TextDecoder().decode(decodeB64Url(headerB64))) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(decodeB64Url(payloadB64))) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload.iss).toBe("blog-sa@example.iam.gserviceaccount.com");
    expect(payload.exp - payload.iat).toBe(3600);

    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      decodeB64Url(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
    expect(verified).toBe(true);

    // Returns null cleanly when no credentials are configured
    const envNoGoogle = makeMockEnv();
    expect(await getGoogleAccessToken(envNoGoogle, AbortSignal.timeout(5_000))).toBeNull();
  });
});

describe("feeds.ts", () => {
  test("contains 26 feeds and uses direct view.asiae.co.kr RSS URL for 아시아경제", () => {
    expect(DEFAULT_FEEDS).toHaveLength(26);
    const asiae = DEFAULT_FEEDS.find((f) => f.outlet === "아시아경제");
    expect(asiae?.url).toBe("https://view.asiae.co.kr/rss/all.htm");
  });

  test("clusters multi-outlet stories and parses RSS + policy-news feeds", async () => {
    expect(storyTokens("2026년 수도권 청약 일정 대폭 개편")).toEqual([
      "수도권",
      "청약",
      "일정",
      "대폭",
      "개편",
    ]);

    const now = Date.now();
    const clusters = clusterFeedRows([
      {
        url: "https://a.example.com/1",
        outlet: "연합뉴스",
        title: "수도권 아파트 청약 가점 기준 개편 추진",
        publishedAt: now - 1000,
      },
      {
        url: "https://b.example.com/2",
        outlet: "한국경제",
        title: "수도권 아파트 청약 가점 기준 개편 발표",
        publishedAt: now - 2000,
      },
      {
        url: "https://c.example.com/3",
        outlet: "매일경제",
        title: "단독 기사 다른 주제 이야기",
        publishedAt: now - 3000,
      },
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.news).toHaveLength(2);

    const policyXml = `<?xml version="1.0" encoding="UTF-8"?>
      <response>
        <header><resultCode>0</resultCode></header>
        <body>
          <NewsItem>
            <Title>청년 주택드림 청약통장 확대</Title>
            <OriginalUrl>https://www.korea.kr/news/policyNewsView.do?newsId=123&amp;call_from=rsslink</OriginalUrl>
            <ApproveDate>12/24/2026 09:00:00</ApproveDate>
            <SubTitle1>국토교통부 발표</SubTitle1>
          </NewsItem>
        </body>
      </response>`;
    const settings = makeSettings();
    const parsed = await parseFeedItems(policyXml, settings, Date.parse("2026-12-24T05:00:00Z"));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.url).toBe("https://www.korea.kr/news/policyNewsView.do?newsId=123");
  });
});

describe("opendata.ts", () => {
  test("retries apis.data.go.kr returnReasonCode 04 up to 3 attempts and succeeds on recovery", async () => {
    const settings = makeSettings();
    let calls = 0;
    const refusal04 = `<?xml version="1.0" encoding="UTF-8"?>
      <OpenAPI_ServiceResponse>
        <cmmMsgHeader><returnReasonCode>04</returnReasonCode></cmmMsgHeader>
      </OpenAPI_ServiceResponse>`;
    const validXml = `<?xml version="1.0" encoding="UTF-8"?>
      <response><body><item><applyDy>20261201</applyDy></item></body></response>`;

    globalThis.fetch = (async () => {
      calls++;
      return new Response(calls < 3 ? refusal04 : validXml, { status: 200 });
    }) as unknown as typeof fetch;

    const doc = await fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
      settings,
      signal: AbortSignal.timeout(5_000),
      key: "test-key",
    });
    expect(calls).toBe(3);
    expect(doc).toHaveProperty("response");
  });

  test("fails after 3 consecutive returnReasonCode 04 refusals and fails immediately on code 30", async () => {
    const settings = makeSettings();
    let calls = 0;
    const refusal04 = `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>04</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(refusal04, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      fetchOpenDataDocument("/B551408/rent-loan-rate-info/rate-list", {
        settings,
        signal: AbortSignal.timeout(5_000),
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "data-go-kr-refused-04", transient: true });
    expect(calls).toBe(3);

    calls = 0;
    const refusal30 = `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(refusal30, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      fetchOpenDataDocument("/B551408/rent-loan-rate-info/rate-list", {
        settings,
        signal: AbortSignal.timeout(5_000),
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "data-go-kr-refused-30", transient: false });
    expect(calls).toBe(1);
  });

  test("retries transient HTTP timeout, network error, and 503 up to 3 attempts and fails fast on 403 or outer abort", async () => {
    const settings = makeSettings();
    const validXml = `<?xml version="1.0" encoding="UTF-8"?>
      <response><body><item><applyDy>20261229</applyDy></item></body></response>`;

    // 1) Timeout on attempt 1 -> 503 on attempt 2 -> success on attempt 3
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw new DOMException("The operation timed out.", "TimeoutError");
      if (calls === 2) return new Response("service unavailable", { status: 503 });
      return new Response(validXml, { status: 200 });
    }) as unknown as typeof fetch;

    beginRun();
    const doc = await fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
      settings,
      signal: AbortSignal.timeout(5_000),
      key: "test-key",
    });
    expect(calls).toBe(3);
    expect(doc).toHaveProperty("response");
    expect(runEvents().filter((e) => e.code === "opendata-retry")).toHaveLength(2);

    // 2) 3 consecutive timeouts fail with http-timeout-or-cancelled
    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    await expect(
      fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
        settings,
        signal: AbortSignal.timeout(5_000),
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "http-timeout-or-cancelled", transient: true });
    expect(calls).toBe(3);

    // 3) Non-transient HTTP 403 fails immediately without retry
    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    await expect(
      fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
        settings,
        signal: AbortSignal.timeout(5_000),
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "http-403", transient: false });
    expect(calls).toBe(1);

    // 4) Outer signal already aborted must fail fast without calling fetch or retrying
    calls = 0;
    const outer = new AbortController();
    outer.abort(new DOMException("deadline exceeded", "TimeoutError"));
    globalThis.fetch = (async () => {
      calls++;
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;

    await expect(
      fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
        settings,
        signal: outer.signal,
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "http-timeout-or-cancelled", transient: true });
    expect(calls).toBe(0);

    // 5) Outer signal aborted during backoff cancels before attempt 2
    calls = 0;
    const midAbort = new AbortController();
    globalThis.fetch = (async () => {
      calls++;
      setTimeout(() => midAbort.abort(new DOMException("cancelled", "AbortError")), 20);
      throw new TypeError("network socket hang up");
    }) as unknown as typeof fetch;

    const abortStart = performance.now();
    await expect(
      fetchOpenDataDocument("/B551408/didimdol-loan-rate/didimdol-info", {
        settings,
        signal: midAbort.signal,
        key: "test-key",
      }),
    ).rejects.toMatchObject({ code: "http-network-or-redirect", transient: true });
    expect(calls).toBe(1);
    expect(performance.now() - abortStart).toBeLessThan(400);
  });

  test("publishOpenData recovers transient didimdol timeout & odcloud 503, preserves block order, and logs failures cleanly", async () => {
    const { Database } = await import("bun:sqlite");
    const schemaSql = await Bun.file(
      new URL("../migrations/0001_initial.sql", import.meta.url),
    ).text();
    const sqlite = new Database(":memory:");
    sqlite.exec(schemaSql);
    const wrapStmt = (sql: string, params: unknown[] = []) => ({
      bind(...args: unknown[]) {
        return wrapStmt(sql, args);
      },
      async first<T = unknown>(): Promise<T | null> {
        return (sqlite.query(sql).get(...(params as never[])) as T | null | undefined) ?? null;
      },
      async all<T = unknown>() {
        return {
          results: sqlite.query(sql).all(...(params as never[])) as T[],
          success: true,
          meta: { changes: 0 },
        };
      },
      async run() {
        const info = sqlite.query(sql).run(...(params as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    });
    const db = {
      prepare: (sql: string) => wrapStmt(sql),
      batch: async (stmts: readonly ReturnType<typeof wrapStmt>[]) =>
        Promise.all(stmts.map((s) => s.run())),
    } as unknown as D1Database;

    const didimdolXml = `<response><body><item>
      <applyDy>20261201</applyDy>
      <interest_10y_2000>2.85</interest_10y_2000><interest_15y_2000>2.95</interest_15y_2000>
      <interest_20y_2000>3.05</interest_20y_2000><interest_30y_2000>3.10</interest_30y_2000>
      <interest_10y_4000>3.20</interest_10y_4000><interest_15y_4000>3.30</interest_15y_4000>
      <interest_20y_4000>3.40</interest_20y_4000><interest_30y_4000>3.45</interest_30y_4000>
      <interest_10y_6000>3.55</interest_10y_6000><interest_15y_6000>3.65</interest_15y_6000>
      <interest_20y_6000>3.75</interest_20y_6000><interest_30y_6000>3.80</interest_30y_6000>
    </item></body></response>`;
    const jeonseXml = `<response><body><items><item>
      <organId>국민은행</organId><bssYmdStart>20261123</bssYmdStart><bssYmdEnd>20261129</bssYmdEnd><interest4_1>3.85</interest4_1>
    </item></items></body></response>`;
    const announcementRow = {
      HOUSE_MANAGE_NO: "2026000001",
      PBLANC_NO: "2026000001",
      HOUSE_NM: "테스트 아파트",
      HOUSE_DTL_SECD_NM: "민영",
      SUBSCRPT_AREA_CODE_NM: "서울",
      HSSPLY_ADRES: "서울특별시 강남구 테스트로 1",
      TOT_SUPLY_HSHLDCO: 100,
      RCEPT_BGNDE: "2026-12-28",
      RCEPT_ENDDE: "2026-12-30",
      PRZWNER_PRESNATN_DE: "2027-01-06",
    };

    const counts: Record<string, number> = {};
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      counts[url.pathname] = (counts[url.pathname] ?? 0) + 1;
      const n = counts[url.pathname] ?? 1;
      if (url.pathname.endsWith("/getAPTLttotPblancDetail")) {
        if (n === 1) return new Response("bad gateway", { status: 503 });
        return Response.json({ data: [announcementRow], matchCount: 1, page: 1, currentCount: 1 });
      }
      if (url.pathname.endsWith("/getAPTLttotPblancMdl")) {
        return Response.json({
          data: [{ HOUSE_TY: "084.94A", LTTOT_TOP_AMOUNT: 85000 }],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/getAPTApsPrzwnerStat")) {
        return Response.json({
          data: [
            {
              STAT_DE: "202611",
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
      if (url.pathname.endsWith("/didimdol-info")) {
        if (n === 1) throw new DOMException("timed out", "TimeoutError");
        return new Response(didimdolXml, { status: 200 });
      }
      if (url.pathname.endsWith("/rate-list")) {
        return new Response(jeonseXml, { status: 200 });
      }
      return Response.json({ data: [], matchCount: 0, page: 1, currentCount: 0 });
    }) as unknown as typeof fetch;

    const env = makeMockEnv({ DB: db, STAGING_MODE: "true" });
    beginRun();
    const res = await publishOpenData(env, AbortSignal.timeout(10_000));
    expect(res.published).toEqual([
      "housing-schedule",
      "housing-scores",
      "loan-didimdol",
      "loan-jeonse",
    ]);
    expect(res.failed).toEqual([]);
    expect(counts["/B551408/didimdol-loan-rate/didimdol-info"]).toBe(2);
    expect(counts["/api/ApplyhomeInfoDetailSvc/v1/getAPTLttotPblancDetail"]).toBe(2);

    // Persistent didimdol timeout records failure event and queues Cloudflare Worker alert (not k3s blog-opendata)
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith("/didimdol-info")) {
        throw new DOMException("timed out", "TimeoutError");
      }
      if (url.pathname.endsWith("/rate-list")) {
        return new Response(jeonseXml, { status: 200 });
      }
      if (url.pathname.endsWith("/getAPTLttotPblancDetail")) {
        return Response.json({ data: [announcementRow], matchCount: 1, page: 1, currentCount: 1 });
      }
      if (url.pathname.endsWith("/getAPTLttotPblancMdl")) {
        return Response.json({
          data: [{ HOUSE_TY: "084.94A", LTTOT_TOP_AMOUNT: 85000 }],
          matchCount: 1,
          page: 1,
          currentCount: 1,
        });
      }
      if (url.pathname.endsWith("/getAPTApsPrzwnerStat")) {
        return Response.json({
          data: [
            {
              STAT_DE: "202611",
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
      return Response.json({ data: [], matchCount: 0, page: 1, currentCount: 0 });
    }) as unknown as typeof fetch;

    beginRun();
    const failRes = await publishOpenData(env, AbortSignal.timeout(10_000));
    expect(failRes.published).toEqual(["housing-schedule", "housing-scores", "loan-jeonse"]);
    expect(failRes.failed).toEqual([{ block: "loan-didimdol", code: "http-timeout-or-cancelled" }]);
    expect(runEvents().some((e) => e.code === "opendata-block-failed")).toBe(true);
    const pending = await db
      .prepare("SELECT block, message FROM opendata_pending_alert WHERE block = ?")
      .bind("loan-didimdol")
      .first<{ block: string; message: string }>();
    expect(pending?.block).toBe("loan-didimdol");
    expect(pending?.message).toContain("Cloudflare Worker(blog)");
    expect(pending?.message).not.toContain("blog-opendata");
  });

  test("parseSettings forwards optional HTTP_TIMEOUT_MS and defaults to 15000", () => {
    expect(makeSettings().HTTP_TIMEOUT_MS).toBe(15_000);
    expect(makeSettings({ HTTP_TIMEOUT_MS: "25000" }).HTTP_TIMEOUT_MS).toBe(25_000);
  });

  test("extractComplexIndex, competition, and cutoffs work accurately", async () => {
    const html = `<article id="housing-week-2026-12-21-100-200" data-complex-key="100-200" data-complex-name="래미안 테스트"></article>`;
    const index = await extractComplexIndex(html);
    expect(index).toEqual([
      { name: "래미안 테스트", key: "100-200", id: "housing-week-2026-12-21-100-200" },
    ]);

    const comp = competition([
      { type: "084.94A", rank: 1, supply: 10, applications: 50 },
      { type: "084.94A", rank: 1, supply: 10, applications: 30 },
    ]);
    expect(comp?.rate).toBe(8);

    const cut = cutoffs([
      { type: "084.94A", residence: "해당지역", lowest: 62, highest: 74 },
      { type: "084.94A", residence: "기타지역", lowest: 70, highest: 79 },
    ]);
    expect(cut?.lowest).toBe(62);
    expect(cut?.highest).toBe(74);
  });
});

describe("http.ts & discovery.ts safety", () => {
  test("same-domain redirect check allows subdomain shift and blocks IP literals / cross-domain", () => {
    const orig = new URL("https://www.asiae.co.kr/rss/all.htm");
    expect(redirectTarget(orig, orig, "https://view.asiae.co.kr/rss/all.htm").href).toBe(
      "https://view.asiae.co.kr/rss/all.htm",
    );
    expect(() => redirectTarget(orig, orig, "https://evil.example.com/x")).toThrow(WorkerError);
    expect(() => redirectTarget(orig, orig, "https://127.0.0.1/x")).toThrow(WorkerError);
    expect(() => redirectTarget(orig, orig, "https://user:pass@view.asiae.co.kr/rss")).toThrow(
      WorkerError,
    );
    expect(isIpLiteral("127.0.0.1")).toBe(true);
    expect(isIpLiteral("[::1]")).toBe(true);
    expect(isIpLiteral("view.asiae.co.kr")).toBe(false);
  });

  test("IndexNow targets exclude root / from Naver Search Advisor", () => {
    const targets = buildIndexNowTargets(
      "https://blog.jclee.me",
      ["https://blog.jclee.me/post-1/", "https://blog.jclee.me/"],
      true,
    );
    expect(targets["https://api.indexnow.org/indexnow"]).toEqual([
      "https://blog.jclee.me/post-1/",
      "https://blog.jclee.me/",
    ]);
    expect(targets["https://searchadvisor.naver.com/indexnow"]).toEqual([
      "https://blog.jclee.me/post-1/",
    ]);
  });
});

describe("WriterLockDO & VisitorsReportWorkflow", () => {
  test("WriterLockDO enforces single-writer lock with heartbeat and release", async () => {
    let row: { singleton: number; token: string; owner: string; expires_at: number } | null = null;
    const fakeState = {
      storage: {
        sql: {
          exec(query: string, ...params: unknown[]) {
            const q = query.trim().toUpperCase();
            if (q.startsWith("SELECT")) {
              return { toArray: () => (row ? [row] : []) };
            }
            if (q.startsWith("INSERT")) {
              row = {
                singleton: 1,
                token: String(params[0]),
                owner: String(params[1]),
                expires_at: Number(params[2]),
              };
            } else if (q.startsWith("UPDATE") && row && row.token === String(params[1])) {
              row = { ...row, expires_at: Number(params[0]) };
            } else if (q.startsWith("DELETE") && row && row.token === String(params[0])) {
              row = null;
            }
            return { toArray: () => [] };
          },
        },
      },
    } as unknown as DurableObjectState;

    const lockDo = new WriterLockDO(fakeState, makeMockEnv());
    const first = await lockDo.acquire("daily:2026-12-24", 60_000);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected lock acquire");

    // Second acquire while active fails with owner
    const second = await lockDo.acquire("daily:other", 60_000);
    expect(second.ok).toBe(false);

    // Heartbeat with wrong token fails, right token succeeds
    expect((await lockDo.heartbeat(crypto.randomUUID(), 60_000)).ok).toBe(false);
    expect((await lockDo.heartbeat(first.token, 120_000)).ok).toBe(true);

    // Release frees the lock
    expect((await lockDo.release(first.token)).ok).toBe(true);
    const third = await lockDo.acquire("daily:other", 60_000);
    expect(third.ok).toBe(true);
  });

  test("runVisitorsReport returns credentials-missing cleanly when Google credentials are absent", async () => {
    const res = await runVisitorsReport(makeMockEnv(), AbortSignal.timeout(5_000));
    expect(res).toEqual({ status: "credentials-missing" });
  });

  test("parseCohortState coerces PHP empty arrays [] to {} for checks and urls and guards malformed JSON", () => {
    const phpCohortJson = JSON.stringify({
      start: "2026-12-01",
      next: "2026-12-24",
      urls: {
        "https://blog.jclee.me/housing-subscription-schedule/": {
          day: "2026-12-01",
          label: "청약 일정",
          checks: [],
        },
      },
    });
    const parsed = parseCohortState(phpCohortJson);
    expect(parsed).not.toBeNull();
    expect(parsed?.start).toBe("2026-12-01");
    expect(parsed?.urls["https://blog.jclee.me/housing-subscription-schedule/"]?.checks).toEqual(
      {},
    );

    const phpEmptyUrls = JSON.stringify({
      start: "2026-12-01",
      next: "2026-12-02",
      urls: [],
    });
    expect(parseCohortState(phpEmptyUrls)?.urls).toEqual({});
    expect(parseCohortState("{malformed-json")).toBeNull();
    expect(parseCohortState(null)).toBeNull();
  });
});

describe("Verifier P1 fixes: non-destructive upsert, health counts, slug guards, and DailyArticleWorkflow", () => {
  async function createSqliteD1(): Promise<D1Database> {
    const { Database } = await import("bun:sqlite");
    const schemaSql = await Bun.file(
      new URL("../migrations/0001_initial.sql", import.meta.url),
    ).text();
    const sqlite = new Database(":memory:");
    sqlite.exec(schemaSql);
    sqlite.exec("PRAGMA foreign_keys = ON;");

    const wrapStmt = (sql: string, params: unknown[] = []) => ({
      sql,
      params,
      bind(...args: unknown[]) {
        return wrapStmt(sql, args);
      },
      async first<T = unknown>(): Promise<T | null> {
        const stmt = sqlite.query(sql);
        const row = stmt.get(...(params as never[])) as T | null | undefined;
        return row ?? null;
      },
      async all<T = unknown>() {
        const stmt = sqlite.query(sql);
        const results = stmt.all(...(params as never[])) as T[];
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.query(sql);
        const info = stmt.run(...(params as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    });

    return {
      prepare(sql: string) {
        return wrapStmt(sql);
      },
      async batch(stmts: readonly ReturnType<typeof wrapStmt>[]) {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        return out;
      },
    } as unknown as D1Database;
  }

  test("buildMigrateUpsertSql uses ON CONFLICT DO UPDATE / DO NOTHING and preserves post_tags under foreign_keys=ON", async () => {
    const postsSql = buildMigrateUpsertSql("posts", ["id", "slug", "title"]);
    expect(postsSql).not.toContain("INSERT OR REPLACE");
    expect(postsSql).toContain(
      "ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, title = excluded.title",
    );

    const postTagsSql = buildMigrateUpsertSql("post_tags", ["post_id", "tag_id"]);
    expect(postTagsSql).toContain("ON CONFLICT(post_id, tag_id) DO NOTHING");

    const db = await createSqliteD1();
    const env = makeMockEnv({ DB: db, ADMIN_TOKEN: "tok" });
    const headers = { Authorization: "Bearer tok", "Content-Type": "application/json" };

    const migrate = (table: string, rows: Record<string, string | number | null>[]) =>
      handleAdminRequest(
        new Request("https://blog.jclee.me/admin/migrate/db", {
          method: "POST",
          headers,
          body: JSON.stringify({ table, rows }),
        }),
        env,
        {} as ExecutionContext,
      );

    expect(
      (
        await migrate("posts", [
          {
            id: 10,
            slug: "sample-post",
            post_type: "post",
            status: "publish",
            title: "초기 제목",
            excerpt: "요약",
            content_html: "<p>본문</p>",
            category_slug: "economy",
            featured_media_id: null,
            comment_status: "closed",
            is_managed: 0,
            is_password_protected: 0,
            published_at: "2026-12-24T00:00:00.000Z",
            modified_at: "2026-12-24T00:00:00.000Z",
          },
        ])
      ).status,
    ).toBe(200);
    expect((await migrate("tags", [{ id: 1, slug: "loan", name: "대출" }])).status).toBe(200);
    expect((await migrate("post_tags", [{ post_id: 10, tag_id: 1 }])).status).toBe(200);

    // Re-migrate posts & tags: must NOT cascade delete post_tags!
    expect(
      (
        await migrate("posts", [
          {
            id: 10,
            slug: "sample-post",
            post_type: "post",
            status: "publish",
            title: "갱신된 제목",
            excerpt: "요약",
            content_html: "<p>본문2</p>",
            category_slug: "economy",
            featured_media_id: null,
            comment_status: "closed",
            is_managed: 0,
            is_password_protected: 0,
            published_at: "2026-12-24T00:00:00.000Z",
            modified_at: "2026-12-24T01:00:00.000Z",
          },
        ])
      ).status,
    ).toBe(200);
    expect((await migrate("tags", [{ id: 1, slug: "loan", name: "대출금리" }])).status).toBe(200);

    const healthRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/health", {
        headers: { Authorization: "Bearer tok" },
      }),
      env,
      {} as ExecutionContext,
    );
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      counts: Record<string, number>;
    };
    expect(health.ok).toBe(true);
    expect(health.counts["posts"]).toBe(1);
    expect(health.counts["tags"]).toBe(1);
    expect(health.counts["post_tags"]).toBe(1);
    for (const key of [
      "posts",
      "pages",
      "retired",
      "tags",
      "post_tags",
      "media",
      "opendata_blocks",
      "inquiries",
      "sources",
      "drafts",
      "articles",
      "jobs",
      "feed_items",
      "feed_health",
      "opendata_block_state",
      "opendata_pending_alert",
      "runs",
      "kv_options",
    ]) {
      expect(typeof health.counts[key]).toBe("number");
    }
  });

  test("CfBlogStore.publishPostToD1 enforces managed, trash, and cross-article ownership guards", async () => {
    const db = await createSqliteD1();
    const env = makeMockEnv({ DB: db });
    const store = new CfBlogStore(db, env.MEDIA);
    const lease = (await import("../src/automation/schema")).LeaseSchema.parse(crypto.randomUUID());

    const src = await store.saveSource({
      url: "https://www.hf.go.kr/loan/guard-test",
      title: "공식 안내",
      fetchedAt: "2026-12-24T01:00:00.000Z",
      publishedAt: "2026-12-24T00:00:00.000Z",
      content: "주택금융공사 디딤돌대출 금리 안내 본문입니다. 테스트용 원문 텍스트.",
    });

    // 1) Slug collision with trashed 410 post must throw conflict
    await db
      .prepare(
        `INSERT INTO posts (id, slug, post_type, status, title, excerpt, content_html, category_slug, is_managed, is_password_protected, published_at, modified_at)
         VALUES (100, 'trashed-slug', 'post', 'trash', 'retired', '', '<p>old</p>', 'economy', 0, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    const trashedArticle = await makeSampleArticle([src], {
      id: "daily-2026-12-24-a",
      slug: "trashed-slug",
    });
    await expect(
      store.publishPostToD1(lease, trashedArticle, renderPostHtml(trashedArticle)),
    ).rejects.toMatchObject({ code: "conflict" });

    // 2) Slug collision with a post owned by another article must throw conflict
    await db
      .prepare(
        `INSERT INTO posts (id, slug, post_type, status, title, excerpt, content_html, category_slug, is_managed, is_password_protected, published_at, modified_at)
         VALUES (101, 'owned-by-other', 'post', 'publish', 'other', '', '<p>other</p>', 'economy', 0, 0, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO articles (id, slug, revision, body_hash, wp_post_id, published_at, updated_at, r2_key)
         VALUES ('daily-2026-12-20', 'owned-by-other', ?, ?, 101, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z', 'data/approved/x.json')`,
      )
      .bind("a".repeat(64), "b".repeat(64))
      .run();
    const stolenArticle = await makeSampleArticle([src], {
      id: "daily-2026-12-24-b",
      slug: "owned-by-other",
    });
    await expect(
      store.publishPostToD1(lease, stolenArticle, renderPostHtml(stolenArticle)),
    ).rejects.toMatchObject({ code: "conflict" });

    // 3) Recorded ID update on managed/missing post must fail with conflict (changes === 0)
    await db
      .prepare(
        `INSERT INTO posts (id, slug, post_type, status, title, excerpt, content_html, category_slug, is_managed, is_password_protected, published_at, modified_at)
         VALUES (102, 'managed-page-post', 'post', 'publish', 'managed', '', '<p>m</p>', 'economy', 1, 0, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO jobs (key, kind, status, attempt, lease, started_at, finished_at, error, result)
         VALUES ('wordpress-post:daily-2026-12-24-c', 'publish', 'succeeded', 1, ?, 1, 2, NULL, '102')`,
      )
      .bind(lease)
      .run();
    const managedTargetArticle = await makeSampleArticle([src], {
      id: "daily-2026-12-24-c",
      slug: "managed-page-post",
    });
    await expect(
      store.publishPostToD1(lease, managedTargetArticle, renderPostHtml(managedTargetArticle)),
    ).rejects.toMatchObject({ code: "conflict" });

    // 4) Unowned automated post with matching slug IS cleanly recovered
    await db
      .prepare(
        `INSERT INTO posts (id, slug, post_type, status, title, excerpt, content_html, category_slug, is_managed, is_password_protected, published_at, modified_at)
         VALUES (103, 'recoverable-slug', 'post', 'publish', 'old', '', '<p>old</p>', 'economy', 0, 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
      )
      .run();
    const recoverable = await makeSampleArticle([src], {
      id: "daily-2026-12-24-d",
      slug: "recoverable-slug",
    });
    const res = await store.publishPostToD1(lease, recoverable, renderPostHtml(recoverable));
    expect(res).toEqual({ postId: 103, updated: true });
  });

  test("DailyArticleWorkflow releases DO lock on acquire-lock failure and isolates post-publish notification failures", async () => {
    expect(LEASE_TTL_MS).toBeGreaterThanOrEqual(1_800_000);

    const db = await createSqliteD1();
    let activeLock: { token: string; owner: string; expiresAt: number } | null = null;
    const lockCalls: string[] = [];
    const fakeLockNs = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        async fetch(url: string, init?: RequestInit) {
          const path = new URL(url).pathname;
          const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            owner?: string;
            token?: string;
            ttlMs?: number;
          };
          lockCalls.push(path);
          if (path === "/acquire") {
            if (activeLock && activeLock.expiresAt > Date.now()) {
              return Response.json(
                { ok: false, owner: activeLock.owner, expiresAt: activeLock.expiresAt },
                { status: 409 },
              );
            }
            activeLock = {
              token: crypto.randomUUID(),
              owner: body.owner ?? "",
              expiresAt: Date.now() + (body.ttlMs ?? 60_000),
            };
            return Response.json({
              ok: true,
              token: activeLock.token,
              expiresAt: activeLock.expiresAt,
            });
          }
          if (path === "/heartbeat") {
            if (!activeLock || activeLock.token !== body.token) {
              return Response.json({ ok: false }, { status: 409 });
            }
            activeLock.expiresAt = Date.now() + (body.ttlMs ?? 60_000);
            return Response.json({ ok: true, expiresAt: activeLock.expiresAt });
          }
          if (path === "/release") {
            if (activeLock && activeLock.token === body.token) activeLock = null;
            return Response.json({ ok: true });
          }
          return Response.json({ error: "not-found" }, { status: 404 });
        },
      }),
    } as unknown as DurableObjectNamespace;

    const executedSteps: string[] = [];
    const fakeStep = {
      async do(name: string, configOrFn: unknown, maybeFn?: () => Promise<unknown>) {
        executedSteps.push(name);
        const fn =
          typeof configOrFn === "function" ? (configOrFn as () => Promise<unknown>) : maybeFn;
        if (!fn) throw new Error("missing step callback");
        return fn();
      },
    } as unknown as WorkflowStep;

    // Case A: LLM_API_KEY missing -> acquire-lock throws AFTER lock.acquire & claimJob, must release lock & mark job failed
    const envNoKey = makeMockEnv({
      DB: db,
      WRITER_LOCK: fakeLockNs,
      LLM_API_KEY: "",
    });
    const wfA = new DailyArticleWorkflow({} as ExecutionContext, envNoKey);
    await expect(
      wfA.run(
        {
          payload: { key: "daily-test-no-key" },
          timestamp: new Date(),
          instanceId: "inst-a",
          workflowName: "blog-daily",
        },
        fakeStep,
      ),
    ).rejects.toMatchObject({ code: "model-not-configured" });
    expect(activeLock).toBeNull();
    expect(lockCalls).toContain("/release");
    const jobA = await db
      .prepare("SELECT status, error FROM jobs WHERE key = ?")
      .bind("daily-test-no-key")
      .first<{ status: string; error: string }>();
    expect(jobA).toEqual({ status: "failed", error: "model-not-configured" });

    // Case B: Resume-publish where Slack notification throws HTTP 500 -> publish-and-finish stays succeeded and workflow returns succeeded
    const envPublish = makeMockEnv({
      DB: db,
      WRITER_LOCK: fakeLockNs,
      STAGING_MODE: "true",
      SLACK_BOT_TOKEN: "slack-test-token",
      SLACK_CHANNEL_ID: "C123",
    });
    const store = new CfBlogStore(db, envPublish.MEDIA);
    const src = await store.saveSource({
      url: "https://www.hf.go.kr/loan/wf-test",
      title: "공식 안내",
      fetchedAt: "2026-12-24T01:00:00.000Z",
      publishedAt: "2026-12-24T00:00:00.000Z",
      content: "한국주택금융공사 디딤돌대출 금리 안내 본문입니다. 워크플로우 재개 테스트 원문.",
    });
    const periodDay = (await import("../src/automation/alerts")).kstDay(new Date());
    const opKey = "daily-resume-ok";
    const opHash = await sha256Hex(opKey);
    const resumeId = `daily-${periodDay}-${opHash.slice(0, 12)}`;
    const preApproved = await makeSampleArticle([src], {
      id: resumeId,
      slug: "wf-resume-publish-post",
    });
    await store.approve(preApproved);

    // Seed an existing alerts-daily failure so notify-after-publish attempts a Slack call that fails 500
    await store.setKv("alerts-daily", { code: "prev-err", since: "2026-12-24 00:00:00 KST" });
    globalThis.fetch = (async () =>
      new Response("slack down", { status: 500 })) as unknown as typeof fetch;

    executedSteps.length = 0;
    const wfB = new DailyArticleWorkflow({} as ExecutionContext, envPublish);
    const result = await wfB.run(
      {
        payload: { key: opKey },
        timestamp: new Date(),
        instanceId: "inst-b",
        workflowName: "blog-daily",
      },
      fakeStep,
    );
    expect(result["status"]).toBe("succeeded");
    expect(executedSteps).toContain("publish-and-finish");
    expect(executedSteps).toContain("notify-after-publish");
    expect(executedSteps).not.toContain("record-failure");
    expect(activeLock).toBeNull();
    const jobB = await db
      .prepare("SELECT status FROM jobs WHERE key = ?")
      .bind(opKey)
      .first<{ status: string }>();
    expect(jobB?.status).toBe("succeeded");
  });

  test("classifyFailureCode and isRetryableFailure preserve Workflows-serialized error codes", () => {
    const authErr = new Error("WorkerError: http-401");
    expect(classifyFailureCode(authErr)).toBe("http-401");
    expect(isRetryableFailure(authErr, 1)).toBe(false);

    const transientCandidates = new Error("WorkerError: all-candidates-transient");
    expect(classifyFailureCode(transientCandidates)).toBe("all-candidates-transient");
    expect(isRetryableFailure(transientCandidates, 1)).toBe(true);

    const badGateway = new Error("WorkerError: http-502 (upstream)");
    expect(classifyFailureCode(badGateway)).toBe("http-502");
    expect(isRetryableFailure(badGateway, 1)).toBe(true);

    const busyLock = new Error("StorageError: busy: Writer lock held");
    expect(classifyFailureCode(busyLock)).toBe("storage-busy");
    expect(isRetryableFailure(busyLock, 1)).toBe(true);

    const conflictLock = new Error("StorageError: conflict: duplicate");
    expect(classifyFailureCode(conflictLock)).toBe("storage-conflict");
    expect(isRetryableFailure(conflictLock, 1)).toBe(false);

    const namedWorkerErr = Object.assign(new Error("http-403"), { name: "WorkerError" });
    expect(classifyFailureCode(namedWorkerErr)).toBe("http-403");
    expect(isRetryableFailure(namedWorkerErr, 1)).toBe(false);

    const wfTimeoutErr = Object.assign(new Error("Execution timed out after 120000ms"), {
      name: "WorkflowTimeoutError",
    });
    expect(classifyFailureCode(wfTimeoutErr)).toBe("http-timeout-or-cancelled");
    expect(isRetryableFailure(wfTimeoutErr, 1)).toBe(true);

    const prefixedTimeoutErr = new Error("TimeoutError: The operation was aborted due to timeout");
    expect(classifyFailureCode(prefixedTimeoutErr)).toBe("http-timeout-or-cancelled");
    expect(isRetryableFailure(prefixedTimeoutErr, 1)).toBe(true);

    const outputErr = new Error("WorkerError: article-too-short");
    expect(classifyFailureCode(outputErr)).toBe("article-too-short");
    expect(isRetryableFailure(outputErr, 1)).toBe(true);
    expect(isRetryableFailure(outputErr, 3)).toBe(false);
  });

  test("DailyArticleWorkflow preserves serialized WorkerError: http-401 in D1 jobs and runs", async () => {
    const db = await createSqliteD1();
    let activeLock: { token: string; owner: string; expiresAt: number } | null = null;
    const fakeLockNs = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        async fetch(url: string, init?: RequestInit) {
          const path = new URL(url).pathname;
          const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            owner?: string;
            token?: string;
            ttlMs?: number;
          };
          if (path === "/acquire") {
            if (activeLock && activeLock.expiresAt > Date.now()) {
              return Response.json(
                { ok: false, owner: activeLock.owner, expiresAt: activeLock.expiresAt },
                { status: 409 },
              );
            }
            activeLock = {
              token: crypto.randomUUID(),
              owner: body.owner ?? "",
              expiresAt: Date.now() + (body.ttlMs ?? 60_000),
            };
            return Response.json({
              ok: true,
              token: activeLock.token,
              expiresAt: activeLock.expiresAt,
            });
          }
          if (path === "/heartbeat") {
            return Response.json({ ok: true, expiresAt: Date.now() + 60_000 });
          }
          if (path === "/release") {
            if (activeLock && activeLock.token === body.token) activeLock = null;
            return Response.json({ ok: true });
          }
          return Response.json({ error: "not-found" }, { status: 404 });
        },
      }),
    } as unknown as DurableObjectNamespace;

    const fakeStep = {
      async do(name: string, configOrFn: unknown, maybeFn?: () => Promise<unknown>) {
        if (name === "screen-topics") {
          throw new Error("WorkerError: http-401");
        }
        const fn =
          typeof configOrFn === "function" ? (configOrFn as () => Promise<unknown>) : maybeFn;
        if (!fn) throw new Error("missing step callback");
        return fn();
      },
    } as unknown as WorkflowStep;

    const caseName = "daily-401-case";
    const env = makeMockEnv({ DB: db, WRITER_LOCK: fakeLockNs });
    const wf = new DailyArticleWorkflow({} as ExecutionContext, env);
    await expect(
      wf.run(
        {
          payload: { key: caseName },
          timestamp: new Date(),
          instanceId: "inst-401",
          workflowName: "blog-daily",
        },
        fakeStep,
      ),
    ).rejects.toThrow("WorkerError: http-401");

    const job = await db
      .prepare("SELECT status, error FROM jobs WHERE key = ?")
      .bind(caseName)
      .first<{ status: string; error: string }>();
    expect(job).toEqual({ status: "failed", error: "http-401" });

    const run = await db
      .prepare("SELECT status, code FROM runs ORDER BY id DESC LIMIT 1")
      .first<{ status: string; code: string }>();
    expect(run).toEqual({ status: "failed", code: "http-401" });
    expect(activeLock).toBeNull();
  });
});

describe("Automation stability hardening (#213)", () => {
  async function createSqliteD1(): Promise<D1Database> {
    const { Database } = await import("bun:sqlite");
    const schemaSql = await Bun.file(
      new URL("../migrations/0001_initial.sql", import.meta.url),
    ).text();
    const sqlite = new Database(":memory:");
    sqlite.exec(schemaSql);
    sqlite.exec("PRAGMA foreign_keys = ON;");

    const wrapStmt = (sql: string, params: unknown[] = []) => ({
      sql,
      params,
      bind(...args: unknown[]) {
        return wrapStmt(sql, args);
      },
      async first<T = unknown>(): Promise<T | null> {
        const row = sqlite.query(sql).get(...(params as never[])) as T | null | undefined;
        return row ?? null;
      },
      async all<T = unknown>() {
        const results = sqlite.query(sql).all(...(params as never[])) as T[];
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        const info = sqlite.query(sql).run(...(params as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    });

    return {
      prepare: (sql: string) => wrapStmt(sql),
      batch: async (stmts: readonly ReturnType<typeof wrapStmt>[]) =>
        Promise.all(stmts.map((s) => s.run())),
    } as unknown as D1Database;
  }

  test("DEFAULT_FEEDS stays in exact sync with config/feeds.json and normalizes double-encoded RSS link entities", async () => {
    const raw = (await Bun.file(new URL("../../config/feeds.json", import.meta.url)).json()) as {
      feeds: readonly unknown[];
    };
    const parsedFeeds = z.array(FeedConfigItemSchema).parse(raw.feeds);
    expect(DEFAULT_FEEDS).toHaveLength(26);
    expect(DEFAULT_FEEDS).toEqual(parsedFeeds);
    expect(DEFAULT_FEEDS.some((f) => f.url.includes("sedaily.com"))).toBe(false);
    expect(DEFAULT_FEEDS.some((f) => f.url.includes("heraldcorp.com"))).toBe(false);

    const pressianRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><item>
        <title>테스트 기사 제목</title>
        <link>https://www.pressian.com/pages/articles/2026123012345&amp;amp;ref=rss</link>
        <dc:date>2026-12-30 07:30:00</dc:date>
      </item></channel></rss>`;
    const items = await parseFeedItems(
      pressianRss,
      makeSettings(),
      Date.parse("2026-12-30T00:00:00Z"),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe("https://www.pressian.com/pages/articles/2026123012345&ref=rss");
  });

  test("withR2Retry recovers transient R2 10001 errors and listApprovedSummaries serves steady-state with 0 R2 reads", async () => {
    let transientCalls = 0;
    const recovered = await withR2Retry(async () => {
      transientCalls++;
      if (transientCalls < 3) {
        throw new Error("get: We encountered an internal error. Please try again. (10001)");
      }
      return "ok";
    });
    expect(recovered).toBe("ok");
    expect(transientCalls).toBe(3);

    expect(
      classifyFailureCode(
        new Error("get: We encountered an internal error. Please try again. (10001)"),
      ),
    ).toBe("storage-transient");
    expect(
      isRetryableFailure(
        new Error("get: We encountered an internal error. Please try again. (10001)"),
        1,
      ),
    ).toBe(true);
    expect(classifyFailureCode(new Error("D1_ERROR: SQLITE_BUSY"))).toBe("storage-transient");
    expect(isRetryableFailure(new Error("D1_ERROR: SQLITE_BUSY"), 1)).toBe(true);
    // Permanent D1 SQL constraint errors & JS programming TypeErrors must NOT be misclassified as retryable
    expect(
      classifyFailureCode(new Error("D1_ERROR: UNIQUE constraint failed: articles.slug")),
    ).toBe("worker-operational-failure");
    expect(
      isRetryableFailure(new Error("D1_ERROR: UNIQUE constraint failed: articles.slug"), 1),
    ).toBe(false);
    expect(classifyFailureCode(new TypeError("Cannot read properties of undefined"))).toBe(
      "worker-operational-failure",
    );
    expect(isRetryableFailure(new TypeError("Cannot read properties of undefined"), 1)).toBe(false);

    const db = await createSqliteD1();
    const env = makeMockEnv({ DB: db });
    let r2Gets = 0;
    const countingR2: R2Bucket = {
      ...env.MEDIA,
      get: (key: string) => {
        r2Gets++;
        return env.MEDIA.get(key);
      },
      put: env.MEDIA.put.bind(env.MEDIA),
      head: env.MEDIA.head.bind(env.MEDIA),
    };

    const store = new CfBlogStore(db, countingR2);
    const src = await store.saveSource({
      url: "https://www.hf.go.kr/loan/index-test",
      title: "주택금융공사",
      fetchedAt: "2026-12-24T01:00:00.000Z",
      publishedAt: "2026-12-24T00:00:00.000Z",
      content: "한국주택금융공사 디딤돌대출 금리 안내 원문 텍스트입니다. 충분히 긴 내용입니다.",
    });
    const article = await makeSampleArticle([src], {
      id: "daily-2026-12-24",
      slug: "index-cache-test",
      publishedAt: "2026-12-24T01:05:00.000Z",
      updatedAt: "2026-12-24T01:05:00.000Z",
    });
    await store.approve(article);

    // Wipe kv_options cache to simulate cold backfill after deploy
    await db.prepare("DELETE FROM kv_options WHERE key LIKE 'approved_article_index_v1:%'").run();
    r2Gets = 0;
    const firstSummaries = await store.listApprovedSummaries();
    expect(firstSummaries).toHaveLength(1);
    expect(firstSummaries[0]?.title).toBe(article.title);
    expect(firstSummaries[0]?.sourceIds).toEqual([src.id]);
    expect(r2Gets).toBe(1);

    // Second call must hit year-sharded kv_options cache with 0 R2 reads!
    r2Gets = 0;
    const cachedSummaries = await store.listApprovedSummaries();
    expect(cachedSummaries).toEqual(firstSummaries);
    expect(r2Gets).toBe(0);

    // countApprovedInRange performs 0 R2 reads
    r2Gets = 0;
    expect(
      await store.countApprovedInRange("2026-12-24T00:00:00.000Z", "2026-12-25T00:00:00.000Z"),
    ).toBe(1);
    expect(
      await store.countApprovedInRange("2026-12-25T00:00:00.000Z", "2026-12-26T00:00:00.000Z"),
    ).toBe(0);
    expect(r2Gets).toBe(0);

    // Same-lease claimJob is idempotent across step retries; different lease still throws busy
    const leaseA = LeaseSchema.parse(crypto.randomUUID());
    const leaseB = LeaseSchema.parse(crypto.randomUUID());
    await store.claimJob(leaseA, { key: "step-retry-job", kind: "publish" });
    await expect(
      store.claimJob(leaseB, { key: "step-retry-job", kind: "publish" }),
    ).rejects.toMatchObject({ code: "busy" });
    const reclaimed = await store.claimJob(leaseA, { key: "step-retry-job", kind: "publish" });
    expect(reclaimed.status).toBe("running");

    // recordFlag is atomic and idempotent
    await store.recordFlag(leaseA, "trend:test-flag", "daily-2026-12-24");
    await store.recordFlag(leaseA, "trend:test-flag", "daily-2026-12-24");
    const flagJob = await store.getJob("trend:test-flag");
    expect(flagJob?.status).toBe("succeeded");
    expect(flagJob?.result).toBe("daily-2026-12-24");
  });

  test("WriterLockClient treats non-JSON 500 responses as transient busy and drains release body", async () => {
    let releaseBodyCanceled = false;
    const fakeNs = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        async fetch(url: string) {
          const path = new URL(url).pathname;
          if (path === "/acquire") {
            return new Response("internal server error", { status: 500 });
          }
          const stream = new ReadableStream({
            cancel() {
              releaseBodyCanceled = true;
            },
          });
          return new Response(stream, { status: 200 });
        },
      }),
    } as unknown as DurableObjectNamespace;

    const client = new WriterLockClient(fakeNs);
    await expect(client.acquire("daily:2026-12-30")).rejects.toMatchObject({ code: "busy" });
    await client.release(LeaseSchema.parse(crypto.randomUUID()));
    expect(releaseBodyCanceled).toBe(true);
  });

  test("collect.ts extracts Korean news from itemprop=articleBody, Arc Fusion, and Next.js RSC and sends User-Agent", async () => {
    const prose =
      "한국부동산원 청약홈 기준 수도권 민영주택 가점제 당첨 기준과 5세대 실손보험 전환 할인 제도의 주요 세부 조건을 자세히 안내합니다. ".repeat(
        3,
      );

    // 1) itemprop="articleBody" with <br> (SBS/Ohmynews style) beats short footer <p>
    const itempropHtml = `<html><body><div itemprop="articleBody">${prose.replace(/\. /g, ".<br>")}</div><footer><p>짧은 푸터</p></footer></body></html>`;
    const extractedItemprop = await extractNewsArticleText(itempropHtml, itempropHtml);
    expect(extractedItemprop.length).toBeGreaterThanOrEqual(200);
    expect(extractedItemprop).toContain("청약홈");

    // 2) Arc XP Fusion.globalContent (Chosun style) ignores earlier Fusion.contentCache related articles
    const fusionHtml = `<html><head><script>Fusion.contentCache={"related":{"content_elements":[{"type":"text","content":"관련 없는 사이드바 기사 본문입니다."}]}};Fusion.globalContent={"content_elements":[{"type":"image","url":"x"},{"type":"text","content":"${prose.slice(0, 150)} &lsquo;반값&rsquo; &constructor;"},{"type":"text","content":"${prose.slice(150)}"}]};</script></head><body><div id="fusion-app"></div></body></html>`;
    const extractedFusion = extractArcFusionBody(fusionHtml);
    expect(extractedFusion.length).toBeGreaterThanOrEqual(200);
    expect(extractedFusion).toContain("‘반값’");
    expect(extractedFusion).toContain("&constructor;");
    expect(extractedFusion).not.toContain("관련 없는 사이드바");

    // 3) Next.js RSC flight payload (JTBC style) respects chunk ID boundary (13:T must not match $3)
    const decoyText = "관련 없는 13번 청크 텍스트입니다.";
    const decoyByteLen = new TextEncoder().encode(decoyText).byteLength.toString(16);
    const rscByteLen = new TextEncoder().encode(prose).byteLength.toString(16);
    const rscPayload = JSON.stringify(
      `13:T${decoyByteLen},${decoyText}\n3:T${rscByteLen},${prose}\n84:{"articleInnerTextContent":"$3"}`,
    );
    const rscHtml = `<html><body><script>self.__next_f.push([1,${rscPayload}])</script></body></html>`;
    const extractedRsc = extractNextRscArticleBody(rscHtml);
    expect(extractedRsc.length).toBeGreaterThanOrEqual(200);
    expect(extractedRsc).toContain("실손보험");
    expect(extractedRsc).not.toContain("13번 청크");

    // 3b) Multi-chunk streamed JSON-LD script (>10KB) assembles full JSON before parsing articleBody
    const longLdProse = `${prose} ${"추가 본문 문장입니다. ".repeat(300)}`;
    const ldHtml = `<html><head><script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "NewsArticle",
      datePublished: "2026-12-30T07:00:00+09:00",
      articleBody: longLdProse,
    })}</script></head><body><div id="empty"></div></body></html>`;
    globalThis.fetch = (async () =>
      new Response(ldHtml, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch;
    const ldFetched = await fetchSource(
      { url: "https://news.example.co.kr/ld/1", title: "LD", format: "news" },
      makeSettings(),
      AbortSignal.timeout(5_000),
    );
    expect(ldFetched.content).toContain("추가 본문 문장입니다.");
    expect(ldFetched.content.length).toBeGreaterThan(2000);

    // 4) fetchSource sends browser-compatible User-Agent & Accept headers
    let seenUa = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenUa = new Headers(init?.headers).get("User-Agent") ?? "";
      return new Response(fusionHtml, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;

    const fetched = await fetchSource(
      { url: "https://www.chosun.com/economy/2026/12/30/ABC/", title: "조선", format: "news" },
      makeSettings(),
      AbortSignal.timeout(5_000),
    );
    expect(seenUa).toContain("BlogFeedCollector");
    expect(fetched.content.length).toBeGreaterThanOrEqual(200);
  });

  test("model.ts treats premature SSE EOF and stream TypeError as transient and falls back to next model", async () => {
    const truncatedSse = streamFromChunks([
      'data: {"choices":[{"delta":{"content":"{\\"decisions\\":["}}]}\n\n',
    ]);
    await expect(consumeChatCompletionSse(truncatedSse)).rejects.toMatchObject({
      code: "http-network-or-redirect",
      transient: true,
    });

    await seedPromptForTest("trend-safety.md", "Classify topics.");
    const env = makeMockEnv();
    const settings = { ...parseSettings(env), LLM_NETWORK_RETRY_MS: 1 };
    const tried: string[] = [];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
      };
      tried.push(body.model);
      if (body.model === "gemini-helium") {
        // Premature SSE EOF without finish_reason or [DONE]
        return new Response(
          streamFromChunks(['data: {"choices":[{"delta":{"content":"{\\"part"}}]}\n\n']),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response(
        streamFromChunks([
          'data: {"choices":[{"delta":{"content":"{\\"decisions\\":[{\\"keyword\\":\\"청약\\",\\"allow\\":true,\\"category\\":\\"economy\\",\\"lasting\\":true}]}"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    const result = await classify(
      [{ keyword: "청약", headlines: ["청약 공고"] }],
      settings,
      env.MEDIA,
      AbortSignal.timeout(5_000),
    );
    expect(result.get("청약")).toEqual({ category: "economy", lasting: true });
    expect(tried).toContain("ais-helium");
  });

  test("validateArticle tolerates slight future publishedAt skew and retries transient 503 reachability blip", async () => {
    const db = await createSqliteD1();
    const env = makeMockEnv({ DB: db });
    const store = new CfBlogStore(db, env.MEDIA);
    const settings = parseSettings(env);
    const futurePub = new Date(Date.now() + 3 * 60_000).toISOString();
    const src = await store.saveSource({
      url: "https://www.hf.go.kr/loan/skew-test",
      title: "주택금융공사",
      fetchedAt: new Date().toISOString(),
      publishedAt: futurePub,
      content: "한국주택금융공사 디딤돌대출 금리 안내 원문 텍스트입니다. 충분히 긴 내용입니다.",
    });
    const article = await makeSampleArticle([src], {
      updatedAt: new Date().toISOString(),
    });

    let probes = 0;
    let seenUa = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      probes++;
      seenUa = new Headers(init?.headers).get("User-Agent") ?? "";
      if (probes === 1) return new Response("unavailable", { status: 503 });
      return new Response("<html>ok</html>", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      validateArticle(
        article,
        {
          store,
          config: { sources: [{ url: src.url, title: src.title, format: "news" }] },
          settings,
        },
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toBeDefined();
    expect(probes).toBe(2);
    expect(seenUa).toContain("BlogFeedCollector");
  });

  test("pingIndexNow falls back to www.bing.com/indexnow when api.indexnow.org returns HTTP 429", async () => {
    const db = await createSqliteD1();
    await db
      .prepare("INSERT INTO kv_options (key, value_json, updated_at) VALUES (?, ?, ?)")
      .bind("indexnow_key", JSON.stringify({ key: "test-key-obj" }), 1)
      .run();
    const env = makeMockEnv({ DB: db, STAGING_MODE: "false" });
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url === "https://api.indexnow.org/indexnow") {
        return new Response("rate limited", { status: 429 });
      }
      return new Response("", { status: 202 });
    }) as unknown as typeof fetch;

    const signal = AbortSignal.timeout(5_000);
    const collector = bindRunCollector(signal);
    await pingIndexNow(env, ["https://blog.jclee.me/post-1/"], true, "post:1", signal);
    expect(calls).toEqual([
      "https://api.indexnow.org/indexnow",
      "https://www.bing.com/indexnow",
      "https://searchadvisor.naver.com/indexnow",
    ]);
    expect(collector.events()).toEqual([]);
  });

  test("bindRunCollector isolates concurrent runs and logs ok timing via console.log rather than console.error", () => {
    const sigA = AbortSignal.timeout(5_000);
    const sigB = AbortSignal.timeout(5_000);
    const colA = bindRunCollector(sigA);
    const colB = bindRunCollector(sigB);

    const origLog = console.log;
    const origError = console.error;
    const logged: string[] = [];
    const errored: string[] = [];
    console.log = (msg: string) => logged.push(msg);
    console.error = (msg: string) => errored.push(msg);
    try {
      record({ status: "timing", call: "a.md", outcome: "ok", ms: 10 }, sigA);
      record({ status: "timing", call: "b.md", outcome: "ok", ms: 20 }, sigB);
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    expect(colA.events()).toHaveLength(1);
    expect(colA.events()[0]?.call).toBe("a.md");
    expect(colB.events()).toHaveLength(1);
    expect(colB.events()[0]?.call).toBe("b.md");
    expect(logged).toHaveLength(2);
    expect(errored).toHaveLength(0);
  });

  test("publishDigest skips duplicate Slack summary on replay and admin trigger returns structured JSON errors", async () => {
    const db = await createSqliteD1();
    let lockHeld = false;
    const fakeLockNs = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        async fetch(url: string) {
          const path = new URL(url).pathname;
          if (path === "/acquire") {
            if (lockHeld) {
              return Response.json(
                { ok: false, owner: "other", expiresAt: Date.now() + 60_000 },
                { status: 409 },
              );
            }
            lockHeld = true;
            return Response.json({
              ok: true,
              token: crypto.randomUUID(),
              expiresAt: Date.now() + 60_000,
            });
          }
          if (path === "/release") {
            lockHeld = false;
            return Response.json({ ok: true });
          }
          return Response.json({ ok: true, expiresAt: Date.now() + 60_000 });
        },
      }),
    } as unknown as DurableObjectNamespace;

    let slackCalls = 0;
    globalThis.fetch = (async () => {
      slackCalls++;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const env = makeMockEnv({
      DB: db,
      WRITER_LOCK: fakeLockNs,
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_CHANNEL_ID: "C123",
      ADMIN_TOKEN: "tok",
    });

    // Seed one daily run so reportRuns sends a Slack message on first digest execution
    await db
      .prepare(
        "INSERT INTO runs (at, command, status, code, post_id, ms, events_json) VALUES (?, 'daily', 'skipped', 'no-eligible-trend', NULL, 1000, '[]')",
      )
      .bind("2026-12-30T01:00:00.000Z")
      .run();

    const first = await publishDigest(env, "2026-12-30");
    expect(first.status).toBe("skipped");
    expect(slackCalls).toBe(1);

    // Replay must NOT send a duplicate evening summary!
    const replay = await publishDigest(env, "2026-12-30");
    expect(replay.status).toBe("skipped");
    expect(slackCalls).toBe(1);

    // Busy lock on /admin/trigger/digest returns structured 409 JSON instead of uncaught 500
    lockHeld = true;
    const busyRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/trigger/digest", {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ day: "2026-12-31" }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(busyRes.status).toBe(409);
    expect(await busyRes.json()).toEqual({ ok: false, job: "digest", error: "storage-busy" });
  });

  test("scheduled() deduplicates at-least-once workflow cron triggers and http.ts decodes euc-kr responses", async () => {
    const createdIds: string[] = [];
    const seen = new Set<string>();
    const fakeWorkflow = {
      async create(opts: { id?: string }) {
        if (opts.id && seen.has(opts.id)) {
          throw new Error("workflows.api.error.instance.already_exists (10405)");
        }
        if (opts.id) {
          seen.add(opts.id);
          createdIds.push(opts.id);
        }
        return { id: opts.id ?? "gen" };
      },
    } as unknown as Workflow;

    const env = makeMockEnv({ DAILY_WORKFLOW: fakeWorkflow, STAGING_MODE: "false" });
    const promises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        promises.push(p);
      },
    } as unknown as ExecutionContext;
    const controller = {
      cron: "10 22 * * *",
      scheduledTime: 1798582200000,
    } as ScheduledController;

    await workerEntrypoint.scheduled(controller, env, ctx);
    await workerEntrypoint.scheduled(controller, env, ctx);
    await Promise.all(promises);
    expect(createdIds).toEqual(["daily-2026-12-30-1798582200000"]);

    // http.ts decodes charset=euc-kr response ("한국" in EUC-KR = C7 D1 B1 B9)
    const eucKrBytes = new Uint8Array([0xc7, 0xd1, 0xb1, 0xb9]);
    globalThis.fetch = (async () =>
      new Response(eucKrBytes, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=euc-kr" },
      })) as unknown as typeof fetch;

    const decoded = await request("https://example.go.kr/notice", {
      timeout: 5_000,
      maxBytes: 1024,
      signal: AbortSignal.timeout(5_000),
    });
    expect(decoded).toBe("한국");
  });

  test("wrangler.jsonc production and staging keep the Helium/Neon LLM chain, placement, and SELF bindings in sync", async () => {
    const raw = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    const parsed = z
      .object({
        name: z.string(),
        placement: z.object({ region: z.string() }),
        services: z.array(z.object({ binding: z.string(), service: z.string() })),
        vars: z.record(z.string(), z.string()),
        env: z.object({
          staging: z.object({
            name: z.string(),
            services: z.array(z.object({ binding: z.string(), service: z.string() })),
            vars: z.record(z.string(), z.string()),
          }),
        }),
      })
      .parse(Bun.JSONC.parse(raw));

    expect(parsed.placement.region).toBe("aws:ap-northeast-2");
    expect(parsed.services).toContainEqual({ binding: "SELF", service: parsed.name });
    expect(parsed.env.staging.services).toContainEqual({
      binding: "SELF",
      service: parsed.env.staging.name,
    });

    const expectedChain = ["gemini-helium", "ais-helium", "gemini-4-neon", "ais-4-neon"];
    for (const vars of [parsed.vars, parsed.env.staging.vars]) {
      const settings = parseSettings(makeMockEnv(vars));
      const chain = [settings.LLM_MODEL, ...settings.LLM_FALLBACK_MODEL];
      expect(chain).toEqual(expectedChain);
      expect(new Set(chain).size).toBe(chain.length);
    }
  });

  test("collectFeeds retries transient 530/503/timeout errors, fails fast on 403, and respects outer AbortSignal", async () => {
    const db = await createSqliteD1();
    const nowIso = new Date().toUTCString();
    const rssXml = (title: string, link: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><item><title>${title}</title><link>${link}</link><pubDate>${nowIso}</pubDate></item></channel></rss>`;

    const testFeeds = [
      { url: "https://mk.example.co.kr/rss", outlet: "매일경제", category: "economy" as const },
      {
        url: "https://mohw.example.go.kr/rss",
        outlet: "보건복지부",
        category: "society" as const,
        official: true,
      },
      {
        url: "https://forbidden.example.go.kr/rss",
        outlet: "권한거부매체",
        category: "society" as const,
        official: true,
      },
      {
        url: "https://slow.example.co.kr/rss",
        outlet: "지속타임아웃",
        category: "economy" as const,
      },
    ];

    const attempts = new Map<string, number>();
    const origWarn = console.warn;
    const retryLogs: string[] = [];
    console.warn = (msg: string) => retryLogs.push(msg);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const n = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, n);
      if (url.includes("mk.example.co.kr")) {
        if (n === 1) return new Response("origin error", { status: 530 });
        if (n === 2) return new Response("service unavailable", { status: 503 });
        return new Response(rssXml("매일경제 복구 기사", "https://mk.example.co.kr/article/1"), {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }
      if (url.includes("mohw.example.go.kr")) {
        if (n === 1) throw new DOMException("The operation timed out.", "TimeoutError");
        return new Response(rssXml("보건복지부 복구 보도", "https://mohw.example.go.kr/notice/1"), {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }
      if (url.includes("forbidden.example.go.kr")) {
        return new Response("forbidden", { status: 403 });
      }
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    try {
      const result = await collectFeeds(db, makeSettings(), AbortSignal.timeout(10_000), testFeeds);
      expect(result.feeds).toBe(4);
      expect(result.ok).toBe(2);
      expect(result.inserted).toBe(2);
      expect(attempts.get("https://mk.example.co.kr/rss")).toBe(3);
      expect(attempts.get("https://mohw.example.go.kr/rss")).toBe(2);
      expect(attempts.get("https://forbidden.example.go.kr/rss")).toBe(1);
      expect(attempts.get("https://slow.example.co.kr/rss")).toBe(2);
      expect(result.failed).toContainEqual({
        outlet: "권한거부매체",
        category: "society",
        code: "http-403",
      });
      expect(result.failed).toContainEqual({
        outlet: "지속타임아웃",
        category: "economy",
        code: "http-timeout-or-cancelled",
      });
      expect(retryLogs.some((l) => l.includes('"code":"feed-fetch-retry"'))).toBe(true);
    } finally {
      console.warn = origWarn;
    }

    // Outer AbortSignal aborted during retry backoff stops immediately before attempt 2
    const abortDb = await createSqliteD1();
    const midAbort = new AbortController();
    let abortFetchCalls = 0;
    globalThis.fetch = (async () => {
      abortFetchCalls++;
      setTimeout(() => midAbort.abort(new DOMException("cancelled", "AbortError")), 20);
      throw new TypeError("socket hang up");
    }) as unknown as typeof fetch;

    const abortStart = performance.now();
    const firstFeed = testFeeds[0];
    if (!firstFeed) throw new Error("expected first feed");
    await expect(
      collectFeeds(abortDb, makeSettings(), midAbort.signal, [firstFeed]),
    ).rejects.toThrow();
    expect(abortFetchCalls).toBe(1);
    expect(performance.now() - abortStart).toBeLessThan(400);
    const healthRows = await abortDb.prepare("SELECT * FROM feed_health").all();
    expect(healthRows.results).toHaveLength(0);

    // Retries 429, caps mixed timeout->503 sequence at 2 attempts, fails fast on service-key-missing,
    // and never logs DATA_GO_KR_SERVICE_KEY during policy-news transient retries
    const edgeDb = await createSqliteD1();
    const secretServiceKey = "top-secret-data-go-kr-key-xyz";
    const edgeFeeds = [
      {
        url: "https://apis.data.go.kr/1371000/policyNewsService2/policyNewsList2",
        outlet: "정책브리핑",
        category: "society" as const,
        official: true,
        service: "policy-news" as const,
      },
      {
        url: "https://mixed.example.co.kr/rss",
        outlet: "혼합지연",
        category: "economy" as const,
      },
    ];
    const edgeAttempts = new Map<string, number>();
    const edgeWarns: string[] = [];
    console.warn = (msg: string) => edgeWarns.push(msg);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const key = url.includes("policyNewsList2") ? "policy" : "mixed";
      const n = (edgeAttempts.get(key) ?? 0) + 1;
      edgeAttempts.set(key, n);
      if (key === "policy") {
        if (n === 1) return new Response("rate limited", { status: 429 });
        return new Response(
          `<response><header><resultCode>0</resultCode></header><body></body></response>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (n === 1) throw new DOMException("The operation timed out.", "TimeoutError");
      return new Response("service unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    try {
      const edgeResult = await collectFeeds(
        edgeDb,
        makeSettings({ DATA_GO_KR_SERVICE_KEY: secretServiceKey }),
        AbortSignal.timeout(10_000),
        edgeFeeds,
      );
      expect(edgeResult.ok).toBe(1);
      expect(edgeAttempts.get("policy")).toBe(2);
      expect(edgeAttempts.get("mixed")).toBe(2);
      expect(edgeResult.failed).toEqual([
        { outlet: "혼합지연", category: "economy", code: "http-503" },
      ]);
      expect(edgeWarns.join("\n")).not.toContain(secretServiceKey);
    } finally {
      console.warn = origWarn;
    }

    // Missing DATA_GO_KR_SERVICE_KEY fails fast with 0 network calls for policy-news
    const noKeyDb = await createSqliteD1();
    let policyCalls = 0;
    globalThis.fetch = (async () => {
      policyCalls++;
      return new Response(rssXml("정상", "https://ok.example.co.kr/1"), { status: 200 });
    }) as unknown as typeof fetch;
    const policyFeed = edgeFeeds[0];
    if (!policyFeed) throw new Error("expected policy feed");
    const noKeyResult = await collectFeeds(
      noKeyDb,
      makeSettings({ DATA_GO_KR_SERVICE_KEY: "" }),
      AbortSignal.timeout(5_000),
      [
        { url: "https://ok.example.co.kr/rss", outlet: "정상매체", category: "economy" as const },
        policyFeed,
      ],
    );
    expect(policyCalls).toBe(1);
    expect(noKeyResult.failed).toEqual([
      { outlet: "정책브리핑", category: "society", code: "service-key-missing" },
    ]);
  });

  test("scheduled() delegates via signed SELF.fetch() with placement logging, protects cron.internal fail-closed, and logs feed failures", async () => {
    const db = await createSqliteD1();
    const adminSecret = "cron-auth-secret-value-9876";
    const dispatchedRequests: { url: string; headers: Headers }[] = [];

    const mockCtx = () => {
      const waitPromises: Promise<unknown>[] = [];
      return {
        waitPromises,
        ctx: {
          waitUntil(p: Promise<unknown>) {
            waitPromises.push(p);
          },
          passThroughOnException() {},
        } as unknown as ExecutionContext,
      };
    };

    const env = makeMockEnv({
      DB: db,
      STAGING_MODE: "false",
      ADMIN_TOKEN: adminSecret,
    });
    const selfBinding = {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = input instanceof Request ? input : new Request(input, init);
        dispatchedRequests.push({ url: req.url, headers: new Headers(req.headers) });
        const innerRes = await workerEntrypoint.fetch(req, env, mockCtx().ctx);
        const headers = new Headers(innerRes.headers);
        headers.set("cf-placement", "remote-ICN");
        return new Response(innerRes.body, { status: innerRes.status, headers });
      },
    } as unknown as Fetcher;
    env.SELF = selfBinding;

    // 1) Public host cannot reach internal cron route
    const publicAttempt = await workerEntrypoint.fetch(
      new Request(`https://blog.jclee.me${INTERNAL_CRON_PATH}`, {
        method: "POST",
        body: JSON.stringify({ cron: "*/15 * * * *", scheduledTime: 1798582200000 }),
      }),
      env,
      mockCtx().ctx,
    );
    expect(publicAttempt.status).toBe(405);

    // 2) Internal host rejects wrong path, non-HTTPS, non-POST, missing/invalid sig, missing ADMIN_TOKEN, oversized body
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}/wrong`, { method: "POST" }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`http://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, { method: "POST" }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, { method: "GET" }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
            method: "POST",
            body: JSON.stringify({ cron: "*/15 * * * *", scheduledTime: 1798582200000 }),
          }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
            method: "POST",
            headers: { "x-internal-cron-signature": "sha256=deadbeef" },
            body: JSON.stringify({ cron: "*/15 * * * *", scheduledTime: 1798582200000 }),
          }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
            method: "POST",
            headers: { "x-internal-cron-signature": "sha256=deadbeef" },
            body: "x".repeat(5_000),
          }),
          env,
          mockCtx().ctx,
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await workerEntrypoint.fetch(
          new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
            method: "POST",
            headers: { "x-internal-cron-signature": "sha256=deadbeef" },
            body: JSON.stringify({ cron: "*/15 * * * *", scheduledTime: 1798582200000 }),
          }),
          makeMockEnv({ DB: db, ADMIN_TOKEN: "" }),
          mockCtx().ctx,
        )
      ).status,
    ).toBe(401);

    // 3) End-to-end scheduled("*/15 * * * *") delegates via SELF, never leaks ADMIN_TOKEN, logs feed failures + placement
    const nowUtc = new Date().toUTCString();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("mk.co.kr")) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.includes("policyNewsService2")) {
        return new Response(
          `<response><header><resultCode>0</resultCode></header><body></body></response>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return new Response(
        `<rss version="2.0"><channel><item><title>정상 뉴스</title><link>${url}#item1</link><pubDate>${nowUtc}</pubDate></item></channel></rss>`,
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    }) as unknown as typeof fetch;

    const origLog = console.log;
    const origWarn = console.warn;
    const logs: string[] = [];
    const warns: string[] = [];
    console.log = (msg: string) => logs.push(msg);
    console.warn = (msg: string) => warns.push(msg);
    try {
      const { ctx, waitPromises } = mockCtx();
      await workerEntrypoint.scheduled(
        {
          cron: "*/15 * * * *",
          scheduledTime: 1798582200000,
          noRetry() {},
        },
        env,
        ctx,
      );
      await Promise.all(waitPromises);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }

    expect(dispatchedRequests).toHaveLength(1);
    expect(dispatchedRequests[0]?.url).toBe(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`);
    const sigHeader = dispatchedRequests[0]?.headers.get("x-internal-cron-signature") ?? "";
    expect(sigHeader.startsWith("sha256=")).toBe(true);
    expect(sigHeader).not.toContain(adminSecret);
    expect(logs.join("\n")).not.toContain(adminSecret);
    expect(warns.join("\n")).not.toContain(adminSecret);

    const dispatchedLog = logs
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .find((entry) => entry["code"] === "scheduled-dispatched");
    expect(dispatchedLog).toMatchObject({
      code: "scheduled-dispatched",
      command: "feeds",
      placement: "remote-ICN",
      httpStatus: 200,
    });

    const feedWarnLog = warns
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .find((entry) => entry["code"] === "feeds-collected-with-failures");
    expect(feedWarnLog).toMatchObject({
      code: "feeds-collected-with-failures",
      feeds: 26,
      ok: 25,
      failedCount: 1,
      failed: [{ outlet: "매일경제", category: "economy", code: "http-403" }],
    });

    // 4) Fallback to direct execution when SELF is present but ADMIN_TOKEN is unset
    const createdIds: string[] = [];
    const envNoToken = makeMockEnv({
      DB: db,
      STAGING_MODE: "false",
      ADMIN_TOKEN: "",
      SELF: {
        async fetch() {
          throw new Error("SELF.fetch should not be called without ADMIN_TOKEN");
        },
      } as unknown as Fetcher,
      DAILY_WORKFLOW: {
        async create(opts: { id?: string }) {
          if (opts.id) createdIds.push(opts.id);
          return { id: opts.id ?? "wf" };
        },
      } as unknown as Workflow,
    });
    const fallbackWarns: string[] = [];
    console.warn = (msg: string) => fallbackWarns.push(msg);
    try {
      const { ctx, waitPromises } = mockCtx();
      await workerEntrypoint.scheduled(
        { cron: "10 22 * * *", scheduledTime: 1798582200000, noRetry() {} },
        envNoToken,
        ctx,
      );
      await Promise.all(waitPromises);
    } finally {
      console.warn = origWarn;
    }
    expect(createdIds).toEqual(["daily-2026-12-30-1798582200000"]);
    expect(fallbackWarns.some((w) => w.includes('"code":"scheduled-self-dispatch-skipped"'))).toBe(
      true,
    );

    // 5) Validly signed internal requests handle STAGING_MODE skip (200) and malformed JSON/schema (400)
    const signInternal = async (secret: string, bodyText: string) => {
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(`blog-internal-cron-v1\0${secret}`),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBytes = new Uint8Array(
        await crypto.subtle.sign("HMAC", key, encoder.encode(bodyText)),
      );
      return `sha256=${Array.from(sigBytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    };

    const badJsonBody = "{not-json";
    const badJsonRes = await workerEntrypoint.fetch(
      new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
        method: "POST",
        headers: { "x-internal-cron-signature": await signInternal(adminSecret, badJsonBody) },
        body: badJsonBody,
      }),
      env,
      mockCtx().ctx,
    );
    expect(badJsonRes.status).toBe(400);

    const badSchemaBody = JSON.stringify({ cron: "", scheduledTime: -1 });
    const badSchemaRes = await workerEntrypoint.fetch(
      new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
        method: "POST",
        headers: { "x-internal-cron-signature": await signInternal(adminSecret, badSchemaBody) },
        body: badSchemaBody,
      }),
      env,
      mockCtx().ctx,
    );
    expect(badSchemaRes.status).toBe(400);

    const stagingBody = JSON.stringify({ cron: "*/15 * * * *", scheduledTime: 1798582200000 });
    const stagingEnv = makeMockEnv({ DB: db, STAGING_MODE: "true", ADMIN_TOKEN: adminSecret });
    const stagingRes = await workerEntrypoint.fetch(
      new Request(`https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`, {
        method: "POST",
        headers: { "x-internal-cron-signature": await signInternal(adminSecret, stagingBody) },
        body: stagingBody,
      }),
      stagingEnv,
      mockCtx().ctx,
    );
    expect(stagingRes.status).toBe(200);
    expect(await stagingRes.json()).toEqual({ ok: true, skipped: "staging-mode" });
  });

  test("classifyHttpFetchError classifies workerd network Errors, Fetch TypeErrors, and Abort/Timeout while failing closed on logic errors", async () => {
    // Positive transient network Error variants (workerd / TCP / TLS / HTTP2 / wrapped cause)
    const transientErrors: unknown[] = [
      new Error("Network connection lost."),
      new Error("The network connection was lost."),
      new Error("The connection was reset"),
      new Error("Connection reset by peer"),
      new Error("read ECONNRESET"),
      new Error("write EPIPE"),
      new Error("Broken pipe"),
      new Error("socket hang up"),
      new Error("The socket connection was closed unexpectedly."),
      new Error("TLS handshake failed"),
      new Error("SSL connection error"),
      new Error("Premature close"),
      new Error("Unexpected EOF"),
      new Error("HTTP/2 stream closed with RST_STREAM"),
      new Error("fetch failed"),
      new Error("outer transport error", { cause: new Error("Network connection lost.") }),
      new TypeError("Failed to fetch"),
      new TypeError("socket hang up"),
      new DOMException("A network error occurred.", "NetworkError"),
    ];
    for (const err of transientErrors) {
      expect(isTransientHttpNetworkError(err)).toBe(true);
      const classified = classifyHttpFetchError(err, { host: "www.segye.com" });
      expect(classified).toBeInstanceOf(WorkerError);
      expect(classified?.code).toBe("http-network-or-redirect");
      expect(classified?.transient).toBe(true);
      expect(classified?.detail).toContain("www.segye.com:");
    }
    // Array predicate usage must not leak element index into internal cause recursion depth
    expect(transientErrors.every(isTransientHttpNetworkError)).toBe(true);

    // Timeout / Abort classification covers DOMException, Error with TimeoutError/AbortError name, and aborted signals
    const timeoutErr = Object.assign(new Error("The operation timed out."), {
      name: "TimeoutError",
    });
    const abortErr = Object.assign(new Error("Request aborted"), { name: "AbortError" });
    expect(isTransientHttpNetworkError(timeoutErr)).toBe(false);
    expect(isTransientHttpNetworkError(abortErr)).toBe(false);
    expect(isHttpTimeoutOrCancelledError(timeoutErr)).toBe(true);
    expect(isHttpTimeoutOrCancelledError(abortErr)).toBe(true);
    expect(classifyHttpFetchError(timeoutErr)).toMatchObject({
      code: "http-timeout-or-cancelled",
      transient: true,
    });
    expect(classifyHttpFetchError(abortErr)).toMatchObject({
      code: "http-timeout-or-cancelled",
      transient: true,
    });

    const abortedCtrl = new AbortController();
    abortedCtrl.abort("deadline");
    expect(
      classifyHttpFetchError(new Error("socket cancelled"), { signals: [abortedCtrl.signal] }),
    ).toMatchObject({
      code: "http-timeout-or-cancelled",
      transient: true,
    });

    // Fail-closed: non-network Errors and JS logic errors MUST NOT be misclassified
    const nonNetworkErrors: unknown[] = [
      new Error("arbitrary business logic failure"),
      new Error("D1_ERROR: UNIQUE constraint failed: articles.slug"),
      new Error("get: We encountered an internal error. Please try again. (10001)"),
      new ReferenceError("Network connection lost."),
      new RangeError("Network connection lost."),
      new SyntaxError("Unexpected end of JSON input"),
      new EvalError("Network connection lost."),
      new URIError("URI malformed"),
      new TypeError("Cannot read properties of undefined (reading 'read')"),
      new TypeError("reader.read is not a function"),
      new TypeError("Body has already been used"),
      new DOMException("The object is in an invalid state.", "InvalidStateError"),
      new WorkerError("http-403", false),
    ];
    for (const err of nonNetworkErrors) {
      expect(isTransientHttpNetworkError(err)).toBe(false);
      expect(classifyHttpFetchError(err, { host: "example.com" })).toBeNull();
    }
    // Even if a signal is aborted concurrently, logic errors and WorkerErrors remain fail-closed
    expect(
      classifyHttpFetchError(new ReferenceError("x is not defined"), {
        signals: [abortedCtrl.signal],
      }),
    ).toBeNull();
    expect(
      classifyHttpFetchError(new TypeError("Cannot read properties of undefined"), {
        signals: [abortedCtrl.signal],
      }),
    ).toBeNull();
    expect(
      classifyHttpFetchError(new WorkerError("http-403", false), {
        signals: [abortedCtrl.signal],
      }),
    ).toBeNull();

    // request() classifies both fetch() and response body stream Network connection lost. errors
    globalThis.fetch = (async () => {
      throw new Error("Network connection lost.");
    }) as unknown as typeof fetch;
    await expect(
      request("https://www.segye.com/Articles/RSSList/segye_recent.xml", {
        timeout: 5_000,
        maxBytes: 100_000,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toMatchObject({
      code: "http-network-or-redirect",
      transient: true,
      detail: "www.segye.com: Network connection lost.",
    });

    globalThis.fetch = (async () => {
      let emitted = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(new TextEncoder().encode("<rss>"));
            return;
          }
          controller.error(new Error("Network connection lost."));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    }) as unknown as typeof fetch;
    await expect(
      request("https://www.segye.com/Articles/RSSList/segye_recent.xml", {
        timeout: 5_000,
        maxBytes: 100_000,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toMatchObject({
      code: "http-network-or-redirect",
      transient: true,
      detail: "www.segye.com: Network connection lost.",
    });

    // request() fails closed on arbitrary non-network Error
    const logicErr = new Error("unexpected internal invariant failure");
    globalThis.fetch = (async () => {
      throw logicErr;
    }) as unknown as typeof fetch;
    await expect(
      request("https://www.segye.com/Articles/RSSList/segye_recent.xml", {
        timeout: 5_000,
        maxBytes: 100_000,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toBe(logicErr);

    // Malformed URL fails closed before fetch() instead of being misclassified as transient network error
    await expect(
      request("not-a-valid-url", {
        timeout: 5_000,
        maxBytes: 100_000,
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  test("collectFeeds retries workerd Network connection lost. on fetch and stream reads, isolates persistent failures in feed_health, and fails closed on non-network Errors", async () => {
    const db = await createSqliteD1();
    const nowIso = new Date().toUTCString();
    const rssXml = (title: string, link: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><item><title>${title}</title><link>${link}</link><pubDate>${nowIso}</pubDate></item></channel></rss>`;

    const testFeeds = [
      {
        url: "https://www.segye.com/Articles/RSSList/segye_recent.xml",
        outlet: "세계일보",
        category: "society" as const,
      },
      {
        url: "https://dropped.example.co.kr/rss.xml",
        outlet: "소켓단절매체",
        category: "economy" as const,
      },
      {
        url: "https://healthy.example.co.kr/rss.xml",
        outlet: "정상매체",
        category: "economy" as const,
      },
    ];

    const attempts = new Map<string, number>();
    const origWarn = console.warn;
    console.warn = () => undefined;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const n = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, n);

      if (url.includes("segye.com")) {
        if (n === 1) {
          throw new Error("Network connection lost.");
        }
        if (n === 2) {
          let firstChunk = true;
          const brokenBody = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (firstChunk) {
                firstChunk = false;
                controller.enqueue(new TextEncoder().encode("<rss>"));
                return;
              }
              controller.error(new Error("Network connection lost."));
            },
          });
          return new Response(brokenBody, {
            status: 200,
            headers: { "Content-Type": "application/xml" },
          });
        }
        return new Response(rssXml("세계일보 복구 기사", "https://www.segye.com/news/1"), {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }

      if (url.includes("dropped.example.co.kr")) {
        // Persistent mid-stream socket drop across all 3 attempts
        const alwaysBroken = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("Network connection lost."));
          },
        });
        return new Response(alwaysBroken, {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }

      return new Response(rssXml("정상 매체 기사", "https://healthy.example.co.kr/news/1"), {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    }) as unknown as typeof fetch;

    try {
      const result = await collectFeeds(db, makeSettings(), AbortSignal.timeout(10_000), testFeeds);
      expect(result.feeds).toBe(3);
      expect(result.ok).toBe(2);
      expect(result.inserted).toBe(2);
      expect(attempts.get("https://www.segye.com/Articles/RSSList/segye_recent.xml")).toBe(3);
      expect(attempts.get("https://dropped.example.co.kr/rss.xml")).toBe(3);
      expect(attempts.get("https://healthy.example.co.kr/rss.xml")).toBe(1);
      expect(result.failed).toEqual([
        { outlet: "소켓단절매체", category: "economy", code: "http-network-or-redirect" },
      ]);

      const healthRows = await db
        .prepare("SELECT outlet, code, streak FROM feed_health ORDER BY outlet")
        .all<{ outlet: string; code: string | null; streak: number }>();
      expect(healthRows.results).toEqual([
        { outlet: "세계일보", code: null, streak: 0 },
        { outlet: "소켓단절매체", code: "http-network-or-redirect", streak: 1 },
        { outlet: "정상매체", code: null, streak: 0 },
      ]);
    } finally {
      console.warn = origWarn;
    }

    // Non-network logic Error MUST NOT be retried or swallowed into feed_health
    const failClosedDb = await createSqliteD1();
    let logicCalls = 0;
    const nonNetworkErr = new Error("unexpected bug in feed runtime");
    globalThis.fetch = (async () => {
      logicCalls++;
      throw nonNetworkErr;
    }) as unknown as typeof fetch;
    const singleFeed = testFeeds[0];
    if (!singleFeed) throw new Error("expected test feed");
    await expect(
      collectFeeds(failClosedDb, makeSettings(), AbortSignal.timeout(5_000), [singleFeed]),
    ).rejects.toBe(nonNetworkErr);
    expect(logicCalls).toBe(1);
    const failClosedHealth = await failClosedDb.prepare("SELECT * FROM feed_health").all();
    expect(failClosedHealth.results).toHaveLength(0);
  });

  test("model.ts and deep-research.ts fall back on mid-stream Network connection lost. and fail closed on non-network Errors", async () => {
    await seedPromptForTest("trend-safety.md", "Classify topics.");
    await seedPromptForTest("deep-research.md", "Research topic.");
    const env = makeMockEnv();
    const settings = {
      ...parseSettings(env),
      LLM_NETWORK_RETRY_MS: 1,
      DEEP_RESEARCH_MODELS: ["deep-research-primary", "deep-research-fallback"],
    };

    // 1) model.ts SSE mid-stream Network connection lost. retries primary 3x then falls back to ais-helium
    const llmTried: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
      };
      llmTried.push(body.model);
      if (body.model === "gemini-helium") {
        let sent = false;
        const brokenSse = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"choices":[{"delta":{"content":"{\\"decisions\\":["}}]}\n\n',
                ),
              );
              return;
            }
            controller.error(new Error("Network connection lost."));
          },
        });
        return new Response(brokenSse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(
        streamFromChunks([
          'data: {"choices":[{"delta":{"content":"{\\"decisions\\":[{\\"keyword\\":\\"청약\\",\\"allow\\":true,\\"category\\":\\"economy\\",\\"lasting\\":true}]}"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    const sseFallback = await classify(
      [{ keyword: "청약", headlines: ["청약 일정"] }],
      settings,
      env.MEDIA,
      AbortSignal.timeout(5_000),
    );
    expect(sseFallback.get("청약")).toEqual({ category: "economy", lasting: true });
    expect(llmTried).toEqual(["gemini-helium", "gemini-helium", "gemini-helium", "ais-helium"]);

    // 2) model.ts non-SSE response.text() Network connection lost. also retries and falls back
    const textTried: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
      };
      textTried.push(body.model);
      if (body.model === "gemini-helium") {
        const brokenJsonBody = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("Network connection lost."));
          },
        });
        return new Response(brokenJsonBody, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                decisions: [{ keyword: "청약", allow: true, category: "economy", lasting: true }],
              }),
            },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const jsonFallback = await classify(
      [{ keyword: "청약", headlines: ["청약 일정"] }],
      settings,
      env.MEDIA,
      AbortSignal.timeout(5_000),
    );
    expect(jsonFallback.get("청약")).toEqual({ category: "economy", lasting: true });
    expect(textTried).toEqual(["gemini-helium", "gemini-helium", "gemini-helium", "ais-helium"]);

    // 3) model.ts fails closed on non-network Error (no retry, no fallback)
    let llmLogicCalls = 0;
    const llmLogicErr = new Error("unexpected llm serialization failure");
    globalThis.fetch = (async () => {
      llmLogicCalls++;
      throw llmLogicErr;
    }) as unknown as typeof fetch;
    await expect(
      classify(
        [{ keyword: "청약", headlines: ["청약 일정"] }],
        settings,
        env.MEDIA,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toBe(llmLogicErr);
    expect(llmLogicCalls).toBe(1);

    // 4) deep-research.ts falls back to next model when primary SSE stream throws Network connection lost.
    const seedSources = [
      {
        url: "https://news.example.co.kr/seed/1",
        title: "시드 기사",
        fetchedAt: "2026-12-30T00:00:00.000Z",
        publishedAt: "2026-12-30T00:00:00.000Z",
        content: "시드 기사 본문 내용입니다.",
      },
    ];
    const drUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      drUrls.push(url);
      if (url.includes("deep-research-primary")) {
        let pingSent = false;
        const brokenDrStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!pingSent) {
              pingSent = true;
              controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
              return;
            }
            controller.error(new Error("Network connection lost."));
          },
        });
        return new Response(brokenDrStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(
        streamFromChunks([
          `data: ${JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  parts: [{ text: "폴백 모델이 생성한 심층 리서치 요약입니다." }],
                },
              },
            ],
          })}\n\n`,
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    const drFallback = await enrichWithDeepResearch(
      "청약 일정",
      seedSources,
      settings,
      env.MEDIA,
      AbortSignal.timeout(5_000),
    );
    expect(drFallback.brief).toBe("폴백 모델이 생성한 심층 리서치 요약입니다.");
    expect(drUrls).toEqual([
      deepResearchStreamUrl(settings.LLM_BASE_URL, "deep-research-primary"),
      deepResearchStreamUrl(settings.LLM_BASE_URL, "deep-research-fallback"),
    ]);

    // 5) deep-research.ts degrades cleanly (deep-research-skipped) if all models hit Network connection lost.
    const drSignal = AbortSignal.timeout(5_000);
    const drCollector = bindRunCollector(drSignal);
    globalThis.fetch = (async () => {
      throw new Error("Network connection lost.");
    }) as unknown as typeof fetch;
    const drSkipped = await enrichWithDeepResearch(
      "청약 일정",
      seedSources,
      { ...settings, DEEP_RESEARCH_MODELS: ["deep-research-primary"] },
      env.MEDIA,
      drSignal,
    );
    expect(drSkipped).toEqual({ extraSources: [], brief: null });
    expect(drCollector.events()).toContainEqual(
      expect.objectContaining({
        status: "warning",
        code: "deep-research-skipped",
        cause: "http-network-or-redirect",
      }),
    );

    // 6) deep-research.ts fails closed on non-network Error (no fallback, not swallowed)
    let drLogicCalls = 0;
    const drLogicErr = new Error("unexpected deep-research invariant error");
    globalThis.fetch = (async () => {
      drLogicCalls++;
      throw drLogicErr;
    }) as unknown as typeof fetch;
    await expect(
      enrichWithDeepResearch(
        "청약 일정",
        seedSources,
        settings,
        env.MEDIA,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toBe(drLogicErr);
    expect(drLogicCalls).toBe(1);
  });
});

describe("SEO & GSC indexing diagnostics", () => {
  test("cutExcerpt preserves complete Korean sentences and appends ellipsis when truncating mid-sentence", () => {
    const completeSentence =
      "정부가 2027년 1월 1일부터 대중교통비 환급 혜택을 대폭 확대하며 아침 추가 환급 시간을 오전 4시로 앞당깁니다. 추가 세부 기준은 카드사와 지자체 안내 페이지를 통해 순차적으로 공지되며 기존 이용자는 별도 재발급 절차 없이 새 기준을 자동으로 적용받습니다. 시행 초기 혼선을 줄이기 위해 전용 콜센터와 누리집 안내도 확대됩니다.";
    expect(completeSentence.length).toBeGreaterThan(155);
    const cutComplete = cutExcerpt(completeSentence);
    expect(cutComplete).toBe(
      "정부가 2027년 1월 1일부터 대중교통비 환급 혜택을 대폭 확대하며 아침 추가 환급 시간을 오전 4시로 앞당깁니다. 추가 세부 기준은 카드사와 지자체 안내 페이지를 통해 순차적으로 공지되며 기존 이용자는 별도 재발급 절차 없이 새 기준을 자동으로 적용받습니다.",
    );

    const noBreakLong =
      "정부가 2027년 1월 1일부터 전국 모든 대중교통 이용객을 대상으로 아침 추가 환급 시작 시각을 오전 4시로 앞당기고 만 13세부터 18세까지 청소년 기본 환급률을 기존 20%에서 30%로 상향하는 개편 방안을 발표했으며 향후 추가 예산과 세부 시행 지침을 순차 공개할 예정이며 추가 지원 기준과 적용 대상도 함께 발표할 예정";
    expect(noBreakLong.length).toBeGreaterThan(155);
    const cutEllipsis = cutExcerpt(noBreakLong);
    expect(cutEllipsis.length).toBeLessThanOrEqual(155);
    expect(cutEllipsis.endsWith("…")).toBe(true);
  });

  test("normalizeOpenDataHtmlForDiff ignores midnight date-stamp ticks while keeping semantic changes", () => {
    const day1 =
      '<article class="bm-apt" data-as-of="2026-12-30"><p class="bm-apt__status">2026-12-30 (KST) 기준 · 접수 예정</p></article>';
    const day2Same =
      '<article class="bm-apt" data-as-of="2026-12-31"><p class="bm-apt__status">2026-12-31 (KST) 기준 · 접수 예정</p></article>';
    const day2Changed =
      '<article class="bm-apt" data-as-of="2026-12-31"><p class="bm-apt__status">2026-12-31 (KST) 기준 · 1순위 해당지역 접수일</p></article>';
    expect(normalizeOpenDataHtmlForDiff(day1)).toBe(normalizeOpenDataHtmlForDiff(day2Same));
    expect(normalizeOpenDataHtmlForDiff(day1)).not.toBe(normalizeOpenDataHtmlForDiff(day2Changed));
  });

  test("deleteGscSitemap and cleanupStaleGscSitemaps remove retired sitemaps, keep main, and respect STAGING_MODE", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/sitemaps")) {
        return new Response(
          JSON.stringify({
            sitemap: [
              { path: "https://blog.jclee.me/wp-sitemap.xml", errors: 0, warnings: 0 },
              { path: "https://blog.jclee.me/news-sitemap.xml", errors: 1, warnings: 0 },
              {
                path: "https://blog.jclee.me/wp-sitemap-posts-page-1.xml",
                errors: 1,
                warnings: 0,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const oauthEnv = {
      GOOGLE_OAUTH_REFRESH_TOKEN: "r",
      GOOGLE_OAUTH_CLIENT_ID: "c",
      GOOGLE_OAUTH_CLIENT_SECRET: "s",
    };

    const stagingRes = await cleanupStaleGscSitemaps(
      makeMockEnv({ STAGING_MODE: "true", ...oauthEnv }),
      AbortSignal.timeout(5_000),
    );
    expect(stagingRes).toEqual({ removed: [], failed: [], remaining: [], submittedMain: false });
    expect(calls).toHaveLength(0);

    const prodRes = await cleanupStaleGscSitemaps(
      makeMockEnv(oauthEnv),
      AbortSignal.timeout(5_000),
    );
    expect(prodRes).toEqual({
      removed: ["/news-sitemap.xml", "/wp-sitemap-posts-page-1.xml"],
      failed: [],
      remaining: ["/wp-sitemap.xml"],
      submittedMain: false,
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);

    const delStaging = await deleteGscSitemap(
      makeMockEnv({ STAGING_MODE: "true", ...oauthEnv }),
      "/news-sitemap.xml",
      AbortSignal.timeout(5_000),
    );
    expect(delStaging).toEqual({ status: "skipped" });
  });

  test("runVisitorsReport preserves inspection diagnostics, surfaces anomalies, and cleans retired sitemaps", async () => {
    const slackBodies: string[] = [];
    const deletedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "tok-vis" }), { status: 200 });
      }
      if (url.includes(":runReport")) {
        return new Response(JSON.stringify({ rows: [], rowCount: 0 }), { status: 200 });
      }
      if (url.includes("/searchAnalytics/query")) {
        return new Response(
          JSON.stringify({ rows: [{ keys: ["2026-12-29"], impressions: 0, clicks: 0 }] }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.endsWith("/sitemaps")) {
        return new Response(
          JSON.stringify({
            sitemap: [
              { path: "https://blog.jclee.me/wp-sitemap.xml", errors: 0, warnings: 0 },
              { path: "https://blog.jclee.me/news-sitemap.xml", errors: 1, warnings: 0 },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "DELETE") {
        deletedUrls.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/urlInspection/index:inspect")) {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          inspectionUrl?: string;
        };
        const isScore = body.inspectionUrl?.includes("housing-subscription-score");
        return new Response(
          JSON.stringify({
            inspectionResult: {
              indexStatusResult: {
                verdict: "NEUTRAL",
                coverageState: "발견됨 - 현재 색인이 생성되지 않음",
                robotsTxtState: isScore ? "DISALLOWED" : "ALLOWED",
                indexingState: isScore ? "BLOCKED_BY_META_TAG" : "INDEXING_ALLOWED",
                pageFetchState: isScore ? "ROBOTS_TXT_BLOCKED" : "SUCCESSFUL",
                ...(isScore ? { googleCanonical: "https://blog.jclee.me/" } : {}),
                referringUrls: ["https://blog.jclee.me/"],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/chat.postMessage")) {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          text?: string;
        };
        slackBodies.push(body.text ?? "");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const { Database } = await import("bun:sqlite");
    const schemaSql = await Bun.file(
      new URL("../migrations/0001_initial.sql", import.meta.url),
    ).text();
    const sqlite = new Database(":memory:");
    sqlite.exec(schemaSql);
    const wrapStmt = (sql: string, params: unknown[] = []) => ({
      bind(...args: unknown[]) {
        return wrapStmt(sql, args);
      },
      async first<T = unknown>() {
        return (sqlite.query(sql).get(...(params as never[])) as T | null | undefined) ?? null;
      },
      async all<T = unknown>() {
        return {
          results: sqlite.query(sql).all(...(params as never[])) as T[],
          success: true,
          meta: { changes: 0 },
        };
      },
      async run() {
        const info = sqlite.query(sql).run(...(params as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    });
    const d1 = { prepare: (sql: string) => wrapStmt(sql) } as unknown as D1Database;

    const env = makeMockEnv({
      DB: d1,
      GOOGLE_OAUTH_REFRESH_TOKEN: "r",
      GOOGLE_OAUTH_CLIENT_ID: "c",
      GOOGLE_OAUTH_CLIENT_SECRET: "s",
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_CHANNEL_ID: "C123",
    });

    const result = await runVisitorsReport(env, AbortSignal.timeout(5_000));
    expect(result.status).toBe("succeeded");
    expect(deletedUrls.some((u) => u.includes("news-sitemap.xml"))).toBe(true);
    expect(slackBodies).toHaveLength(1);
    expect(slackBodies[0]).toContain("robots:DISALLOWED");
    expect(slackBodies[0]).toContain("수집상태:ROBOTS_TXT_BLOCKED");
    expect(slackBodies[0]).toContain("색인상태:BLOCKED_BY_META_TAG");
    expect(slackBodies[0]).toContain("구글대표URL:https://blog.jclee.me/");
  });

  test("admin /admin/seo/inspect and /admin/seo/sitemaps/cleanup enforce auth and return structured JSON", async () => {
    const env = makeMockEnv({
      ADMIN_TOKEN: "secret-admin-tok",
      GOOGLE_OAUTH_REFRESH_TOKEN: "r",
      GOOGLE_OAUTH_CLIENT_ID: "c",
      GOOGLE_OAUTH_CLIENT_SECRET: "s",
    });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    // Unauthorized without Bearer token
    for (const path of ["/admin/seo/inspect", "/admin/seo/sitemaps/cleanup"]) {
      const unauth = await handleAdminRequest(
        new Request(`https://blog.jclee.me${path}`, { method: "POST" }),
        env,
        ctx,
      );
      expect(unauth.status).toBe(401);
    }

    // Reject cross-origin URLs
    const badOrigin = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/seo/inspect", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-admin-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls: ["https://evil.example.com/"] }),
      }),
      env,
      ctx,
    );
    expect(badOrigin.status).toBe(400);

    // Returns 503 cleanly when credentials are missing
    const noCredsEnv = makeMockEnv({ ADMIN_TOKEN: "secret-admin-tok" });
    const noCredsInspect = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/seo/inspect", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-admin-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls: ["https://blog.jclee.me/"] }),
      }),
      noCredsEnv,
      ctx,
    );
    expect(noCredsInspect.status).toBe(503);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "tok-admin" }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/sitemaps")) {
        return new Response(
          JSON.stringify({
            sitemap: [
              { path: "https://blog.jclee.me/wp-sitemap.xml", errors: 0 },
              { path: "https://blog.jclee.me/news-sitemap.xml", errors: 1 },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/urlInspection/index:inspect")) {
        return new Response(
          JSON.stringify({
            inspectionResult: {
              indexStatusResult: {
                verdict: "PASS",
                coverageState: "제출되고 색인이 생성되었습니다.",
                robotsTxtState: "ALLOWED",
                pageFetchState: "SUCCESSFUL",
                referringUrls: ["https://example.org/"],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const inspectRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/seo/inspect", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-admin-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls: ["https://blog.jclee.me/"] }),
      }),
      env,
      ctx,
    );
    expect(inspectRes.status).toBe(200);
    const inspectBody = (await inspectRes.json()) as {
      ok: boolean;
      inspections: Record<string, { pageFetchState?: string; referringUrls?: string[] }>;
    };
    expect(inspectBody.ok).toBe(true);
    expect(inspectBody.inspections["https://blog.jclee.me/"]?.pageFetchState).toBe("SUCCESSFUL");
    expect(inspectBody.inspections["https://blog.jclee.me/"]?.referringUrls).toEqual([
      "https://example.org/",
    ]);

    const cleanupRes = await handleAdminRequest(
      new Request("https://blog.jclee.me/admin/seo/sitemaps/cleanup", {
        method: "POST",
        headers: { Authorization: "Bearer secret-admin-tok" },
      }),
      env,
      ctx,
    );
    expect(cleanupRes.status).toBe(200);
    const cleanupBody = (await cleanupRes.json()) as { ok: boolean; removed: string[] };
    expect(cleanupBody.ok).toBe(true);
    expect(cleanupBody.removed).toEqual(["/news-sitemap.xml"]);
  });
});
