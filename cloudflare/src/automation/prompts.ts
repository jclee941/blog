import { ASSET_KEYS } from "../types";
import { WorkerError } from "./http";
import { sha256Hex } from "./schema";
import { withR2Retry } from "./storage";

export const PROMPTS = [
  "article.md",
  "trend-article.md",
  "trend-safety.md",
  "article-image.md",
  "deep-research.md",
] as const;

export type PromptName = (typeof PROMPTS)[number];

export type LoadedPrompt = {
  readonly text: string;
  readonly version: string;
};

const promptCache = new Map<string, LoadedPrompt>();

export async function promptVersion(name: PromptName, bytes: Uint8Array): Promise<string> {
  const hash = await sha256Hex(bytes);
  return `${name.slice(0, -".md".length)}-${hash.slice(0, 12)}`;
}

/** Load a prompt file from R2 (`assets/prompts/<name>`) with isolate-level caching. */
export async function readPrompt(name: PromptName, bucket: R2Bucket): Promise<LoadedPrompt> {
  const key = `${ASSET_KEYS.promptPrefix}${name}`;
  const cached = promptCache.get(key);
  if (cached) return cached;
  const buffer = await withR2Retry(async () => {
    const obj = await bucket.get(key);
    if (!obj) {
      throw new WorkerError("prompt-not-found", false, key);
    }
    return obj.arrayBuffer();
  });
  const bytes = new Uint8Array(buffer);
  const loaded: LoadedPrompt = {
    text: new TextDecoder("utf-8").decode(bytes),
    version: await promptVersion(name, bytes),
  };
  promptCache.set(key, loaded);
  return loaded;
}

/** Clear isolate prompt cache (useful for tests or after asset updates). */
export function clearPromptCache(): void {
  promptCache.clear();
}

/** Seed a prompt in the isolate cache (for unit tests). */
export async function seedPromptForTest(name: PromptName, text: string): Promise<LoadedPrompt> {
  const bytes = new TextEncoder().encode(text);
  const loaded: LoadedPrompt = {
    text,
    version: await promptVersion(name, bytes),
  };
  promptCache.set(`${ASSET_KEYS.promptPrefix}${name}`, loaded);
  return loaded;
}
