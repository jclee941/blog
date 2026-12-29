import { z } from "zod";
import type { WorkerSettings } from "./env";
import { request, timed, WorkerError, workerFailure } from "./http";
import { readPrompt } from "./prompts";
import { record } from "./runlog";
import {
  ArticleSchema,
  bodyLength,
  IllustrationBriefSchema,
  KeyPointSchema,
  MAX_EVIDENCE_QUOTE_CHARS,
  TopicCategorySchema,
} from "./schema";
import type { Article, IllustrationBrief, Source } from "./schema";
import { checkPublicContent, citationLinks, unlinkedSections } from "./validate";

const MIN_SOURCES_TO_BROADEN = 3;
const MAX_KEY_POINTS = 3;
const MIN_KEY_POINTS = 2;
const MAX_ILLUSTRATIONS = 3;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const MODEL_ATTEMPTS = 3;
const TIMEOUT_ATTEMPTS = 2;

const NonStreamingCompletionSchema = z.object({
  choices: z
    .array(
      z.discriminatedUnion("finish_reason", [
        z.object({
          message: z.object({ content: z.string() }),
          finish_reason: z.literal("stop"),
        }),
        z.object({ finish_reason: z.literal("length") }),
      ]),
    )
    .length(1),
});

const StreamChunkSchema = z.looseObject({
  error: z.unknown().optional(),
  choices: z
    .array(
      z.looseObject({
        delta: z
          .looseObject({
            content: z.string().nullish(),
          })
          .optional(),
        message: z
          .looseObject({
            content: z.string().nullish(),
          })
          .optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
});

const OutputSchema = z.strictObject({
  outline: z.array(z.string().min(1)).min(1).max(12),
  article: ArticleSchema,
});

const DecisionsSchema = z.strictObject({
  decisions: z
    .array(
      z.strictObject({
        keyword: z.string(),
        allow: z.boolean(),
        category: TopicCategorySchema.optional().catch(undefined),
        lasting: z.boolean().optional().catch(undefined),
      }),
    )
    .max(50)
    .readonly(),
});

const DecisionRepliesSchema = z.strictObject({
  decisions: z
    .array(
      z.union([
        DecisionsSchema.shape.decisions.unwrap().element,
        z
          .strictObject({
            keyword: z.string(),
            decision: z.enum(["allow", "deny"]),
            reason: z.string().optional(),
            category: TopicCategorySchema.optional().catch(undefined),
            lasting: z.boolean().optional().catch(undefined),
          })
          .transform(({ decision, reason: _reason, ...rest }) => ({
            ...rest,
            allow: decision === "allow",
          })),
      ]),
    )
    .max(50)
    .readonly(),
});

export type TrendTopic = {
  readonly keyword: string;
  readonly traffic: number | null;
};

export type TopicSummary = {
  readonly keyword: string;
  readonly headlines: readonly string[];
};

export type GenerationInput = {
  readonly id: string;
  readonly sources: readonly Source[];
  readonly previous: Article | null;
  readonly trend: TrendTopic | null;
  readonly existingTags: readonly string[];
  readonly researchBrief?: string | null;
  readonly expand?: string;
  readonly broaden?: string;
  readonly repair?: Article;
};

type ChatInput = {
  readonly prompt: "article.md" | "trend-article.md" | "trend-safety.md";
  readonly pass?: "draft" | "expand" | "broaden" | "repair";
  readonly user: unknown;
  readonly maxTokens: number;
  readonly schema: Readonly<{ name: string; type: z.ZodType }>;
};

const SLUG_PLACEHOLDER = "short-english-topic-slug";
const KEY_POINT_PLACEHOLDERS = [
  "출처가 전하는 가장 중요한 사실 한 줄",
  "독자가 알아 둘 다음 사실 한 줄",
];
const ILLUSTRATION_PLACEHOLDERS: readonly IllustrationBrief[] = [
  {
    scene: "Sunlit Korean city street and architecture matching the story subject in morning light",
    alt: "주제를 대표하는 현장 풍경 이미지",
    caption: "주제 대표 이미지",
  },
  {
    scene:
      "Close-up of tangible tools or materials of the subject on a clean natural surface in daylight",
    alt: "본문 핵심 배경을 설명하는 이미지",
    caption: "핵심 배경 이미지",
  },
];

const stalledModels = new WeakMap<AbortSignal, Set<string>>();
const AUTH_FAILURE_CODES: ReadonlySet<string> = new Set(["http-401", "http-403"]);

type Reply = { readonly content: string; readonly model: string };

/**
 * Parse an OpenAI-compatible SSE stream (`stream: true`) from `/v1/chat/completions`.
 * Prevents Cloudflare Free zone 125s HTTP 524 timeouts on long drafts (68-215s).
 */
export async function consumeChatCompletionSse(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const parts: string[] = [];
  const eventLines: string[] = [];
  let finishReason: string | null = null;
  let doneSeen = false;
  let totalBytes = 0;
  let pending = "";
  let skipLeadingLf = false;

  const consumePayload = (rawPayload: string) => {
    const trimmed = rawPayload.trim();
    if (!trimmed) return;
    if (trimmed === "[DONE]") {
      doneSeen = true;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (error) {
      throw new WorkerError(
        "invalid-model-output",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
    const parsed = StreamChunkSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new WorkerError("invalid-model-output", false, parsed.error.message);
    }
    const chunk = parsed.data;
    if (chunk.error !== undefined && chunk.error !== null) {
      const errObj = z
        .looseObject({
          code: z.union([z.number(), z.string()]).optional(),
          status: z.number().optional(),
        })
        .safeParse(chunk.error);
      const rawCode = errObj.success ? (errObj.data.status ?? errObj.data.code) : undefined;
      const numeric =
        typeof rawCode === "number"
          ? rawCode
          : typeof rawCode === "string" && /^\d+$/.test(rawCode)
            ? Number(rawCode)
            : 502;
      const httpCode = numeric >= 400 && numeric <= 599 ? numeric : 502;
      throw new WorkerError(`http-${httpCode}`, httpCode === 429 || httpCode >= 500);
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const text = choice.delta?.content ?? choice.message?.content;
    if (typeof text === "string" && text.length > 0) {
      parts.push(text);
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      if (eventLines.length > 0) {
        consumePayload(eventLines.join("\n"));
        eventLines.length = 0;
      }
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      const val = line.slice(5);
      eventLines.push(val.startsWith(" ") ? val.slice(1) : val);
    }
  };

  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      totalBytes += part.value.byteLength;
      if (totalBytes > MAX_STREAM_BYTES) {
        throw new WorkerError("http-body-too-large");
      }
      let text = decoder.decode(part.value, { stream: true });
      if (!text) continue;
      if (skipLeadingLf) {
        skipLeadingLf = false;
        if (text.startsWith("\n")) {
          text = text.slice(1);
          if (!text) continue;
        }
      }
      if (text.endsWith("\r")) skipLeadingLf = true;
      pending += text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      while (pending.includes("\n")) {
        const idx = pending.indexOf("\n");
        const rawLine = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        processLine(rawLine);
        if (doneSeen) break;
      }
      if (doneSeen) break;
    }
    if (!doneSeen) {
      let tail = decoder.decode();
      if (skipLeadingLf && tail.startsWith("\n")) tail = tail.slice(1);
      if (tail) pending += tail.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      while (pending.includes("\n")) {
        const idx = pending.indexOf("\n");
        const rawLine = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        processLine(rawLine);
        if (doneSeen) break;
      }
      if (!doneSeen && pending) processLine(pending);
      if (!doneSeen && eventLines.length > 0) consumePayload(eventLines.join("\n"));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (finishReason === "length") {
    throw new WorkerError("model-output-truncated");
  }
  if (finishReason !== null && finishReason !== "stop") {
    throw new WorkerError("model-output-truncated", false, finishReason);
  }
  if (finishReason === null && !doneSeen) {
    throw new WorkerError("http-network-or-redirect", true, "incomplete-sse-stream");
  }
  const content = parts.join("");
  if (!content.trim()) {
    throw new WorkerError("model-empty-response");
  }
  return content;
}

function normalizeJsonReply(rawContent: string): string {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(rawContent.trim());
  const content = fenced?.[1] ?? rawContent;
  try {
    return JSON.stringify(withoutNulls(JSON.parse(content)));
  } catch (error) {
    if (error instanceof SyntaxError) return content;
    throw error;
  }
}

async function chat(
  input: ChatInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<Reply> {
  const stalled = stalledModels.get(signal) ?? new Set<string>();
  stalledModels.set(signal, stalled);
  const chain = [settings.LLM_MODEL, ...settings.LLM_FALLBACK_MODEL];
  const last = chain.at(-1) ?? settings.LLM_MODEL;
  for (const model of chain.slice(0, -1)) {
    if (stalled.has(model)) continue;
    try {
      return await chatWith(model, input, settings, bucket, signal);
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : "";
      if (!code.startsWith("http-") || AUTH_FAILURE_CODES.has(code) || signal.aborted) throw error;
      if (code === "http-timeout-or-cancelled") stalled.add(model);
    }
  }
  return chatWith(last, input, settings, bucket, signal);
}

async function chatWith(
  model: string,
  input: ChatInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<Reply> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { content: await chatOnce(model, input, settings, bucket, signal), model };
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : null;
      const attempts =
        code === "http-timeout-or-cancelled"
          ? TIMEOUT_ATTEMPTS
          : code === "http-network-or-redirect"
            ? MODEL_ATTEMPTS
            : 1;
      if (signal.aborted || attempt >= attempts) throw error;
      if (code === "http-network-or-redirect") {
        const resumed = await pause(settings.LLM_NETWORK_RETRY_MS, signal);
        if (!resumed) throw error;
      }
    }
  }
}

const ServedModelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

export async function servedModels(
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (!settings.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const body = await request(
    `${settings.LLM_BASE_URL.replace(/\/$/, "")}/models`,
    { timeout: settings.HTTP_TIMEOUT_MS, maxBytes: 500_000, signal },
    { headers: { Authorization: `Bearer ${settings.LLM_API_KEY}` } },
  );
  return modelOutput(() => ServedModelsSchema.parse(JSON.parse(body))).data.map((m) => m.id);
}

const VALUE_CONSTRAINTS = new Set([
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

export function shapeOnly(node: unknown, names = false): unknown {
  if (Array.isArray(node)) return node.map((item) => shapeOnly(item));
  if (typeof node !== "object" || node === null) return node;
  const shaped: Record<string, unknown> = Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => names || !VALUE_CONSTRAINTS.has(key))
      .map(([key, value]) => [key, shapeOnly(value, !names && key === "properties")]),
  );
  const properties = shaped["properties"];
  if (names || typeof properties !== "object" || properties === null) return shaped;
  const required = new Set(Array.isArray(shaped["required"]) ? shaped["required"] : []);
  return {
    ...shaped,
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [
        key,
        required.has(key) ? value : { anyOf: [value, { type: "null" }] },
      ]),
    ),
    required: Object.keys(properties),
  };
}

export function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([key, item]) => [key, withoutNulls(item)]),
  );
}

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function chatOnce(
  model: string,
  input: ChatInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<string> {
  if (!settings.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const { text: system } = await readPrompt(input.prompt, bucket);
  const call = input.pass ? `${input.prompt}:${input.pass}` : input.prompt;
  const endpoint = `${settings.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`;
  const payload = {
    model,
    stream: true,
    max_tokens: input.maxTokens,
    temperature: 0.2,
    response_format: settings.LLM_STRICT_JSON
      ? {
          type: "json_schema",
          json_schema: {
            name: input.schema.name,
            strict: true,
            schema: shapeOnly(
              z.toJSONSchema(input.schema.type, { io: "input", unrepresentable: "any" }),
            ),
          },
        }
      : { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify(input.user) },
    ],
  };

  const rawContent = await timed(
    model === settings.LLM_MODEL ? call : `${call}@${model}`,
    async () => {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(settings.LLM_TIMEOUT_MS)]);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${settings.LLM_API_KEY}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json",
          },
          body: JSON.stringify(payload),
          signal: requestSignal,
          redirect: "manual",
        });
      } catch (error) {
        if (
          error instanceof DOMException &&
          (error.name === "TimeoutError" || error.name === "AbortError")
        ) {
          throw new WorkerError("http-timeout-or-cancelled", true);
        }
        if (error instanceof TypeError) {
          throw new WorkerError("http-network-or-redirect", true, error.message);
        }
        throw error;
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new WorkerError(
          `http-${response.status}`,
          response.status === 429 || response.status >= 500,
        );
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/event-stream")) {
        if (!response.body) throw new WorkerError("empty-http-body");
        try {
          return await consumeChatCompletionSse(response.body);
        } catch (error) {
          if (
            error instanceof DOMException &&
            (error.name === "TimeoutError" || error.name === "AbortError")
          ) {
            throw new WorkerError("http-timeout-or-cancelled", true);
          }
          if (error instanceof TypeError) {
            throw new WorkerError("http-network-or-redirect", true, error.message);
          }
          throw error;
        }
      }

      // Fallback for gateways that return a non-streamed JSON completion despite stream: true
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        if (
          error instanceof DOMException &&
          (error.name === "TimeoutError" || error.name === "AbortError")
        ) {
          throw new WorkerError("http-timeout-or-cancelled", true);
        }
        if (error instanceof TypeError) {
          throw new WorkerError("http-network-or-redirect", true, error.message);
        }
        throw error;
      }
      if (text.length > MAX_STREAM_BYTES) {
        throw new WorkerError("http-body-too-large");
      }
      const completion = modelOutput(() => NonStreamingCompletionSchema.parse(JSON.parse(text)))
        .choices[0];
      if (!completion) throw new WorkerError("model-empty-response");
      if (completion.finish_reason === "length") throw new WorkerError("model-output-truncated");
      return completion.message.content;
    },
    signal,
  );

  return normalizeJsonReply(rawContent);
}

