import { describe, expect, spyOn, test } from "bun:test";
import { ArticleSchema, BlogStore } from "../../src/core";
import { fetchSource } from "../../automation/collect";
import {
  consumeDeepResearchSse,
  deepResearchStreamUrl,
  isExcludedResearchUrl,
  rankResearchUrls,
  resolveResearchUrl,
  sanitizeResearchBrief,
} from "../../automation/deep-research";
import { trendPick } from "../../automation/trends";
import { checkPublicContent } from "../../automation/validate";
import { run } from "../../automation/worker";
import { dailyArticleId, fixture } from "./fixture";

const NEWS_PAGE = `<article><p>${"주택담보대출 금리 변동과 상환 부담 분석이 이어지고 있습니다. ".repeat(15)}</p></article>`;
const OFFICIAL_HTML = `<!doctype html><html><head><title>한국주택금융공사 보금자리론 공식 안내</title></head><body><nav><a href="/">메뉴</a></nav><main><h1>보금자리론 지원 대상</h1><p>${"부부합산 연소득 7천만 원 이하 무주택 세대주에게 고정금리 주택담보대출을 지원합니다. ".repeat(10)}</p></main><footer>저작권 안내</footer></body></html>`;
const TABLE_ONLY_HTML = `<!doctype html><html><head><title>청약홈 가점 기준표</title></head><body><table><tr><th>구분</th><th>점수 기준</th></tr><tr><td>무주택 기간</td><td>${"만 30세 이후 무주택 기간에 따라 최대 32점을 부여하며 혼인신고일 기준을 적용합니다. ".repeat(6)}</td></tr></table></body></html>`;

function sseBody(events: readonly unknown[], done = true): string {
  const lines = events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
  if (done) lines.push("data: [DONE]\n\n");
  return lines.join("");
}

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function setupDeepResearchDaily() {
  const f = await fixture();
  const keyword = "보금자리론 금리 개편";
  f.state.feed = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel><item><title>${keyword}</title><ht:approx_traffic>2000+</ht:approx_traffic>${[
    1, 2,
  ]
    .map(
      (i) =>
        `<ht:news_item><ht:news_item_title>${keyword} 보도 ${i}</ht:news_item_title><ht:news_item_url>${f.server.url}news/n${i}</ht:news_item_url></ht:news_item>`,
    )
    .join("")}</item></channel></rss>`;
  f.state.news = { n1: NEWS_PAGE, n2: NEWS_PAGE };
  f.state.officialPages["hf-guide"] = OFFICIAL_HTML;
  f.state.officialPages["score-table"] = TABLE_ONLY_HTML;
  f.state.deepResearchRedirects["r1"] = `${f.server.url}official/hf-guide`;
  f.state.deepResearchRedirects["r2"] = `${f.server.url}official/score-table`;
  f.state.deepResearchRedirects["r-ugc"] = "https://example.tistory.com/post/1";
  f.state.deepResearchRedirects["r-pdf"] = `${f.server.url}official/guide.pdf`;
  f.state.deepResearchHead405.push("r2");

  const sse = sseBody([
    {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: "생각 과정입니다." },
              {
                text: `## 핵심 요약\n보금자리론 소득 요건과 가점 기준을 정리합니다 [cite: 1, 2].\n\n참고 [공식 안내](${f.server.url}grounding-api-redirect/r1) 및 https://blog.naver.com/test/1\n\n**Sources:**\n1. [hf.go.kr](${f.server.url}grounding-api-redirect/r1)`,
              },
            ],
          },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: `${f.server.url}grounding-api-redirect/r-ugc`, title: "tistory.com" } },
              { web: { uri: `${f.server.url}grounding-api-redirect/r1`, title: "hf.go.kr" } },
            ],
          },
          citationMetadata: {
            citationSources: [
              { uri: `${f.server.url}grounding-api-redirect/r2`, title: "" },
              { uri: `${f.server.url}grounding-api-redirect/r-pdf`, title: "guide.pdf" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    },
  ]);

  const env = {
    ...f.env,
    TOPIC_MODE: "trends" as const,
    DEEP_RESEARCH_MODELS: ["deep-research-primary", "deep-research-secondary"],
  };
  return { ...f, env, sse, keyword };
}

