import { z } from "zod";
import { digest, HttpUrlSchema } from "../src/core";
import type { Article } from "../src/core";
import type { Settings } from "./config";
import { request, requestBytes, timed, WorkerError } from "./http";
import type { WordPressCall } from "./wordpress";
import { record } from "./runlog";

const CaptionSchema = z
  .union([
    z.string(),
    z
      .object({ raw: z.string().optional(), rendered: z.string().optional() })
      .transform((c) => (c.raw ?? c.rendered ?? "").replace(/<[^>]+>/g, "").trim()),
  ])
  .optional();

const MediaSchema = z.object({
  id: z.number().int().positive(),
  source_url: HttpUrlSchema,
  alt_text: z.string(),
  caption: CaptionSchema,
});
const GeneratedSchema = z.object({
  data: z
    .array(z.union([z.object({ b64_json: z.string().min(1) }), z.object({ url: HttpUrlSchema })]))
    .length(1),
});
export type Media = {
  readonly id: number;
  readonly source_url: string;
  readonly alt_text: string;
  readonly caption?: string;
};
export type ArticleImages = {
  readonly featured: Media;
  /** Body figures placed evenly before selected sections from the second on (render.ts). */
  readonly body: readonly Media[];
};
const MAX_BODY_IMAGES = 2;
const TRANSIENT_IMAGE_ATTEMPTS = 2;
const MAX_SECTION_EXCERPT_CHARS = 180;
// The first body role keeps its original slug so earlier posts recover their uploaded figure.
const BODY_ROLES = ["body", "body-2"] as const;
type Role = "featured" | (typeof BODY_ROLES)[number];
// Camera positions, not layouts: each role is a different shot so the figures of one post differ.
const COMPOSITION: Record<Role, string> = {
  featured: "wide establishing shot of the real place or main subject, eye level, natural light",
  body: "medium shot of a distinct scene or operational setting related to this section, different angle",
  "body-2": "close-up detail of tangible materials, tools or architecture in natural light",
};

/** Evenly spaced H2 section indices (0-based) where body figures sit before their section. */
export function bodySectionIndices(sections: number): readonly number[] {
  if (sections <= 1) return [];
  if (sections === 2) return [1];
  if (sections === 3) return [1, 2];
  return [1, 3];
}

