import { z } from "zod";
import { digest, HttpUrlSchema } from "../src/core";
import type { Article } from "../src/core";
import type { Settings } from "./config";
import { request, requestBytes, timed, WorkerError } from "./http";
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
  /** One figure before each section from the second on (render.ts), in order. */
  readonly body: readonly Media[];
};
const MAX_BODY_IMAGES = 3;
// The first body role keeps its original slug so earlier posts recover their uploaded figure.
const BODY_ROLES = ["body", "body-2", "body-3"] as const;
type Role = "featured" | (typeof BODY_ROLES)[number];
// Camera positions, not layouts: each role is a different shot so the figures of one post differ.
const COMPOSITION: Record<Role, string> = {
  featured: "wide establishing shot of the place, at eye level",
  body: "medium shot of a detail of the scene, from a different angle",
  "body-2": "close-up of one real object where it is used, background out of focus",
  "body-3": "the scene from a distance or from above, at a different time of day",
};

/** Body figure i sits before section i + 2 (render.ts), so it pictures that section's subject. */
function sectionHeading(markdown: string, role: Role): string | undefined {
  const index = (BODY_ROLES as readonly Role[]).indexOf(role);
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  return index < 0 ? undefined : headings[index + 1];
}

/** Body figures go before the second and later sections, so a post with n sections has n - 1. */
export function bodyImageCount(markdown: string): number {
  const sections = markdown.match(/^## /gm)?.length ?? 0;
  return Math.min(MAX_BODY_IMAGES, Math.max(1, sections - 1));
}
type ImageContext = {
  readonly env: Settings;
  readonly signal: AbortSignal;
  readonly call: WordPressCall;
};

/**
 * Stable attachment slugs recover uploads even when WordPress lost the create response.
 * Without a featured image the post gets none; a failed body figure keeps the figures before it,
 * since figure i is placed by its index (render.ts) and a refresh recovers the rest by slug.
 */
export async function articleImages(
  article: Article,
  context: ImageContext,
): Promise<ArticleImages | undefined> {
  const images: Media[] = [];
  const roles: Role[] = ["featured", ...BODY_ROLES.slice(0, bodyImageCount(article.markdown))];
  for (const role of roles) {
    const media = await articleImage(article, role, context);
    if (!media) break;
    images.push(media);
  }
  const [featured, ...body] = images;
  return featured && { featured, body };
}

async function articleImage(
  article: Article,
  role: Role,
  context: ImageContext,
): Promise<Media | undefined> {
  let stage = "lookup";
  try {
    const slug = `illustration-${digest(article.id).slice(0, 24)}-${role}`;
    const [existing] = z
      .array(MediaSchema)
      .parse(await context.call(`/media?context=edit&slug=${slug}`));
    if (existing) return existing;
    stage = "generation";
    const blob = await generateImage(article, role, context);
    stage = "upload";
    const form = new FormData();
    form.set("file", blob, `${slug}.webp`);
    form.set("slug", slug);
    form.set("title", `${article.title} 삽화`);
    form.set("alt_text", `${article.title} 관련 AI 생성 사진`);
    form.set("caption", "AI로 생성한 이미지");
    return MediaSchema.parse(await context.call("/media", form));
  } catch (error) {
    // Image publication is an optional external boundary. Article publication still succeeds.
    if (context.signal.aborted) throw error;
    console.warn(
      JSON.stringify({
        status: "warning",
        code: `article-image-${stage}-failed`,
        articleId: article.id,
        role,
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

async function generateImage(article: Article, role: Role, context: ImageContext): Promise<Blob> {
  const { env, signal } = context;
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const instructions = await Bun.file(
    new URL("../prompts/article-image.md", import.meta.url),
  ).text();
  const section = sectionHeading(article.markdown, role);
  const topic = {
    title: article.title,
    category: article.category,
    description: article.description,
    ...(section ? { section } : {}),
  };
  const response = await timed(`image-${role}`, () =>
    request(
      `${env.LLM_BASE_URL.replace(/\/$/, "")}/images/generations`,
      { timeout: env.LLM_TIMEOUT_MS, maxBytes: 32_000_000, signal },
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LLM_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-image-2.6",
          n: 1,
          size: "1536x1024",
          prompt: `${instructions}\nComposition: ${COMPOSITION[role]}.\nTopic data: ${JSON.stringify(topic)}`,
        }),
      },
    ),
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
