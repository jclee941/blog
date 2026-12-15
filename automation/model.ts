import { z } from "zod";
import {
  ArticleSchema,
  digest,
  IllustrationBriefSchema,
  KeyPointSchema,
  MAX_EVIDENCE_QUOTE_CHARS,
  TopicCategorySchema,
} from "../src/core";
import type { Article, IllustrationBrief, Source } from "../src/core";
import { workerFailure } from "./boundary";
import type { Settings } from "./config";
import { request, timed, WorkerError } from "./http";
import { bodyLength } from "./length";
import { checkPublicContent, citationLinks, unlinkedSections } from "./validate";
import { record } from "./runlog";

// Several outlets reporting one event make a fuller, cross-checked post than one of them alone.
const MIN_SOURCES_TO_BROADEN = 3;
const MAX_KEY_POINTS = 3;
const MIN_KEY_POINTS = 2;
const MAX_ILLUSTRATIONS = 3;

const CompletionSchema = z.object({
  choices: z
    .array(
      z.discriminatedUnion("finish_reason", [
        z.object({
          message: z.object({ content: z.string() }),
          finish_reason: z.literal("stop"),
        }),
        // A thinking model (gemini-neon) counts its reasoning against max_tokens; a budget spent
        // there ends the reply with no content at all.
        z.object({ finish_reason: z.literal("length") }),
      ]),
    )
    .length(1),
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
        // Only orders candidates; an unknown or missing category never denies a topic.
        category: TopicCategorySchema.optional().catch(undefined),
        // Also only ordering: whether readers will still search for the subject weeks from now.
        lasting: z.boolean().optional().catch(undefined),
      }),
    )
    .max(50)
    .readonly(),
});
// gemini-4-neon ignores the strict schema in about half its replies (2026-11-27): each decision
// says `"decision": "allow" | "deny"` with a free-text `reason` instead of `allow`. The request
// still advertises DecisionsSchema; only parsing accepts this shape too.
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
/** The search trend a post explains; absent for posts written from the official source list. */
type TrendTopic = {
  readonly keyword: string;
  readonly traffic: number | null;
};
type TopicSummary = {
  readonly keyword: string;
  readonly headlines: readonly string[];
};
type Generation = {
  readonly id: string;
  readonly sources: readonly Source[];
  readonly previous: Article | null;
  readonly trend: TrendTopic | null;
  /** Tag spellings already in use, most used first: the model reuses them for the same subject. */
  readonly existingTags: readonly string[];
  /** Optional Deep Research notes (untrusted context; all claims and links still come from sources). */
  readonly researchBrief?: string | null;
  /** A draft body that was too short: ask for a fuller version from the same sources. */
  readonly expand?: string;
  /** A draft that cites one of several supplied sources: ask to use the others too. */
  readonly broaden?: string;
  readonly repair?: Article;
};
type Chat = {
  readonly prompt: "article.md" | "trend-article.md" | "trend-safety.md";
  /** Which article pass this is, so the timing line tells a draft from its follow-ups. */
  readonly pass?: "draft" | "expand" | "broaden" | "repair";
  readonly user: unknown;
  readonly maxTokens: number;
  /** Sent as a strict JSON schema; the reply is still parsed and repaired as untrusted data. */
  readonly schema: Readonly<{ name: string; type: z.ZodType }>;
};
// Shown to the model for new articles; returning it unchanged is an invalid slug.
const SLUG_PLACEHOLDER = "short-english-topic-slug";
// Shown to the model as the shape of key points; an echoed placeholder is dropped.
const KEY_POINT_PLACEHOLDERS = [
  "출처가 전하는 가장 중요한 사실 한 줄",
  "독자가 알아 둘 다음 사실 한 줄",
];
// Shown to the model as the shape of illustration briefs; echoed placeholders are dropped.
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
// Every file in prompts/. A version is derived from the prompt's bytes, never written by hand, so an
// edited prompt cannot keep recording the version of the text it replaced.
export const PROMPTS = [
  "article.md",
  "trend-article.md",
  "trend-safety.md",
  "article-image.md",
  "deep-research.md",
] as const;
export type PromptName = (typeof PROMPTS)[number];