/** Body figures go before selected sections from the second on: 1 for <=2 sections, 2 for 3+. */
export function bodyImageCount(markdown: string): number {
  const sections = markdown.match(/^## /gm)?.length ?? 0;
  return Math.min(MAX_BODY_IMAGES, Math.max(1, sections - 1));
}

function sectionContext(
  markdown: string,
  role: Role,
): { readonly section?: string; readonly excerpt?: string } {
  if (role === "featured") return {};
  const bodyIndex = (BODY_ROLES as readonly Role[]).indexOf(role);
  const headings = [...markdown.matchAll(/^## (.+)$/gm)];
  const targetIndex = bodySectionIndices(headings.length)[bodyIndex];
  if (targetIndex === undefined) return {};
  const match = headings[targetIndex];
  const section = match?.[1]?.trim();
  if (!match || !section) return {};
  const start = (match.index ?? 0) + match[0].length;
  const end = headings[targetIndex + 1]?.index ?? markdown.length;
  const rawExcerpt = markdown
    .slice(start, end)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = rawExcerpt.slice(0, MAX_SECTION_EXCERPT_CHARS);
  return { section, ...(excerpt ? { excerpt } : {}) };
}

type ImageCopy = {
  readonly scene?: string;
  readonly alt: string;
  readonly caption: string;
  readonly title: string;
};

function imageCopy(article: Article, role: Role, section: string | undefined): ImageCopy {
  const slotIndex = role === "featured" ? 0 : role === "body" ? 1 : 2;
  const brief = article.illustrations?.[slotIndex];
  if (brief) {
    const cleanCaption = brief.caption.replace(/\s*\(AI 생성 이미지\)\s*$/, "").trim();
    return {
      scene: brief.scene,
      alt: brief.alt,
      caption: `${cleanCaption} (AI 생성 이미지)`,
      title: cleanCaption,
    };
  }
  if (role === "featured") {
    return {
      alt: `${article.title} 대표 이미지 (AI 생성)`,
      caption: "AI로 생성한 대표 이미지",
      title: `${article.title} 대표 이미지`,
    };
  }
  const bodyNum = role === "body" ? 1 : 2;
  if (section) {
    return {
      alt: `${section} 관련 이미지 (AI 생성)`,
      caption: `${section} (AI 생성 이미지)`,
      title: `${section} 삽화`,
    };
  }
  return {
    alt: `${article.title} 본문 이미지 ${bodyNum} (AI 생성)`,
    caption: "AI로 생성한 이미지",
    title: `${article.title} 본문 이미지 ${bodyNum}`,
  };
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
    const { section, excerpt } = sectionContext(article.markdown, role);
    const copy = imageCopy(article, role, section);
    const [existing] = z
      .array(MediaSchema)
      .parse(await context.call(`/media?context=edit&slug=${slug}`));
    if (existing) {
      return {
        id: existing.id,
        source_url: existing.source_url,
        alt_text: existing.alt_text,
        caption: existing.caption || copy.caption,
      };
    }
    stage = "generation";
    const blob = await generateImage(article, role, copy, section, excerpt, context);
    stage = "upload";
    const filenameBase = article.slug || slug;
    const form = new FormData();
    form.set("file", blob, `${filenameBase}-${role}.webp`);
    form.set("slug", slug);
    form.set("title", copy.title);
    form.set("alt_text", copy.alt);
    form.set("caption", copy.caption);
    const uploaded = MediaSchema.parse(await context.call("/media", form));
    return {
      id: uploaded.id,
      source_url: uploaded.source_url,
      alt_text: uploaded.alt_text,
      caption: uploaded.caption || copy.caption,
    };
  } catch (error) {
    // Image publication is an optional external boundary. Article publication still succeeds.
    if (context.signal.aborted) throw error;
    record({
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
    });
    return undefined;
  }
}

async function generateImage(
  article: Article,
  role: Role,
  copy: ImageCopy,
  section: string | undefined,
  excerpt: string | undefined,
  context: ImageContext,
): Promise<Blob> {
  const { env, signal } = context;
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
  const instructions = await Bun.file(
    new URL("../prompts/article-image.md", import.meta.url),
  ).text();
  const topic = {
    title: article.title,
    category: article.category,
    description: article.description,
    ...(section ? { section } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
  const prompt = [
    instructions.trim(),
    `Shot style: ${COMPOSITION[role]}.`,
    ...(copy.scene ? [`Scene to photograph: ${copy.scene}`] : []),
    `Topic context: ${JSON.stringify(topic)}`,
  ].join("\n");

  const chain = [env.IMAGE_MODEL, ...env.IMAGE_FALLBACK_MODEL];
  const last = chain.at(-1) ?? env.IMAGE_MODEL;
  for (const model of chain.slice(0, -1)) {
    try {
      return await generateImageWith(model, role, prompt, context);
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : "";
      if (!code.startsWith("http-") || signal.aborted) throw error;
    }
  }
  return generateImageWith(last, role, prompt, context);
}

async function generateImageWith(
  model: string,
  role: Role,
  prompt: string,
  context: ImageContext,
): Promise<Blob> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await generateImageOnce(model, role, prompt, context);
    } catch (error) {
      const transient = error instanceof WorkerError && error.transient;
      if (context.signal.aborted || !transient || attempt >= TRANSIENT_IMAGE_ATTEMPTS) throw error;
    }
  }
}

async function generateImageOnce(
  model: string,
  role: Role,
  prompt: string,
  context: ImageContext,
): Promise<Blob> {
  const { env, signal } = context;
  const call = model === env.IMAGE_MODEL ? `image-${role}` : `image-${role}@${model}`;
  const response = await timed(call, () =>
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
          model,
          n: 1,
          size: "1536x1024",
          prompt,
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
