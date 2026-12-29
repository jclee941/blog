import { z } from "zod";
import type { Env } from "../types";
import type { WorkerSettings } from "./env";
import { request, requestBytes, timed, WorkerError, workerFailure } from "./http";
import { bodyImageCount, bodySectionIndices } from "./markdown";
import type { ArticleImages, Media } from "./markdown";
import { readPrompt } from "./prompts";
import { record } from "./runlog";
import { HttpUrlSchema, sha256Hex } from "./schema";
import type { Article } from "./schema";
import { withR2Retry } from "./storage";

const TRANSIENT_IMAGE_ATTEMPTS = 2;
const TRANSIENT_IMAGE_BACKOFF_MS = 2_000;
const PER_IMAGE_TIMEOUT_CAP_MS = 90_000;
const MAX_SECTION_EXCERPT_CHARS = 180;
const BODY_ROLES = ["body", "body-2"] as const;
type Role = "featured" | (typeof BODY_ROLES)[number];

const COMPOSITION: Readonly<Record<Role, string>> = {
  featured: "wide establishing shot of the real place or main subject, eye level, natural light",
  body: "medium shot of a distinct scene or operational setting related to this section, different angle",
  "body-2": "close-up detail of tangible materials, tools or architecture in natural light",
};

const GeminiPartSchema = z.object({
  thought: z.boolean().optional(),
  inlineData: z.unknown().optional(),
});
const GeminiCandidateSchema = z.object({
  content: z.object({ parts: z.array(GeminiPartSchema).optional() }).optional(),
});
const GeminiResponseSchema = z.object({ candidates: z.array(GeminiCandidateSchema).optional() });
const InlineImageSchema = z.object({
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  data: z.string().min(1),
});
const GeneratedSchema = z.object({
  data: z
    .array(z.union([z.object({ b64_json: z.string().min(1) }), z.object({ url: HttpUrlSchema })]))
    .length(1),
});

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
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

export type ImageGenerationContext = {
  readonly env: Env;
  readonly settings: WorkerSettings;
  readonly signal: AbortSignal;
  readonly updating: boolean;
};

/**
 * Generate/reuse featured + 1-2 body WebP images via `env.IMAGES`, store in R2
 * (`wp-content/uploads/cf/<slug>-<role>.webp`), and catalog in D1 `media`.
 * Failures are non-fatal (warning logged).
 */
export async function generateArticleImages(
  article: Article,
  context: ImageGenerationContext,
): Promise<ArticleImages | undefined> {
  const images: Media[] = [];
  const roles: Role[] = ["featured", ...BODY_ROLES.slice(0, bodyImageCount(article.markdown))];
  for (const role of roles) {
    const media = await generateOrReuseImage(article, role, context);
    if (!media) break;
    images.push(media);
  }
  const [featured, ...body] = images;
  return featured ? { featured, body } : undefined;
}

interface ExistingMediaRow {
  readonly id: number;
  readonly source_url: string;
  readonly alt_text: string;
  readonly caption: string;
}