describe("deep research helpers", () => {
  test("deepResearchStreamUrl strips /v1 and targets native SSE", () => {
    expect(deepResearchStreamUrl("http://192.168.50.220:8317/v1", "deep-research-preview")).toBe(
      "http://192.168.50.220:8317/v1beta/models/deep-research-preview:streamGenerateContent?alt=sse",
    );
  });

  test("consumeDeepResearchSse skips thoughts, handles split CRLF, and extracts citations", async () => {
    const stream = streamFromChunks([
      ": keepalive\r\n",
      'data: {"candidates":[{"content":{"parts":[\r',
      '\ndata: {"thought":true,"text":"내부 생각"},{"text":"첫 문단 [링크](https://www.hf.go.kr/guide)"}]}}]}\r\n\r\n',
      `data: {"candidates":[{"content":{"parts":[{"text":"https://www.bok.or.kr/portal/main에 공개되었습니다."}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://applyhome.co.kr/ai/aia/selectAPTLttotPblancListView.do","title":"청약홈"}}]},"citationMetadata":{"citationSources":[{"uri":"https://www.law.go.kr/법령/주택법","title":"국가법령정보센터"}]},"finishReason":"STOP"}]}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const report = await consumeDeepResearchSse(stream, "deep-research-preview");
    expect(report.reportMarkdown).not.toContain("내부 생각");
    expect(report.reportMarkdown).toContain("첫 문단");
    expect(report.citations).toEqual([
      {
        url: "https://applyhome.co.kr/ai/aia/selectAPTLttotPblancListView.do",
        title: "청약홈",
      },
      {
        url: "https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%A3%BC%ED%83%9D%EB%B2%95",
        title: "국가법령정보센터",
      },
      { url: "https://www.hf.go.kr/guide", title: "링크" },
      { url: "https://www.bok.or.kr/portal/main", title: "www.bok.or.kr" },
    ]);
  });

  test("rankResearchUrls puts .go.kr and applyhome before .or.kr and others while filtering exclusions", () => {
    expect(isExcludedResearchUrl("https://m.blog.naver.com/abc/123")).toBe(true);
    expect(isExcludedResearchUrl("https://www.molit.go.kr/report.pdf")).toBe(true);
    expect(
      isExcludedResearchUrl("https://vertexaisearch.cloud.google.com/grounding-api-redirect/x"),
    ).toBe(true);
    expect(isExcludedResearchUrl("https://www.hf.go.kr/ko/sub01/sub01_01.do")).toBe(false);

    const ranked = rankResearchUrls([
      { url: "https://www.hankyung.com/article/1", title: "한경" },
      { url: "https://www.bok.or.kr/portal/main/main.do", title: "한은" },
      { url: "https://www.molit.go.kr/USR/NEWS/m_71/dtl.jsp", title: "국토부" },
      { url: "https://www.applyhome.co.kr/co/coa/selectMainView.do", title: "청약홈" },
    ]);
    expect(ranked.map((r) => r.url)).toEqual([
      "https://www.molit.go.kr/USR/NEWS/m_71/dtl.jsp",
      "https://www.applyhome.co.kr/co/coa/selectMainView.do",
      "https://www.bok.or.kr/portal/main/main.do",
      "https://www.hankyung.com/article/1",
    ]);
  });

  test("sanitizeResearchBrief removes sources section, cite tags, and all URLs", () => {
    const raw =
      "## 비교\n기준은 [보금자리론 안내](https://www.hf.go.kr/a) 참조 [cite: 1, 2].\n직접 링크: https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc\n\n**Sources:**\n1. [hf.go.kr](https://www.hf.go.kr/a)";
    const sanitized = sanitizeResearchBrief(raw);
    expect(sanitized).toBe("## 비교\n기준은 보금자리론 안내 참조.\n직접 링크:");
  });

  test("reference HTML extraction handles main/article, table fallback, title adoption, and binary rejection", async () => {
    const f = await fixture();
    f.state.officialPages["main"] = OFFICIAL_HTML;
    f.state.officialPages["table"] = TABLE_ONLY_HTML;
    f.state.officialPages["pdf"] = "%PDF-1.7\n1 0 obj";
    f.state.officialPages["thin"] = "<html><body><p>짧은 글</p></body></html>";

    const mainSource = await fetchSource(
      { url: `${f.server.url}official/main`, title: "hf.go.kr", format: "reference" },
      f.env,
      AbortSignal.timeout(5000),
    );
    expect(mainSource.title).toBe("한국주택금융공사 보금자리론 공식 안내");
    expect(mainSource.publishedAt).toBeNull();
    expect(mainSource.content).toContain("고정금리 주택담보대출");
    expect(mainSource.content).not.toContain("메뉴");
    expect(mainSource.content).not.toContain("저작권 안내");

    const tableSource = await fetchSource(
      { url: `${f.server.url}official/table`, title: "example.or.kr", format: "reference" },
      f.env,
      AbortSignal.timeout(5000),
    );
    expect(tableSource.title).toBe("청약홈 가점 기준표");
    expect(tableSource.content).toContain("최대 32점");

    const pdfErr = await fetchSource(
      { url: `${f.server.url}official/pdf`, title: "pdf", format: "reference" },
      f.env,
      AbortSignal.timeout(5000),
    ).catch((error: unknown) => error);
    expect(pdfErr).toMatchObject({ code: "invalid-external-data" });

    const thinErr = await fetchSource(
      { url: `${f.server.url}official/thin`, title: "thin", format: "reference" },
      f.env,
      AbortSignal.timeout(5000),
    ).catch((error: unknown) => error);
    expect(thinErr).toMatchObject({ code: "source-without-article-text" });
  });

  test("resolveResearchUrl follows 302 including 405 HEAD->GET fallback and drops 404", async () => {
    const f = await fixture();
    f.state.deepResearchRedirects["ok"] = `${f.server.url}official/hf`;
    f.state.deepResearchRedirects["get-only"] = `${f.server.url}official/score`;
    f.state.deepResearchHead405.push("get-only");

    expect(
      await resolveResearchUrl(
        `${f.server.url}grounding-api-redirect/ok`,
        f.env,
        AbortSignal.timeout(5000),
      ),
    ).toBe(`${f.server.url}official/hf`);
    expect(
      await resolveResearchUrl(
        `${f.server.url}grounding-api-redirect/get-only`,
        f.env,
        AbortSignal.timeout(5000),
      ),
    ).toBe(`${f.server.url}official/score`);
    expect(
      await resolveResearchUrl(
        `${f.server.url}grounding-api-redirect/missing`,
        f.env,
        AbortSignal.timeout(5000),
      ),
    ).toBeNull();
  });
});

describe("deep research pipeline integration", () => {
  test("daily enriches trend article with fetched reference snapshots, sanitized brief, and refresh persistence", async () => {
    const f = await setupDeepResearchDaily();
    f.state.deepResearchResponses["deep-research-primary"] = f.sse;

    await run({ command: "daily" }, f.env);

    // No systemInstruction is sent to AI Studio Deep Research agents.
    expect(f.state.deepResearchRequests).toHaveLength(1);
    expect(f.state.deepResearchRequests[0]?.body).not.toHaveProperty("systemInstruction");
    expect(f.state.models).toEqual(["fixture-model", "fixture-model"]);

    // Writer model receives sanitized brief with zero redirect or raw URLs.
    expect(f.state.researchBriefs).toHaveLength(1);
    const brief = f.state.researchBriefs[0] ?? "";
    expect(brief).toContain("보금자리론 소득 요건");
    expect(brief).not.toContain("grounding-api-redirect");
    expect(brief).not.toContain("**Sources:**");
    expect(brief).not.toContain("[cite:");
    expect(brief).not.toMatch(/https?:\/\//);

    const id = dailyArticleId(f.env.BLOG_DATA_DIR);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    const article = store.content.getArticle(id);
    expect(article?.sources.map((s) => s.url)).toEqual([
      `${f.server.url}official/hf-guide`,
      `${f.server.url}official/score-table`,
      `${f.server.url}news/n1`,
      `${f.server.url}news/n2`,
    ]);
    const pick = trendPick(store, id);
    expect(pick?.config.sources.map((s) => s.format)).toEqual([
      "reference",
      "reference",
      "news",
      "news",
    ]);

    // Refresh uses remembered reference + news sources without re-running Deep Research.
    f.state.revision = "second";
    await run({ command: "refresh", articleId: id, key: "refresh-dr-1" }, f.env);
    expect(f.state.deepResearchRequests).toHaveLength(1);
    expect(f.wp.posts[0]?.title).toContain("second");
  });

  test("falls back from 429/503 to secondary Deep Research model", async () => {
    const f = await setupDeepResearchDaily();
    f.state.deepResearchResponses["deep-research-primary"] = 429;
    f.state.deepResearchResponses["deep-research-secondary"] = f.sse;

    await run({ command: "daily" }, f.env);
    expect(f.state.deepResearchRequests.map((r) => r.model)).toEqual([
      "deep-research-primary",
      "deep-research-secondary",
    ]);
    using store = new BlogStore({ root: f.env.BLOG_DATA_DIR });
    const article = store.content.getArticle(dailyArticleId(f.env.BLOG_DATA_DIR));
    expect(article?.sources.some((s) => s.url === `${f.server.url}official/hf-guide`)).toBe(true);
  });

  test("does not fall back on 504 or timeout; logs deep-research-skipped and still publishes seed news", async () => {
    const f = await setupDeepResearchDaily();
    const warnings: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });
    try {
      f.state.deepResearchResponses["deep-research-primary"] = 504;
      f.state.deepResearchResponses["deep-research-secondary"] = f.sse;
      await run({ command: "daily" }, f.env);
      expect(f.state.deepResearchRequests.map((r) => r.model)).toEqual(["deep-research-primary"]);
      expect(warnings.some((w) => w.includes("deep-research-skipped"))).toBe(true);
      expect(f.wp.posts).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }

    const fTimeout = await setupDeepResearchDaily();
    const timeoutWarnings: string[] = [];
    const timeoutSpy = spyOn(console, "warn").mockImplementation((msg: unknown) => {
      timeoutWarnings.push(String(msg));
    });
    try {
      fTimeout.state.deepResearchResponses["deep-research-primary"] = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": waiting\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      fTimeout.state.deepResearchResponses["deep-research-secondary"] = fTimeout.sse;
      await run({ command: "daily" }, { ...fTimeout.env, DEEP_RESEARCH_TIMEOUT_MS: 50 });
      expect(fTimeout.state.deepResearchRequests.map((r) => r.model)).toEqual([
        "deep-research-primary",
      ]);
      expect(timeoutWarnings.some((w) => w.includes("deep-research-skipped"))).toBe(true);
      expect(fTimeout.wp.posts).toHaveLength(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  test("401 from Deep Research propagates as global model auth failure", async () => {
    const f = await setupDeepResearchDaily();
    f.state.deepResearchResponses["deep-research-primary"] = 401;
    const failure = await run({ command: "daily" }, f.env).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "http-401" });
    expect(f.wp.posts).toHaveLength(0);
  });

  test("checkPublicContent rejects Deep Research model ID leakage", async () => {
    const f = await fixture();
    const hash = "a".repeat(64);
    const at = "2026-12-15T00:00:00.000Z";
    const article = ArticleSchema.parse({
      id: "daily-2026-12-15",
      slug: "test-leak",
      title: "테스트 제목",
      description: "테스트 설명",
      category: "economy",
      tags: ["테스트"],
      language: "ko",
      publishedAt: at,
      updatedAt: at,
      markdown: "본문에서 deep-research-secret-id 모델을 언급합니다. [출처](https://example.com/a)",
      sources: [
        {
          sourceId: hash,
          url: "https://example.com/a",
          title: "출처",
          fetchedAt: at,
          contentHash: hash,
        },
      ],
      evidence: [{ sourceId: hash, quote: "본문" }],
      generation: { model: f.env.LLM_MODEL, promptVersion: "trend-article-v1", generatedAt: at },
    });
    expect(() =>
      checkPublicContent(article, { ...f.env, DEEP_RESEARCH_MODELS: ["deep-research-secret-id"] }),
    ).toThrow("internal-metadata-in-output");
  });
});