function modelOutput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw workerFailure(error, "invalid-model-output") ?? error;
  }
}

export type TopicDecision = { readonly category: string | null; readonly lasting: boolean };

export async function classify(
  topics: readonly TopicSummary[],
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, TopicDecision>> {
  const { content } = await chat(
    {
      prompt: "trend-safety.md",
      user: { topics },
      maxTokens: 8000,
      schema: { name: "decisions", type: DecisionsSchema },
    },
    settings,
    bucket,
    signal,
  );
  const { decisions } = modelOutput(() => DecisionRepliesSchema.parse(JSON.parse(content)));
  const denied = new Set(decisions.filter((d) => !d.allow).map((d) => d.keyword));
  const allowed = new Map<string, TopicDecision>();
  for (const { keyword } of topics) {
    const decision = decisions.find((d) => d.allow && d.keyword === keyword);
    if (decision && !denied.has(keyword)) {
      allowed.set(keyword, {
        category: decision.category ?? null,
        lasting: decision.lasting === true,
      });
    }
  }
  return allowed;
}

export async function generateLongEnough(
  input: GenerationInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<Article> {
  let article = await generate(input, settings, bucket, signal);
  const [next, ...rest] = settings.LLM_FALLBACK_MODEL;
  const expanders = next
    ? [settings, { ...settings, LLM_MODEL: next, LLM_FALLBACK_MODEL: rest }]
    : [settings];
  for (const expander of expanders) {
    if (bodyLength(article.markdown) >= settings.MIN_ARTICLE_CHARS) break;
    const longer = await generate({ ...input, expand: article.markdown }, expander, bucket, signal);
    if (bodyLength(longer.markdown) > bodyLength(article.markdown)) article = longer;
  }
  if (bodyLength(article.markdown) < settings.MIN_ARTICLE_CHARS) {
    throw new WorkerError("article-too-short");
  }
  checkPublicContent(article, settings);
  const sourced = await broadenSources(article, input, settings, bucket, signal);
  if (!unlinkedSections(sourced).length) return sourced;
  const repaired = await generate(
    {
      ...input,
      sources: input.sources.filter((s) => sourced.sources.some((kept) => kept.sourceId === s.id)),
      repair: sourced,
    },
    settings,
    bucket,
    signal,
  );
  if (unlinkedSections(repaired).length) {
    checkPublicContent(repaired, settings);
    citationLinks(repaired);
    throw new WorkerError("section-without-evidence-link");
  }
  if (bodyLength(repaired.markdown) < settings.MIN_ARTICLE_CHARS) {
    throw new WorkerError("article-too-short");
  }
  return repaired;
}

async function broadenSources(
  article: Article,
  input: GenerationInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<Article> {
  if (input.sources.length < MIN_SOURCES_TO_BROADEN || article.sources.length > 1) return article;
  let cause: string;
  try {
    const broader = await generate(
      { ...input, broaden: article.markdown },
      settings,
      bucket,
      signal,
    );
    checkPublicContent(broader, settings);
    citationLinks(broader);
    if (broader.sources.length <= article.sources.length) cause = "no-additional-source";
    else if (bodyLength(broader.markdown) < settings.MIN_ARTICLE_CHARS) cause = "article-too-short";
    else if (unlinkedSections(broader).length) cause = "section-without-evidence-link";
    else return broader;
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof WorkerError) cause = error.code;
    else throw error;
  }
  record(
    {
      status: "warning",
      code: "source-broadening-kept-draft",
      articleId: article.id,
      cause,
    },
    signal,
  );
  return article;
}

export function filterKeyPoints(value: unknown): readonly string[] {
  const points = new Set<string>();
  for (const item of Array.isArray(value) ? value : []) {
    const point = KeyPointSchema.safeParse(item);
    if (point.success && !KEY_POINT_PLACEHOLDERS.includes(point.data)) points.add(point.data);
  }
  return points.size >= MIN_KEY_POINTS ? [...points].slice(0, MAX_KEY_POINTS) : [];
}

export function filterIllustrations(value: unknown): readonly IllustrationBrief[] {
  const briefs: IllustrationBrief[] = [];
  const seenScenes = new Set<string>();
  for (const item of Array.isArray(value) ? value : []) {
    const parsed = IllustrationBriefSchema.safeParse(item);
    if (!parsed.success) continue;
    const isPlaceholder = ILLUSTRATION_PLACEHOLDERS.some(
      (p) =>
        p.scene === parsed.data.scene ||
        p.alt === parsed.data.alt ||
        p.caption === parsed.data.caption,
    );
    if (isPlaceholder || seenScenes.has(parsed.data.scene)) continue;
    seenScenes.add(parsed.data.scene);
    briefs.push(parsed.data);
    if (briefs.length >= MAX_ILLUSTRATIONS) break;
  }
  return briefs;
}

const EXISTING_TAGS_MAX = 40;
const EXISTING_TAGS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function recentTags(
  approved: readonly Pick<Article, "publishedAt" | "tags">[],
  now: number,
): readonly string[] {
  const used = new Map<string, { count: number; latest: number }>();
  for (const article of approved) {
    const published = Date.parse(article.publishedAt);
    if (now - published > EXISTING_TAGS_WINDOW_MS) continue;
    for (const tag of new Set(article.tags)) {
      const seen = used.get(tag);
      used.set(tag, {
        count: (seen?.count ?? 0) + 1,
        latest: Math.max(seen?.latest ?? published, published),
      });
    }
  }
  return [...used]
    .sort(([, a], [, b]) => b.count - a.count || b.latest - a.latest)
    .slice(0, EXISTING_TAGS_MAX)
    .map(([tag]) => tag);
}

/**
 * Restore machine-verified source metadata from template and filter evidence quotes against
 * stored source snapshots (exportable for direct unit testing).
 */
export function repairModelArticleOutput(
  rawJson: string,
  params: {
    readonly inputSources: readonly Source[];
    readonly templateSources: readonly Article["sources"][number][];
    readonly templateEvidence: readonly Article["evidence"][number][];
  },
): z.infer<typeof OutputSchema> {
  const echoed = modelOutput(() =>
    z
      .looseObject({
        article: z.looseObject({
          sources: z.array(z.looseObject({ sourceId: z.string() })).optional(),
          evidence: z.array(z.looseObject({ sourceId: z.string(), quote: z.string() })).optional(),
          keyPoints: z.unknown().optional(),
          illustrations: z.unknown().optional(),
        }),
      })
      .parse(JSON.parse(rawJson)),
  );
  const {
    keyPoints: echoedPoints,
    illustrations: echoedIllustrations,
    ...echoedArticle
  } = echoed.article;
  const points = filterKeyPoints(echoedPoints);
  const parsedIllustrations = filterIllustrations(echoedIllustrations);
  const used = new Set(echoed.article.sources?.map((s) => s.sourceId));
  const kept = params.templateSources.filter((s) => used.has(s.sourceId));
  const sources = kept.length > 0 ? kept : params.templateSources;
  const cited = new Set<string>(sources.map((s) => s.sourceId));
  const contents = new Map<string, string>(params.inputSources.map((s) => [s.id, s.content]));
  const evidence = (echoed.article.evidence ?? [])
    .map((e) => ({ sourceId: e.sourceId, quote: e.quote.replace(/\[([^\]]+)\]\(\1\)/g, "$1") }))
    .filter(
      (e) =>
        cited.has(e.sourceId) &&
        e.quote.trim().length > 0 &&
        e.quote.length <= MAX_EVIDENCE_QUOTE_CHARS &&
        Boolean(contents.get(e.sourceId)?.includes(e.quote)),
    );
  for (const fallback of params.templateEvidence.filter((e) => cited.has(e.sourceId))) {
    if (!evidence.some((e) => e.sourceId === fallback.sourceId)) evidence.push(fallback);
  }
  return modelOutput(() =>
    OutputSchema.parse({
      ...echoed,
      article: {
        ...echoedArticle,
        sources,
        evidence,
        ...(points.length ? { keyPoints: points } : {}),
        ...(parsedIllustrations.length ? { illustrations: parsedIllustrations } : {}),
      },
    }),
  );
}

async function generate(
  input: GenerationInput,
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<Article> {
  const timestamp = new Date().toISOString();
  const prompt = input.trend ? "trend-article.md" : "article.md";
  const allowedCategories = TopicCategorySchema.options.filter(
    (category) => !settings.TOPIC_EXCLUDE.includes(category),
  );
  const preserveExcludedCategory =
    input.previous !== null &&
    settings.TOPIC_EXCLUDE.some((excluded) => excluded === input.previous?.category);
  const previousTopicCategory = TopicCategorySchema.options.find(
    (category) => category === input.previous?.category,
  );
  const templateCategory = input.trend
    ? preserveExcludedCategory && previousTopicCategory !== undefined
      ? previousTopicCategory
      : previousTopicCategory !== undefined && allowedCategories.includes(previousTopicCategory)
        ? previousTopicCategory
        : (allowedCategories[0] ?? "economy")
    : "automation";

  const templateSources = input.sources.map(({ id, url, title, fetchedAt, contentHash }) => ({
    sourceId: id,
    url,
    title,
    fetchedAt,
    contentHash,
  }));
  const templateEvidence = input.sources.map((s) => ({
    sourceId: s.id,
    quote: s.content.slice(0, 100),
  }));
  const loadedPrompt = await readPrompt(prompt, bucket);

  const template = {
    id: input.id,
    slug: input.previous?.slug ?? SLUG_PLACEHOLDER,
    title: "한국어 제목",
    description: "한국어 설명",
    category: templateCategory,
    tags: [input.trend ? "트렌드" : "자동화"],
    language: "ko",
    publishedAt: input.previous?.publishedAt ?? timestamp,
    updatedAt: timestamp,
    keyPoints: KEY_POINT_PLACEHOLDERS,
    illustrations: ILLUSTRATION_PLACEHOLDERS,
    markdown:
      "도입 문단과 출처 링크\n\n## 섹션 제목\n본문, 예시와 출처 링크\n\n## 마무리\n정리와 출처 링크",
    sources: templateSources,
    evidence: templateEvidence,
    generation: {
      model: settings.LLM_MODEL,
      promptVersion: loadedPrompt.version,
      generatedAt: timestamp,
    },
  };

  const user = {
    template,
    today: `${new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Seoul",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(timestamp))} KST`,
    ...(input.trend && {
      trend: { keyword: input.trend.keyword, approxSearches: input.trend.traffic },
    }),
    existingTags: input.existingTags,
    ...(input.researchBrief ? { researchBrief: input.researchBrief } : {}),
    sourceData: input.sources,
    requirements: {
      minBodyChars: settings.MIN_ARTICLE_CHARS,
      counted: "visible Korean prose; whitespace, code blocks, URLs and heading markers excluded",
      ...(input.trend &&
        !preserveExcludedCategory && {
          allowedCategories,
        }),
    },
    ...(input.expand !== undefined && {
      expandFrom: input.expand,
      instruction:
        "expandFrom is too short. Write a fuller article that meets minBodyChars using only the same sources. Add depth the sources support; never pad or invent facts.",
    }),
    ...(input.broaden !== undefined && {
      broadenFrom: input.broaden,
      instruction:
        "broadenFrom uses only one of the sources in sourceData. Rewrite it so that every source reporting the same event is used and linked, and say where they differ in facts or figures. Leave out sources about other stories. Keep at least the same length, use only the sources and invent nothing. Return the same outline/article JSON format.",
    }),
    ...(input.repair && {
      repairFrom: input.repair,
      unlinkedSections: unlinkedSections(input.repair),
      instruction:
        "Add exactly one inline Markdown link from repairFrom.sources to each listed unlinked section, attached to a claim that source supports. Change nothing else. Use only supported text, invent nothing, and add no new URLs. Return the same outline/article JSON format.",
    }),
  };

  const { content, model } = await chat(
    {
      prompt,
      pass:
        input.expand !== undefined
          ? "expand"
          : input.broaden !== undefined
            ? "broaden"
            : input.repair
              ? "repair"
              : "draft",
      user,
      maxTokens: 32_000,
      schema: { name: "article", type: OutputSchema },
    },
    settings,
    bucket,
    signal,
  );

  const output = repairModelArticleOutput(content, {
    inputSources: input.sources,
    templateSources,
    templateEvidence,
  });

  const category =
    preserveExcludedCategory && input.previous !== null
      ? input.previous.category
      : output.article.category;
  if (input.trend) {
    const topicCategory = modelOutput(() => TopicCategorySchema.parse(category));
    if (!preserveExcludedCategory && settings.TOPIC_EXCLUDE.includes(topicCategory)) {
      throw new WorkerError("excluded-category");
    }
  }
  if (
    output.article.id !== template.id ||
    output.article.publishedAt !== template.publishedAt ||
    (input.previous && output.article.slug !== input.previous.slug)
  ) {
    throw new WorkerError("model-changed-identity");
  }
  const slug = output.article.slug;
  if (
    !input.previous &&
    (slug === SLUG_PLACEHOLDER || slug.length > 60 || /^daily-|\d{4}-\d{2}-\d{2}/.test(slug))
  ) {
    throw new WorkerError("model-invalid-slug");
  }
  return modelOutput(() =>
    ArticleSchema.parse({
      ...output.article,
      category,
      updatedAt: timestamp,
      generation: { ...template.generation, model },
    }),
  );
}
