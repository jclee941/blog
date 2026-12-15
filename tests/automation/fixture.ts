import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "bun:test";
import { z } from "zod";
import { ArticleSchema, BlogStore } from "../../src/core";
import { settings } from "../../automation/config";
import { wordpressFixture } from "./wordpress-fixture";
import { googleNewsFixture } from "./google-news-fixture";
import { openDataFixture } from "./opendata-fixture";

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blog-worker-"));
  const state = {
    model: "valid",
    source: "valid",
    generationCount: 0,
    today: "",
    // existingTags of the latest generation request.
    existingTags: [] as string[],
    imageCount: 0,
    geminiImageParts: null as unknown[] | null,
    image: "valid",
    // Image requests after this many answer 429.
    imagesBeforeFailure: Number.POSITIVE_INFINITY,
    imageModels: [] as string[],
    imagePrompts: [] as string[],
    unknownImageModels: [] as string[],
    imageTransientOnce: false,
    imageBase64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    trendCategory: "life",
    templateCategory: "",
    allowedCategories: undefined as string[] | undefined,
    // Category of articles from the official source list; empty keeps the template's.
    sourceCategory: "",
    markdown: "",
    revision: "first",
    slug: "cron-concurrency-guide",
    // Google Trends RSS body and news pages (path under /news/ -> HTML, or an HTTP status).
    feed: "",
    news: {} as Record<string, string | number>,
    // Query string of the latest request for each news path.
    newsQueries: {} as Record<string, string>,
    newsAfterGeneration: {} as Record<string, { after: number; response: string | number }>,
    generationStatus: {} as Record<string, number>,
    // Trends whose article reply runs out of max_tokens while the model is still reasoning.
    truncatedTrends: [] as string[],
    // Trends whose article reply is prose instead of JSON.
    proseTrends: [] as string[],
    // Keywords the safety classifier denies; every other topic is allowed.
    modelDeny: [] as string[],
    // Category the safety classifier suggests per keyword; omitted keywords get none.
    modelCategories: {} as Record<string, string>,
    // Keywords the classifier marks as lasting search demand; every other topic gets false.
    modelLasting: [] as string[],
    invalidClassificationFor: "",
    classifyCount: 0,
    // response_format.type and model of every model call, in order.
    responseFormats: [] as string[],
    models: [] as string[],
    // Model ids the gateway no longer serves: 400 model_not_found, like a renamed gateway id.
    unknownModels: [] as string[],
    // Ids the gateway lists at /models.
    servedModels: [] as string[],
    // Model ids whose requests never finish, like a web-app model that stopped answering.
    stalledModels: [] as string[],
    // Called each time a request starts to stall, so a test can act while the run is waiting.
    onStall: null as (() => void) | null,
    // Body length: filler repeats in the first answer and in an answer to an expansion request.
    repeats: 1,
    // Replies wrapped in a Markdown code fence, as some gateway models send even strict JSON.
    fencedReplies: false,
    // Classifier replies say "decision": "allow" | "deny" with a reason, ignoring the schema.
    decisionReplies: false,
    expandedRepeats: null as number | null,
    expansions: 0,
    // Trends whose answers stay short even when expansion is requested.
    shortTrends: [] as string[],
    // Models whose expansions stay short too.
    shortModels: [] as string[],
    // Trailing sources the model leaves out as an unrelated story.
    dropSources: 0,
    // Leave the intro and a section unlinked; selected trends also resist repair.
    missingSectionLinks: false,
    unlinkedTrends: [] as string[],
    // Key points and illustration briefs of every answer; null leaves the field out.
    keyPoints: null as unknown[] | null,
    illustrations: null as unknown[] | null,
    // First answers cite only the first source; a request to use more sources answers with all
    // of them, only the first again, or unusable output.
    citeOne: false,
    broadened: "all" as "all" | "one" | "invalid",
    broadenings: 0,
    researchBriefs: [] as Array<string | undefined>,
    deepResearchRequests: [] as Array<{ model: string; body: unknown }>,
    deepResearchResponses: {} as Record<
      string,
      number | string | ((req: Request, payload: unknown) => Response)
    >,
    deepResearchRedirects: {} as Record<string, string | number>,
    deepResearchHead405: [] as string[],
    officialPages: {} as Record<string, string | number>,
  };
  const wordpress = wordpressFixture({ user: "fixture-writer", password: "fixture-app-password" });
  const googleNews = googleNewsFixture();
  const openData = openDataFixture(SERVICE_KEY);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/wp-json/")) return wordpress.handle(req);
      const openDataResponse = openData.handle(req);
      if (openDataResponse) return openDataResponse;
      const googleResponse = await googleNews.handle(req);
      if (googleResponse) return googleResponse;
      if (path === "/trends.xml") return new Response(state.feed, { headers: XML });
      if (path.startsWith("/news/")) {
        const id = path.slice("/news/".length);
        state.newsQueries[id] = new URL(req.url).search;
        const change = state.newsAfterGeneration[id];
        const after = change && state.generationCount >= change.after ? change.response : undefined;
        if (typeof after === "string") return Response.redirect(after, 302);
        const page = after ?? state.news[id] ?? 404;
        return typeof page === "number"
          ? new Response("unavailable", { status: page })
          : new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (path === "/source") {
        if (state.source === "rate-after-refresh" && state.generationCount >= 2) {
          return new Response("limited", { status: 429 });
        }
        if (state.source === "rate") return new Response("limited", { status: 429 });
        if (state.source === "redirect") return Response.redirect(`${server.url}private`, 302);
        if (state.source === "large") return new Response("x".repeat(10000));
        return new Response(
          `Official source ${state.revision}: scheduled jobs require concurrency control.`,
        );
      }
      if (path.startsWith("/official/")) {
        const id = path.slice("/official/".length);
        const page = state.officialPages[id] ?? 404;
        return typeof page === "number"
          ? new Response("unavailable", { status: page })
          : new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (path.startsWith("/grounding-api-redirect/")) {
        const id = path.slice("/grounding-api-redirect/".length);
        const target = state.deepResearchRedirects[id];
        if (typeof target === "number")
          return new Response("redirect unavailable", { status: target });
        if (typeof target === "string") {
          if (req.method === "HEAD" && state.deepResearchHead405.includes(id)) {
            return new Response("method not allowed", { status: 405 });
          }
          return new Response(null, { status: 302, headers: { location: target } });
        }
        return new Response("not found", { status: 404 });
      }
      const deepResearch = /^\/gateway\/v1beta\/models\/([^/]+):streamGenerateContent$/.exec(
        path,
      )?.[1];
      if (deepResearch) {
        if (req.method !== "POST" || req.headers.get("authorization") !== "Bearer fixture-only-key")
          return new Response(null, { status: 401 });
        if (new URL(req.url).search !== "?alt=sse") {
          return new Response("bad query", { status: 400 });
        }
        const payload: unknown = await req.json();
        const model = decodeURIComponent(deepResearch);
        state.deepResearchRequests.push({ model, body: payload });
        const scripted = state.deepResearchResponses[model];
        if (typeof scripted === "number") {
          return new Response("deep research error", { status: scripted });
        }
        if (typeof scripted === "function") return scripted(req, payload);
        if (typeof scripted === "string") {
          return new Response(scripted, {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response("not configured", { status: 404 });
      }
      const native = /^\/gateway\/v1beta\/models\/([^/]+):generateContent$/.exec(path)?.[1];
      if (native || path === "/gateway/v1/images/generations") {
        if (req.method !== "POST" || req.headers.get("authorization") !== "Bearer fixture-only-key")
          return new Response(null, { status: 401 });
        const payload: unknown = await req.json();
        const input = native
          ? {
              model: decodeURIComponent(native),
              prompt: GeminiImageRequest.parse(payload).contents[0].parts[0].text,
            }
          : z
              .object({
                model: z.string().min(1),
                size: z.literal("1536x1024"),
                n: z.literal(1),
                prompt: z.string().min(1),
              })
              .parse(payload);
        if (!native && input.model.startsWith("gemini-"))
          return new Response(null, { status: 400 });
        state.imageCount++;
        state.imageModels.push(input.model);
        state.imagePrompts.push(input.prompt);
        if (state.unknownImageModels.includes(input.model)) {
          return Response.json({ error: { code: "model_not_found" } }, { status: 400 });
        }
        if (state.imageTransientOnce && state.imageCount === 1) {
          return new Response("temporary outage", { status: 503 });
        }
        if (state.image === "rate" || state.imageCount > state.imagesBeforeFailure)
          return new Response("limited", { status: 429 });
        if (native) {
          const parts = state.geminiImageParts ?? [
            { thought: true, inlineData: { mimeType: "image/png", data: "aW52YWxpZA==" } },
            { text: "Generated illustration" },
            { inlineData: { mimeType: "image/png", data: state.imageBase64 } },
          ];
          return Response.json({ candidates: [{ content: { parts } }] });
        }
        return Response.json({ data: [{ b64_json: state.imageBase64 }] });
      }
      if (path === "/gateway/v1/models") {
        return Response.json({ data: state.servedModels.map((id) => ({ id })) });
      }
      if (path === "/gateway/v1/chat/completions" || path === "/chat/completions") {
        // A model call asks for JSON: strict structured output with the schema of its own reply,
        // or plain JSON mode when LLM_STRICT_JSON is off.
        const input = z
          .object({
            model: z.string(),
            messages: z.array(z.object({ content: z.string() })),
            response_format: z.discriminatedUnion("type", [
              z.object({
                type: z.literal("json_schema"),
                json_schema: z.object({
                  name: z.enum(["decisions", "article"]),
                  strict: z.literal(true),
                  schema: z.looseObject({ type: z.literal("object") }),
                }),
              }),
              z.object({ type: z.literal("json_object") }),
            ]),
          })
          .parse(await req.json());
        const content = input.messages[1]?.content;
        if (!content) return new Response(null, { status: 400 });
        const topics = TopicsSchema.safeParse(JSON.parse(content));
        state.responseFormats.push(input.response_format.type);
        state.models.push(input.model);
        if (state.unknownModels.includes(input.model)) {
          return Response.json({ error: { code: "model_not_found" } }, { status: 400 });
        }
        if (
          input.response_format.type === "json_schema" &&
          input.response_format.json_schema.name !== (topics.success ? "decisions" : "article")
        ) {
          return new Response("wrong schema", { status: 400 });
        }
        // Like Gemini: value constraints in a strict schema are "too many states for serving".
        if (
          input.response_format.type === "json_schema" &&
          /"(?:pattern|maxLength|maxItems)":/.test(
            JSON.stringify(input.response_format.json_schema.schema),
          )
        ) {
          return new Response("too many states", { status: 400 });
        }
        // Like OpenAI: strict mode needs every property of an object listed in `required`.
        if (
          input.response_format.type === "json_schema" &&
          !everyPropertyRequired(input.response_format.json_schema.schema)
        ) {
          return new Response("invalid_json_schema", { status: 400 });
        }
        if (topics.success) {
          state.classifyCount++;
          if (topics.data.topics.some(({ keyword }) => keyword === state.invalidClassificationFor))
            return completion({});
          const decisions = topics.data.topics.map(({ keyword }) => ({
            keyword,
            ...(state.decisionReplies
              ? {
                  decision: state.modelDeny.includes(keyword) ? "deny" : "allow",
                  reason: "Clear subject.",
                }
              : { allow: !state.modelDeny.includes(keyword) }),
            ...(state.modelCategories[keyword] ? { category: state.modelCategories[keyword] } : {}),
            lasting: state.modelLasting.includes(keyword),
          }));
          return completion({ decisions }, state.fencedReplies);
        }
        state.generationCount++;
        if (state.model === "rate") return new Response("limited", { status: 429 });
        if (state.model === "invalid") return Response.json({ choices: [] });
        if (state.model === "prose") {
          return Response.json({
            choices: [{ message: { content: "요청하신 글입니다." }, finish_reason: "stop" }],
          });
        }
        // timeout-once: only the first generation request stalls, like a web-app model that drops one.
        if (
          state.model === "timeout" ||
          (state.model === "timeout-once" && state.generationCount === 1) ||
          state.stalledModels.includes(input.model)
        ) {
          state.onStall?.();
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{"));
              },
            }),
          );
        }
        const request = z
          .object({
            template: ArticleSchema,
            today: z.string().optional(),
            existingTags: z.array(z.string()).default([]),
            researchBrief: z.string().optional(),
            trend: z.object({ keyword: z.string() }).optional(),
            requirements: z
              .object({ allowedCategories: z.array(z.string()).optional() })
              .optional(),
            expandFrom: z.string().optional(),
            broadenFrom: z.string().optional(),
            repairFrom: ArticleSchema.optional(),
          })
          .parse(JSON.parse(content));
        const template = request.template;
        state.templateCategory = template.category;
        state.allowedCategories = request.requirements?.allowedCategories;
        const status = state.generationStatus[request.trend?.keyword ?? ""];
        if (status) return new Response("model failure", { status });
        if (state.proseTrends.includes(request.trend?.keyword ?? "")) {
          return Response.json({
            choices: [{ message: { content: "요청하신 글입니다." }, finish_reason: "stop" }],
          });
        }
        if (state.truncatedTrends.includes(request.trend?.keyword ?? "")) {
          return Response.json({
            choices: [{ message: { content: null }, finish_reason: "length" }],
          });
        }
        state.today = request.today ?? "";
        state.existingTags = request.existingTags;
        state.researchBriefs.push(request.researchBrief);
        const expanding = request.expandFrom !== undefined;
        if (expanding) state.expansions++;
        const stayShort =
          state.shortTrends.includes(request.trend?.keyword ?? "") ||
          state.shortModels.includes(input.model);
        const repeats =
          expanding && !stayShort ? (state.expandedRepeats ?? state.repeats) : state.repeats;
        const broadening = request.broadenFrom !== undefined;
        if (broadening) state.broadenings++;
        if (broadening && state.broadened === "invalid") return completion({ outline: [] });
        const used = request.repairFrom
          ? request.repairFrom.sources
          : (broadening && state.broadened === "one") || (!broadening && state.citeOne)
            ? template.sources.slice(0, 1)
            : template.sources.slice(0, template.sources.length - state.dropSources);
        const links = used.map((s, i) => `[공식 문서 ${i + 1}](${s.url})`).join(" ");
        const { keyPoints: _placeholders, illustrations: _illPlaceholders, ...fields } = template;
        const article = {
          ...fields,
          ...(state.keyPoints ? { keyPoints: state.keyPoints } : {}),
          ...(state.illustrations ? { illustrations: state.illustrations } : {}),
          category: request.trend ? state.trendCategory : state.sourceCategory || template.category,
          slug: state.slug,
          title: `자동화 실행 ${state.revision}`,
          description: "실제 출처를 바탕으로 예약 작업을 설명합니다.",
          tags: ["kubernetes", "크론"],
          markdown:
            (state.missingSectionLinks &&
            (!request.repairFrom || state.unlinkedTrends.includes(request.trend?.keyword ?? ""))
              ? `예약 작업은 동시 실행을 제어해야 합니다.\n\n## 실행 정책\n${links}\n\n## 실행 배경\n예약 작업의 동시 실행을 제어해야 합니다.`
              : request.repairFrom
                ? request.repairFrom.markdown
                    .replace(
                      "예약 작업은 동시 실행을 제어해야 합니다.",
                      `예약 작업은 동시 실행을 제어해야 합니다. ${links}`,
                    )
                    .replace(
                      "예약 작업의 동시 실행을 제어해야 합니다.",
                      `예약 작업의 동시 실행을 제어해야 합니다. ${links}`,
                    )
                : state.markdown) ||
            `## 실행 정책\n${state.revision} 예약 작업은 동시 실행을 제어해야 합니다. ${FILLER.repeat(repeats - 1)}${links}`,
          sources:
            state.model === "linkified"
              ? used.map((s) => ({ ...s, url: `[${s.url}](${s.url})` }))
              : used,
          evidence:
            state.model === "linkified"
              ? template.evidence.map((e) => ({ ...e, quote: `“${e.quote}”` }))
              : state.model === "pasted"
                ? template.evidence.map((e) => ({ ...e, quote: "본문 전체 붙여넣기 ".repeat(250) }))
                : template.evidence,
        };
        return completion({ outline: ["실행 정책"], article }, state.fencedReplies);
      }
      return new Response("private endpoint", { status: 404 });
    },
  });
  const config = join(root, "sources.json");
  await Bun.write(
    config,
    JSON.stringify({
      sources: [{ url: `${server.url}source`, title: "Fixture official source", format: "text" }],
    }),
  );
  const env = settings({
    ...REQUIRED_ENV,
    BLOG_DATA_DIR: join(root, "data"),
    SLACK_DIR: join(root, "no-slack"),
    SLACK_API_URL: server.url.toString(),
    SOURCE_CONFIG_PATH: config,
    LLM_BASE_URL: `${server.url}gateway/v1`,
    LLM_API_KEY: "fixture-only-key",
    WP_BASE_URL: server.url.toString(),
    WP_USER: "fixture-writer",
    WP_APP_PASSWORD: "fixture-app-password",
    TOPIC_MODE: "sources",
    TRENDS_RSS_URL: `${server.url}trends.xml`,
    GOOGLE_NEWS_BASE_URL: server.url.toString(),
    DATA_GO_KR_SERVICE_KEY: SERVICE_KEY,
    DATA_GO_KR_BASE_URL: server.url.toString(),
    ODCLOUD_BASE_URL: `${server.url}api`,
  });
  onTestFinished(async () => {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    env,
    state,
    server,
    wp: wordpress.state,
    writerId: wordpress.writerId,
    google: googleNews.state,
    opendata: openData.state,
  };
}

