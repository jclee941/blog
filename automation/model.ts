import { z } from "zod";
import { ArticleSchema, MAX_EVIDENCE_QUOTE_CHARS, TopicCategorySchema } from "../src/core";
import type { Article, Source } from "../src/core";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";
import { bodyLength } from "./length";
import { checkPublicContent, citationLinks, unlinkedSections } from "./validate";

const CompletionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string() }),
        finish_reason: z.literal("stop"),
      }),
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
      }),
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
  /** A draft body that was too short: ask for a fuller version from the same sources. */
  readonly expand?: string;
  readonly repair?: Article;
};
type Chat = {
  readonly prompt: "article.md" | "trend-article.md" | "trend-safety.md";
  readonly user: unknown;
  readonly maxTokens: number;
  /** Sent as a strict JSON schema; the reply is still parsed and repaired as untrusted data. */
  readonly schema: Readonly<{ name: string; type: z.ZodType }>;
};
// Shown to the model for new articles; returning it unchanged is an invalid slug.
const SLUG_PLACEHOLDER = "short-english-topic-slug";
const PROMPT_VERSIONS = { article: "article-v2", trend: "trend-article-v5" } as const;

// A web-app model sometimes never answers one request but answers the next (resend at once); a
// proxy restart drops the connection and refuses new ones for a while (resend after a pause).
// The run's own signal still bounds the total.
const MODEL_ATTEMPTS = 3;

async function chat(input: Chat, env: Settings, signal: AbortSignal): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await chatOnce(input, env, signal);
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : null;
      const retryable = code === "http-timeout-or-cancelled" || code === "http-network-or-redirect";
      if (!retryable || signal.aborted || attempt === MODEL_ATTEMPTS) throw error;
      if (code === "http-network-or-redirect") {
        const resumed = await pause(env.LLM_NETWORK_RETRY_MS, signal);
        if (!resumed) throw error;
      }
    }
  }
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

async function chatOnce(input: Chat, env: Settings, signal: AbortSignal): Promise<string> {
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const system = await Bun.file(new URL(`../prompts/${input.prompt}`, import.meta.url)).text();
  const response = await request(
    `${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`,
    { timeout: env.LLM_TIMEOUT_MS, maxBytes: 500000, signal },
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: env.LLM_MODEL,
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
                schema: z.toJSONSchema(input.schema.type, { io: "input", unrepresentable: "any" }),
              },
            }
          : { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify(input.user) },
        ],
      }),
    },
  );
  const completion = CompletionSchema.parse(JSON.parse(response)).choices[0];
  if (!completion) throw new WorkerError("model-empty-response");
  return completion.message.content;
}

/**
 * Keywords the model judged safe for an ad-supported general blog, each with the topic category
 * it suggested (null when none). A topic it omits, or answers both ways, counts as denied.
 */
export async function classify(
  topics: readonly TopicSummary[],
  env: Settings,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, string | null>> {
  const content = await chat(
    {
      prompt: "trend-safety.md",
      user: { topics },
      maxTokens: 2000,
      schema: { name: "decisions", type: DecisionsSchema },
    },
    env,
    signal,
  );
  const { decisions } = DecisionsSchema.parse(JSON.parse(content));
  const denied = new Set(decisions.filter((d) => !d.allow).map((d) => d.keyword));
  const allowed = new Map<string, string | null>();
  for (const { keyword } of topics) {
    const decision = decisions.find((d) => d.allow && d.keyword === keyword);
    if (decision && !denied.has(keyword)) allowed.set(keyword, decision.category ?? null);
  }
  return allowed;
}

/** At most one length expansion and one section-link repair; unusable output rejects the topic. */
export async function generateLongEnough(input: Generation, env: Settings, signal: AbortSignal) {
  const first = await generate(input, env, signal);
  const article =
    bodyLength(first.markdown) >= env.MIN_ARTICLE_CHARS
      ? first
      : await generate({ ...input, expand: first.markdown }, env, signal);
  if (bodyLength(article.markdown) < env.MIN_ARTICLE_CHARS)
    throw new WorkerError("article-too-short");
  checkPublicContent(article, env);
  if (!unlinkedSections(article).length) return article;
  const repaired = await generate(
    {
      ...input,
      sources: input.sources.filter((s) => article.sources.some((kept) => kept.sourceId === s.id)),
      repair: article,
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

async function generate(input: Generation, env: Settings, signal: AbortSignal) {
  const timestamp = new Date().toISOString();
  const template = {
    id: input.id,
    slug: input.previous?.slug ?? SLUG_PLACEHOLDER,
    title: "한국어 제목",
    description: "한국어 설명",
    category: input.trend ? "life" : "automation",
    tags: [input.trend ? "트렌드" : "자동화"],
    language: "ko",
    publishedAt: input.previous?.publishedAt ?? timestamp,
    updatedAt: timestamp,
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
      promptVersion: input.trend ? PROMPT_VERSIONS.trend : PROMPT_VERSIONS.article,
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
    sourceData: input.sources,
    requirements: {
      minBodyChars: env.MIN_ARTICLE_CHARS,
      counted: "visible Korean prose; whitespace, code blocks, URLs and heading markers excluded",
    },
    ...(input.expand !== undefined && {
      expandFrom: input.expand,
      instruction:
        "expandFrom is too short. Write a fuller article that meets minBodyChars using only the same sources. Add depth the sources support; never pad or invent facts.",
    }),
    ...(input.repair && {
      repairFrom: input.repair,
      unlinkedSections: unlinkedSections(input.repair),
      instruction:
        "Add exactly one inline Markdown link from repairFrom.sources to each listed unlinked section, attached to a claim that source supports. Change nothing else. Use only supported text, invent nothing, and add no new URLs. Return the same outline/article JSON format.",
    }),
  };
  const content = await chat(
    {
      prompt: input.trend ? "trend-article.md" : "article.md",
      user,
      maxTokens: 12000,
      schema: { name: "article", type: OutputSchema },
    },
    env,
    signal,
  );
  // Source records are machine data. The model only decides which of them the article uses (it may
  // drop a source about an unrelated story); the records themselves come from the template,
  // because web-app models (gemini-app-*) rewrite every bare URL as a Markdown link, "[url](url)".
  const echoed = z
    .looseObject({
      article: z.looseObject({
        sources: z.array(z.looseObject({ sourceId: z.string() })).optional(),
        evidence: z.array(z.looseObject({ sourceId: z.string(), quote: z.string() })).optional(),
      }),
    })
    .parse(JSON.parse(content));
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
  const output = OutputSchema.parse({
    ...echoed,
    article: { ...echoed.article, sources, evidence },
  });
  if (input.trend) TopicCategorySchema.parse(output.article.category);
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
  return ArticleSchema.parse({
    ...output.article,
    updatedAt: timestamp,
    generation: template.generation,
  });
}
