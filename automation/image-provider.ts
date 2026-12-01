import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Settings } from "./config";
import { request, requestBytes, timed, WorkerError } from "./http";

const TRANSIENT_IMAGE_ATTEMPTS = 2;
const MAX_PIXELS = 4096 * 4096;
const GeminiPart = z.object({
  thought: z.boolean().optional(),
  inlineData: z.unknown().optional(),
});
const GeminiCandidate = z.object({
  content: z.object({ parts: z.array(GeminiPart).optional() }).optional(),
});
const GeminiResponse = z.object({ candidates: z.array(GeminiCandidate).optional() });
const InlineImage = z.object({
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  data: z.string().min(1),
});
const GeneratedSchema = z.object({
  data: z
    .array(z.union([z.object({ b64_json: z.string().min(1) }), z.object({ url: HttpUrlSchema })]))
    .length(1),
});

type ImageContext = {
  readonly env: Settings;
  readonly signal: AbortSignal;
};

export async function requestImage(
  prompt: string,
  role: string,
  context: ImageContext,
): Promise<Blob> {
  const { env, signal } = context;
  if (!env.LLM_API_KEY) throw new WorkerError("model-not-configured");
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
  role: string,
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
  role: string,
  prompt: string,
  context: ImageContext,
): Promise<Blob> {
  const { env, signal } = context;
  const call = model === env.IMAGE_MODEL ? `image-${role}` : `image-${role}@${model}`;
  const gemini = /^gemini-(?:nano-banana(?:-|$)|.+-image(?:-|$))/.test(model);
  const url = new URL(env.LLM_BASE_URL);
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
  const response = await timed(call, () =>
    request(
      url.href,
      { timeout: env.LLM_TIMEOUT_MS, maxBytes: 32_000_000, signal },
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.LLM_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    ),
  );
  const payload: unknown = JSON.parse(response);
  const image = gemini ? await geminiImage(payload) : await openAiImage(payload, context);
  return image
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .blob();
}

async function geminiImage(payload: unknown): Promise<Bun.Image> {
  const { candidates } = GeminiResponse.parse(payload);
  for (const candidate of candidates ?? []) {
    for (const { thought, inlineData } of candidate.content?.parts ?? []) {
      if (thought || inlineData === undefined) continue;
      const { mimeType, data } = InlineImage.parse(inlineData);
      const bytes = Uint8Array.fromBase64(data);
      const image = new Bun.Image(bytes, { maxPixels: MAX_PIXELS });
      if (mimeType !== `image/${(await image.metadata()).format}`)
        throw new WorkerError("invalid-image-response");
      return image;
    }
  }
  throw new WorkerError("image-empty-response");
}

async function openAiImage(payload: unknown, { env, signal }: ImageContext): Promise<Bun.Image> {
  const [generated] = GeneratedSchema.parse(payload).data;
  if (!generated) throw new WorkerError("image-empty-response");
  const bytes =
    "b64_json" in generated
      ? Buffer.from(generated.b64_json, "base64")
      : await requestBytes(generated.url, {
          timeout: env.HTTP_TIMEOUT_MS,
          maxBytes: 24_000_000,
          signal,
        });
  return new Bun.Image(bytes, { maxPixels: MAX_PIXELS });
}