const GeminiImageRequest = z.object({
  contents: z.tuple([z.object({ parts: z.tuple([z.object({ text: z.string().min(1) })]) })]),
  generationConfig: z.object({
    responseModalities: z.tuple([z.literal("TEXT"), z.literal("IMAGE")]),
    imageConfig: z.object({ aspectRatio: z.literal("3:2") }),
  }),
});

/**
 * A value for every setting EnvSchema requires, chosen here and never read from
 * deploy/k3s/worker.env: unroutable paths, loopback endpoints and fixture-only model ids, so no test
 * depends on a deployed value. fixture() points the endpoints and paths at its own server and root.
 */
export const REQUIRED_ENV = {
  BLOG_DATA_DIR: "/nonexistent/blog-fixture-data",
  LLM_BASE_URL: "http://127.0.0.1:9/v1",
  WP_BASE_URL: "http://127.0.0.1:9",
  LLM_MODEL: "fixture-model",
  LLM_FALLBACK_MODEL: "",
  DEEP_RESEARCH_MODELS: "",
  // gemini-<name>-image takes the native Gemini route (image-provider.ts), the deployed one.
  IMAGE_MODEL: "gemini-fixture-image",
  LLM_TIMEOUT_MS: "120000",
  LLM_STRICT_JSON: "true",
  PUBLISH_PERIOD: "day",
  MAX_NEW_ARTICLES: "1",
  MIN_ARTICLE_CHARS: "1",
  TOPIC_PRIORITY: "economy",
  TOPIC_EXCLUDE: "entertainment,sports",
  TOPIC_REQUIRE_LASTING: "false",
  GOOGLE_NEWS_FALLBACK: "false",
  FEED_TOPICS: "true",
} as const;
const FILLER = "예약 작업은 동시 실행을 제어해야 합니다. ";
const SERVICE_KEY = "fixture-service-key";
const XML = { "content-type": "text/xml; charset=utf-8" };
const TopicsSchema = z.strictObject({ topics: z.array(z.object({ keyword: z.string() })) });
const everyPropertyRequired = (node: unknown): boolean => {
  if (Array.isArray(node)) return node.every(everyPropertyRequired);
  if (typeof node !== "object" || node === null) return true;
  const { properties, required } = node as { properties?: unknown; required?: unknown };
  const listed =
    typeof properties !== "object" ||
    properties === null ||
    Object.keys(properties).every((key) => Array.isArray(required) && required.includes(key));
  return (
    listed &&
    Object.entries(node).every(([key, value]) =>
      key === "properties" && typeof value === "object" && value !== null
        ? Object.values(value).every(everyPropertyRequired)
        : everyPropertyRequired(value),
    )
  );
};
const completion = (output: unknown, fenced = false) =>
  Response.json({
    choices: [
      {
        message: {
          content: fenced
            ? `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``
            : JSON.stringify(output),
        },
        finish_reason: "stop",
      },
    ],
  });

/** Reads the sole scheduled daily job recorded in state.sqlite, or null before one is claimed. */
export function dailyJob(dir: string) {
  const path = join(dir, "state.sqlite");
  if (!existsSync(path)) return null;
  let key: string;
  {
    using db = new Database(path, { readonly: true });
    const rows = db.query("SELECT key FROM jobs WHERE kind = 'daily'").all();
    if (rows.length === 0) return null;
    if (rows.length > 1) {
      throw new Error(`expected at most one daily job in ${dir}, found ${rows.length}`);
    }
    key = z.object({ key: z.string() }).parse(rows[0]).key;
  }
  using store = new BlogStore({ root: dir });
  return store.jobs.get(key);
}

/** Reads the sole approved article id written in state.sqlite. */
export function dailyArticleId(dir: string) {
  using store = new BlogStore({ root: dir });
  const approved = store.content.listApproved();
  if (approved.length !== 1 || !approved[0]) {
    throw new Error(`expected one approved article in ${dir}, found ${approved.length}`);
  }
  return approved[0].id;
}

export const swallow = (error: unknown) => {
  if (!(error instanceof Error)) throw error;
};