async function generateOrReuseImage(
  article: Article,
  role: Role,
  context: ImageGenerationContext,
): Promise<Media | undefined> {
  let stage: "lookup" | "generation" | "upload" = "lookup";
  try {
    const idHash = await sha256Hex(article.id);
    const mediaSlug = `illustration-${idHash.slice(0, 24)}-${role}`;
    const { section, excerpt } = sectionContext(article.markdown, role);
    const copy = imageCopy(article, role, section);

    const existing = await context.env.DB.prepare(
      "SELECT id, source_url, alt_text, caption FROM media WHERE slug = ?",
    )
      .bind(mediaSlug)
      .first<ExistingMediaRow>();

    if (existing) {
      return {
        id: existing.id,
        source_url: existing.source_url,
        alt_text: existing.alt_text,
        caption: existing.caption || copy.caption,
      };
    }

    stage = "generation";
    const { text: instructions } = await readPrompt("article-image.md", context.env.MEDIA);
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

    const rawBytes = await requestImageBytes(prompt, role, context.settings, context.signal);
    const webpResult = await context.env.IMAGES.input(bytesToStream(rawBytes))
      .transform({ width: 1600, height: 1600, fit: "scale-down" })
      .output({ format: "image/webp", quality: 82 });

    const webpBytes = new Uint8Array(await webpResult.response().arrayBuffer());

    // Measure output dimensions via IMAGES.info (best-effort)
    let width: number | null = null;
    let height: number | null = null;
    try {
      const info = await context.env.IMAGES.info(bytesToStream(webpBytes));
      if ("width" in info && typeof info.width === "number") width = info.width;
      if ("height" in info && typeof info.height === "number") height = info.height;
    } catch {
      // Optional dimensions
    }

    stage = "upload";
    const filenameBase = article.slug || mediaSlug;
    const r2Key = `wp-content/uploads/cf/${filenameBase}-${role}.webp`;
    await withR2Retry(
      () =>
        context.env.MEDIA.put(r2Key, webpBytes, {
          httpMetadata: {
            contentType: "image/webp",
            cacheControl: "public, max-age=31536000, immutable",
          },
        }),
      context.signal,
    );

    const siteUrl = context.settings.SITE_URL.replace(/\/$/, "");
    const sourceUrl = `${siteUrl}/${r2Key}`;
    const createdAt = new Date().toISOString();

    const row = await context.env.DB.prepare(
      `INSERT INTO media (slug, r2_key, source_url, mime_type, width, height, alt_text, caption, sizes_json, created_at)
       VALUES (?, ?, ?, 'image/webp', ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(slug) DO UPDATE SET
         r2_key = excluded.r2_key,
         source_url = excluded.source_url,
         width = excluded.width,
         height = excluded.height,
         alt_text = excluded.alt_text,
         caption = excluded.caption
       RETURNING id, source_url, alt_text, caption`,
    )
      .bind(mediaSlug, r2Key, sourceUrl, width, height, copy.alt, copy.caption, createdAt)
      .first<ExistingMediaRow>();

    if (!row) throw new WorkerError("media-insert-failed");
    return {
      id: row.id,
      source_url: row.source_url,
      alt_text: row.alt_text,
      caption: row.caption || copy.caption,
    };
  } catch (error) {
    if (context.signal.aborted || (context.updating && stage === "lookup")) throw error;
    record(
      {
        status: "warning",
        code: `article-image-${stage}-failed`,
        articleId: article.id,
        role,
        cause: workerFailure(error, "invalid-image-response")?.code ?? "image-processing-failed",
      },
      context.signal,
    );
    return undefined;
  }
}

function pauseImage(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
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

async function requestImageBytes(
  prompt: string,
  role: string,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!settings.LLM_API_KEY) throw new WorkerError("model-not-configured");
  for (let attempt = 1; ; attempt++) {
    try {
      return await generateImageBytesOnce(settings.IMAGE_MODEL, role, prompt, settings, signal);
    } catch (error) {
      const transient = error instanceof WorkerError && error.transient;
      if (signal.aborted || !transient || attempt >= TRANSIENT_IMAGE_ATTEMPTS) throw error;
      if (!(await pauseImage(TRANSIENT_IMAGE_BACKOFF_MS * attempt, signal))) throw error;
    }
  }
}

async function generateImageBytesOnce(
  model: string,
  role: string,
  prompt: string,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const call = `image-${role}`;
  const gemini = /^gemini-(?:nano-banana(?:-|$)|.+-image(?:-|$))/.test(model);
  const url = new URL(settings.LLM_BASE_URL);
  const base = url.pathname.replace(/\/$/, "");
  url.pathname = gemini
    ? `${base.replace(/\/v1$/, "")}/v1beta/models/${encodeURIComponent(model)}:generateContent`
    : `${base}/images/generations`;
  const body = gemini
    ? {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: { aspectRatio: "3:2" },
        },
      }
    : { model, n: 1, size: "1536x1024", prompt };

  const response = await timed(
    call,
    () =>
      request(
        url.href,
        {
          timeout: Math.min(settings.LLM_TIMEOUT_MS, PER_IMAGE_TIMEOUT_CAP_MS),
          maxBytes: 32_000_000,
          signal,
        },
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${settings.LLM_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      ),
    signal,
  );

  const payload: unknown = JSON.parse(response);
  if (gemini) {
    const { candidates } = GeminiResponseSchema.parse(payload);
    for (const candidate of candidates ?? []) {
      for (const { thought, inlineData } of candidate.content?.parts ?? []) {
        if (thought || inlineData === undefined) continue;
        const { data } = InlineImageSchema.parse(inlineData);
        return base64ToBytes(data);
      }
    }
    throw new WorkerError("image-empty-response");
  }

  const [generated] = GeneratedSchema.parse(payload).data;
  if (!generated) throw new WorkerError("image-empty-response");
  if ("b64_json" in generated) {
    return base64ToBytes(generated.b64_json);
  }
  return requestBytes(generated.url, {
    timeout: settings.HTTP_TIMEOUT_MS,
    maxBytes: 24_000_000,
    signal,
  });
}