/** `<name without .md>-<first 12 hex of sha256(bytes)>`: what `sha256sum prompts/<name>` shows. */
export function promptVersion(name: PromptName, bytes: Uint8Array): string {
  return `${name.slice(0, -".md".length)}-${digest(bytes).slice(0, 12)}`;
}

/** A prompt's text and the version of exactly that text. */
export async function readPrompt(
  name: PromptName,
): Promise<{ readonly text: string; readonly version: string }> {
  const bytes = await Bun.file(new URL(`../prompts/${name}`, import.meta.url)).bytes();
  return { text: new TextDecoder().decode(bytes), version: promptVersion(name, bytes) };
}

// A web-app model sometimes never answers one request but answers the next (resend at once); a
// proxy restart drops the connection and refuses new ones for a while (resend after a pause).
// The run's own signal still bounds the total.
const MODEL_ATTEMPTS = 3;
// A request that timed out is sent once more; a model that stalls twice is slow, not unlucky.
const TIMEOUT_ATTEMPTS = 2;
// Models that timed out during a run, keyed by that run's signal: later calls of the same run go
// straight to the next model instead of waiting out the same timeouts again (2026-11-27 18:10 KST:
// six 300 s waits on the primary model used up the run).
const stalledModels = new WeakMap<AbortSignal, Set<string>>();

type Reply = { readonly content: string; readonly model: string };

/**
 * Asks LLM_MODEL, then each LLM_FALLBACK_MODEL in order while requests fail at the HTTP level (an
 * id the gateway no longer serves, an outage, every attempt timed out). Any other failure, or the
 * last model's HTTP failure, is final. A model that timed out is not asked again in the same run
 * while a later model remains.
 */
async function chat(input: Chat, env: Settings, signal: AbortSignal): Promise<Reply> {
  const stalled = stalledModels.get(signal) ?? new Set<string>();
  stalledModels.set(signal, stalled);
  const chain = [env.LLM_MODEL, ...env.LLM_FALLBACK_MODEL];
  const last = chain.at(-1) ?? env.LLM_MODEL;
  for (const model of chain.slice(0, -1)) {
    if (stalled.has(model)) continue;
    try {
      return await chatWith(model, input, env, signal);
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : "";
      if (!code.startsWith("http-") || signal.aborted) throw error;
      if (code === "http-timeout-or-cancelled") stalled.add(model);
    }
  }
  return chatWith(last, input, env, signal);
}

async function chatWith(
  model: string,
  input: Chat,
  env: Settings,
  signal: AbortSignal,
): Promise<Reply> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { content: await chatOnce(model, input, env, signal), model };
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
        const resumed = await pause(env.LLM_NETWORK_RETRY_MS, signal);
        if (!resumed) throw error;
      }
    }
  }
}

const ServedModelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** Model ids the gateway serves now: what to rename LLM_MODEL to after the gateway renamed its ids. */
export async function servedModels(env: Settings, signal: AbortSignal): Promise<readonly string[]> {
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const body = await request(
    `${env.LLM_BASE_URL.replace(/\/$/, "")}/models`,
    { timeout: env.HTTP_TIMEOUT_MS, maxBytes: 500000, signal },
    { headers: { Authorization: `Bearer ${env.LLM_API_KEY}` } },
  );
  return modelOutput(() => ServedModelsSchema.parse(JSON.parse(body))).data.map((m) => m.id);
}

