import { z } from "zod";
import { ArticleSchema } from "../src/core";
import type { Article, Source } from "../src/core";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";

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
export type Generation = {
  readonly id: string;
  readonly sources: readonly Source[];
  readonly previous: Article | null;
};
export async function generate(input: Generation, env: Settings, signal: AbortSignal) {
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const timestamp = new Date().toISOString();
  const template = {
    id: input.id,
    slug: input.previous?.slug ?? input.id,
    title: "한국어 제목",
    description: "한국어 설명",
    category: "automation",
    tags: ["자동화"],
    language: "ko",
    publishedAt: input.previous?.publishedAt ?? timestamp,
    updatedAt: timestamp,
    markdown: "## 설명\n근거를 포함한 한국어 본문과 출처 링크",
    sources: input.sources.map(({ id, url, title, fetchedAt, contentHash }) => ({
      sourceId: id,
      url,
      title,
      fetchedAt,
      contentHash,
    })),
    evidence: input.sources.map((s) => ({ sourceId: s.id, quote: s.content.slice(0, 100) })),
    generation: { model: env.LLM_MODEL, promptVersion: "article-v1", generatedAt: timestamp },
  };
  const system = await Bun.file(new URL("../prompts/article.md", import.meta.url)).text();
  const response = await request(
    `${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`,
    {
      timeout: env.LLM_TIMEOUT_MS,
      maxBytes: 500000,
      signal,
    },
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: env.LLM_MODEL,
        max_tokens: 12000,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify({ template, sourceData: input.sources }) },
        ],
      }),
    },
  );
  const completion = CompletionSchema.parse(JSON.parse(response)).choices[0];
  if (!completion) throw new WorkerError("model-empty-response");
  const output = OutputSchema.parse(JSON.parse(completion.message.content));
  if (
    output.article.id !== template.id ||
    output.article.slug !== template.slug ||
    output.article.publishedAt !== template.publishedAt
  )
    throw new WorkerError("model-changed-identity");
  return ArticleSchema.parse({
    ...output.article,
    updatedAt: timestamp,
    generation: template.generation,
  });
}
