import { z } from "zod";
import { digest, HttpUrlSchema } from "../src/core";
import type { Article } from "../src/core";
import type { Settings } from "./config";
import { request, requestBytes, WorkerError } from "./http";
import type { WordPressCall } from "./wordpress";

const MediaSchema = z.object({
  id: z.number().int().positive(),
  source_url: HttpUrlSchema,
  alt_text: z.string(),
});
const GeneratedSchema = z.object({
  data: z
    .array(z.union([z.object({ b64_json: z.string().min(1) }), z.object({ url: HttpUrlSchema })]))
    .length(1),
});
type Media = z.infer<typeof MediaSchema>;
export type ArticleImages = {
  readonly featured: Media;
  readonly body: Media;
};
export type ImageContext = {
  readonly env: Settings;
  readonly signal: AbortSignal;
  readonly call: WordPressCall;
};

/** Stable attachment slugs recover uploads even when WordPress lost the create response. */
export async function articleImages(
  article: Article,
  context: ImageContext,
): Promise<ArticleImages | undefined> {
  let stage = "lookup";
  try {
    const images: Media[] = [];
    for (const role of ["featured", "body"] as const) {
      stage = "lookup";
      const slug = `illustration-${digest(article.id).slice(0, 24)}-${role}`;
      const [existing] = z
        .array(MediaSchema)
        .parse(await context.call(`/media?context=edit&slug=${slug}`));
      if (existing) {
        images.push(existing);
        continue;
      }
      stage = "generation";
      const blob = await generateImage(article, role, context);
      stage = "upload";
      const form = new FormData();
      form.set("file", blob, `${slug}.webp`);
      form.set("slug", slug);
      form.set("title", `${article.title} 삽화`);
      form.set("alt_text", `${article.title} 주제를 추상적으로 표현한 일러스트`);
      form.set("caption", "AI로 생성한 이미지");
      images.push(MediaSchema.parse(await context.call("/media", form)));
    }
    const [featured, body] = images;
    if (!featured || !body) throw new WorkerError("article-image-incomplete");
    return { featured, body };
  } catch (error) {
    // Image publication is an optional external boundary. Article publication still succeeds.
    if (context.signal.aborted) throw error;
    console.warn(
      JSON.stringify({
        status: "warning",
        code: `article-image-${stage}-failed`,
        articleId: article.id,
        cause:
          error instanceof WorkerError
            ? error.code
            : error instanceof z.ZodError || error instanceof SyntaxError
              ? "invalid-image-response"
              : "image-processing-failed",
      }),
    );
    return undefined;
  }
}

async function generateImage(
  article: Article,
  role: "featured" | "body",
  context: ImageContext,
): Promise<Blob> {
  const { env, signal } = context;
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const instructions = await Bun.file(
    new URL("../prompts/article-image.md", import.meta.url),
  ).text();
  const response = await request(
    `${env.LLM_BASE_URL.replace(/\/$/, "")}/images/generations`,
    { timeout: env.LLM_TIMEOUT_MS, maxBytes: 32_000_000, signal },
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-image-2.5",
        n: 1,
        size: "1536x1024",
        prompt: `${instructions}\nComposition: ${role === "featured" ? "wide cover with one visual metaphor" : "complementary detail illustration with a different arrangement"}.\nTopic data: ${JSON.stringify({ title: article.title, category: article.category })}`,
      }),
    },
  );
  const [generated] = GeneratedSchema.parse(JSON.parse(response)).data;
  if (!generated) throw new WorkerError("image-empty-response");
  const bytes =
    "b64_json" in generated
      ? Buffer.from(generated.b64_json, "base64")
      : await requestBytes(generated.url, {
          timeout: env.HTTP_TIMEOUT_MS,
          maxBytes: 24_000_000,
          signal,
        });
  return new Bun.Image(bytes, { maxPixels: 4096 * 4096 })
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .blob();
}