// Gemini refuses a strict schema whose value constraints compile to "too many states for serving"
// (HTTP 400 for the article schema on 2026-11-24). Replies are Zod-checked anyway, so the request
// carries only the shape; names under properties are data, not keywords.
const VALUE_CONSTRAINTS = new Set([
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);
// OpenAI strict mode also wants every property listed in `required` (HTTP 400 invalid_json_schema
// from gpt-6.2-sol on 2026-11-27), so an optional property is sent as required-or-null and
// chatOnce drops the nulls again: the reply then parses as if the property were left out.
function shapeOnly(node: unknown, names = false): unknown {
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

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([key, item]) => [key, withoutNulls(item)]),
  );
}

/** Waits `ms`; false when the signal aborts first. */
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
  input: Chat,
  env: Settings,
  signal: AbortSignal,
): Promise<string> {
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const { text: system } = await readPrompt(input.prompt);
  const call = input.pass ? `${input.prompt}:${input.pass}` : input.prompt;
  // A fallback request names its model so the pod log shows the primary was skipped.
  const response = await timed(model === env.LLM_MODEL ? call : `${call}@${model}`, () =>
    request(
      `${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`,
      { timeout: env.LLM_TIMEOUT_MS, maxBytes: 500000, signal },
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LLM_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          max_tokens: input.maxTokens,
          temperature: 0.2,
          // Strict output is slower on some models (gemini-app-4-carbon on 2026-11-18), so plain JSON
          // mode stays available; the reply is validated either way.
          response_format: env.LLM_STRICT_JSON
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
        }),
      },
    ),
  );
  const completion = modelOutput(() => CompletionSchema.parse(JSON.parse(response))).choices[0];
  if (!completion) throw new WorkerError("model-empty-response");
  if (completion.finish_reason === "length") throw new WorkerError("model-output-truncated");
  // Some gateway models wrap even strict JSON in a Markdown fence (gemini-4-carbon, 2026-11-26).
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(completion.message.content.trim());
  const content = fenced?.[1] ?? completion.message.content;
  try {
    return JSON.stringify(withoutNulls(JSON.parse(content)));
  } catch (error) {
    // Not JSON: the caller's parse reports it as invalid model output.
    if (error instanceof SyntaxError) return content;
    throw error;
  }
}

/**
 * A reply that does not parse is a WorkerError, so trend selection rejects that candidate and tries
 * the next instead of failing the whole run (4 hourly posts lost this way on 2026-11-24).
 */
function modelOutput<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw workerFailure(error, "invalid-model-output") ?? error;
  }
}

export type TopicDecision = { readonly category: string | null; readonly lasting: boolean };

/**
 * Keywords the model judged safe for an ad-supported general blog, each with the topic category
 * it suggested (null when none) and whether search demand for it lasts (false when unanswered).
 * A topic it omits, or answers both ways, counts as denied.
 */
export async function classify(
  topics: readonly TopicSummary[],
  env: Settings,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, TopicDecision>> {
  const { content } = await chat(
    {
      prompt: "trend-safety.md",
      user: { topics },
      // Reasoning comes out of this budget: 12 news topics took 3,177 reasoning tokens on
      // gemini-neon (2026-11-24), so 2,000 left no answer.
      maxTokens: 8000,
      schema: { name: "decisions", type: DecisionsSchema },
    },
    env,
    signal,
  );
  const { decisions } = modelOutput(() => DecisionRepliesSchema.parse(JSON.parse(content)));
  const denied = new Set(decisions.filter((d) => !d.allow).map((d) => d.keyword));
  const allowed = new Map<string, TopicDecision>();
  for (const { keyword } of topics) {
    const decision = decisions.find((d) => d.allow && d.keyword === keyword);
    if (decision && !denied.has(keyword))
      allowed.set(keyword, {
        category: decision.category ?? null,
        lasting: decision.lasting === true,
      });
  }
  return allowed;
}

/** At most one length expansion and one section-link repair; unusable output rejects the topic. */
export async function generateLongEnough(input: Generation, env: Settings, signal: AbortSignal) {
  let article = await generate(input, env, signal);
  // On thin news the primary model often stays short even when asked to expand (1 of 3 real
  // topics on 2026-11-27), so the first fallback model gets one more expansion of the longest draft.
  const [next, ...rest] = env.LLM_FALLBACK_MODEL;
  const expanders = next ? [env, { ...env, LLM_MODEL: next, LLM_FALLBACK_MODEL: rest }] : [env];
  for (const expander of expanders) {
    if (bodyLength(article.markdown) >= env.MIN_ARTICLE_CHARS) break;
    const longer = await generate({ ...input, expand: article.markdown }, expander, signal);
    if (bodyLength(longer.markdown) > bodyLength(article.markdown)) article = longer;
  }
  if (bodyLength(article.markdown) < env.MIN_ARTICLE_CHARS)
    throw new WorkerError("article-too-short");
  checkPublicContent(article, env);
  const sourced = await broadenSources(article, input, env, signal);
  if (!unlinkedSections(sourced).length) return sourced;
  const repaired = await generate(
    {
      ...input,
      sources: input.sources.filter((s) => sourced.sources.some((kept) => kept.sourceId === s.id)),
      repair: sourced,
    },
    env,
    signal,
  );
  if (unlinkedSections(repaired).length) {
    checkPublicContent(repaired, env);
    citationLinks(repaired);
    throw new WorkerError("section-without-evidence-link");
  }
  if (bodyLength(repaired.markdown) < env.MIN_ARTICLE_CHARS)
    throw new WorkerError("article-too-short");
  return repaired;
}

/**
 * One request to use more of the supplied sources when the draft cites a single one of three or
 * more. Only a reply that cites more sources and passes the offline checks replaces the draft; any
 * other outcome keeps it, so this never blocks publication.
 */
async function broadenSources(
  article: Article,
  input: Generation,
  env: Settings,
  signal: AbortSignal,
): Promise<Article> {
  if (input.sources.length < MIN_SOURCES_TO_BROADEN || article.sources.length > 1) return article;
  let cause: string;
  try {
    const broader = await generate({ ...input, broaden: article.markdown }, env, signal);
    checkPublicContent(broader, env);
    citationLinks(broader);
    if (broader.sources.length <= article.sources.length) cause = "no-additional-source";
    else if (bodyLength(broader.markdown) < env.MIN_ARTICLE_CHARS) cause = "article-too-short";
    else if (unlinkedSections(broader).length) cause = "section-without-evidence-link";
    else return broader;
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof WorkerError) cause = error.code;
    else throw error;
  }
  record({
    status: "warning",
    code: "source-broadening-kept-draft",
    articleId: article.id,
    cause,
  });
  return article;
}

/** Valid, distinct key points other than the placeholders; fewer than two means none. */
function keyPoints(value: unknown): readonly string[] {
  const points = new Set<string>();
  for (const item of Array.isArray(value) ? value : []) {
    const point = KeyPointSchema.safeParse(item);
    if (point.success && !KEY_POINT_PLACEHOLDERS.includes(point.data)) points.add(point.data);
  }
  return points.size >= MIN_KEY_POINTS ? [...points].slice(0, MAX_KEY_POINTS) : [];
}

/** Valid, distinct illustration briefs other than the placeholders; malformed items are dropped. */
function illustrations(value: unknown): readonly IllustrationBrief[] {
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

/** Most used tags of articles published in the last 30 days; ties go to the more recent use. */
export function recentTags(approved: readonly Article[], now: number): readonly string[] {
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

async function generate(input: Generation, env: Settings, signal: AbortSignal) {
  const timestamp = new Date().toISOString();
  const prompt = input.trend ? "trend-article.md" : "article.md";
  const allowedCategories = TopicCategorySchema.options.filter(
    (category) => !env.TOPIC_EXCLUDE.includes(category),
  );
  const preserveExcludedCategory =
    input.previous !== null &&
    env.TOPIC_EXCLUDE.some((excluded) => excluded === input.previous?.category);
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
    sources: input.sources.map(({ id, url, title, fetchedAt, contentHash }) => ({
      sourceId: id,
      url,
      title,
      fetchedAt,
      contentHash,
    })),
    evidence: input.sources.map((s) => ({ sourceId: s.id, quote: s.content.slice(0, 100) })),
    generation: {
      model: env.LLM_MODEL,
      promptVersion: (await readPrompt(prompt)).version,
      generatedAt: timestamp,
    },
  };
  // The length target travels in the request so both prompts apply it.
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
      minBodyChars: env.MIN_ARTICLE_CHARS,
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
      // Reasoning shares this budget too; 12,000 cut gemini-neon drafts off (2026-11-24).
      maxTokens: 32000,
      schema: { name: "article", type: OutputSchema },
    },
    env,
    signal,
  );
  // Source records are machine data. The model only decides which of them the article uses (it may
  // drop a source about an unrelated story); the records themselves come from the template,
  // because web-app models (gemini-app-*) rewrite every bare URL as a Markdown link, "[url](url)".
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
      .parse(JSON.parse(content)),
  );
  // Key points and illustration briefs are optional: malformed entries drop without failing the article.
  const {
    keyPoints: echoedPoints,
    illustrations: echoedIllustrations,
    ...echoedArticle
  } = echoed.article;
  const points = keyPoints(echoedPoints);
  const parsedIllustrations = illustrations(echoedIllustrations);
  const used = new Set(echoed.article.sources?.map((s) => s.sourceId));
  const kept = template.sources.filter((s) => used.has(s.sourceId));
  const sources = kept.length > 0 ? kept : template.sources;
  const cited = new Set<string>(sources.map((s) => s.sourceId));
  // The same models also restyle quotes (curly quotes, links) or paste a whole article as one
  // "quote", and core refuses a quote that is not a verbatim excerpt. Quotes still found in their
  // snapshot (and short enough to be excerpts) are kept; a source left without one gets the
  // template's quote, which is the snapshot's own opening text.
  const contents = new Map<string, string>(input.sources.map((s) => [s.id, s.content]));
  const evidence = (echoed.article.evidence ?? [])
    .map((e) => ({ sourceId: e.sourceId, quote: e.quote.replace(/\[([^\]]+)\]\(\1\)/g, "$1") }))
    .filter(
      (e) =>
        cited.has(e.sourceId) &&
        e.quote.trim().length > 0 &&
        e.quote.length <= MAX_EVIDENCE_QUOTE_CHARS &&
        contents.get(e.sourceId)?.includes(e.quote),
    );
  for (const fallback of template.evidence.filter((e) => cited.has(e.sourceId))) {
    if (!evidence.some((e) => e.sourceId === fallback.sourceId)) evidence.push(fallback);
  }
  const output = modelOutput(() =>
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
  const category =
    preserveExcludedCategory && input.previous !== null
      ? input.previous.category
      : output.article.category;
  if (input.trend) {
    const topicCategory = modelOutput(() => TopicCategorySchema.parse(category));
    if (!preserveExcludedCategory && env.TOPIC_EXCLUDE.includes(topicCategory)) {
      throw new WorkerError("excluded-category");
    }
  }
  if (
    output.article.id !== template.id ||
    output.article.publishedAt !== template.publishedAt ||
    (input.previous && output.article.slug !== input.previous.slug)
  )
    throw new WorkerError("model-changed-identity");
  const slug = output.article.slug;
  if (
    !input.previous &&
    (slug === SLUG_PLACEHOLDER || slug.length > 60 || /^daily-|\d{4}-\d{2}-\d{2}/.test(slug))
  )
    throw new WorkerError("model-invalid-slug");
  return modelOutput(() =>
    ArticleSchema.parse({
      ...output.article,
      category,
      updatedAt: timestamp,
      generation: { ...template.generation, model },
    }),
  );
}
