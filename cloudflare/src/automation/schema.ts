import { z } from "zod";

export const HashSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .brand<"Hash">();
export const ArticleIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,79}$/)
  .brand<"ArticleId">();
export const SourceIdSchema = HashSchema.brand<"SourceId">();
export const LeaseSchema = z.string().uuid().brand<"Lease">();
export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(100);
export const TimestampSchema = z.iso.datetime();

export const HttpUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return url === null || (!url.username && !url.password);
}, "URLs must not contain credentials");

export const TopicCategorySchema = z.enum([
  "entertainment",
  "sports",
  "economy",
  "society",
  "tech",
  "life",
]);

export const CategorySchema = z.enum([
  "developer-tools",
  "server-operation",
  "automation",
  ...TopicCategorySchema.options,
]);

export const SourceInputSchema = z
  .strictObject({
    url: HttpUrlSchema,
    title: z.string().trim().min(1).max(300),
    fetchedAt: TimestampSchema,
    publishedAt: TimestampSchema.nullable(),
    content: z.string().min(1).max(500_000),
  })
  .readonly();

export const SourceSchema = SourceInputSchema.unwrap()
  .extend({
    id: SourceIdSchema,
    contentHash: HashSchema,
  })
  .readonly();

export const CitationSchema = z
  .strictObject({
    sourceId: SourceIdSchema,
    url: HttpUrlSchema,
    title: z.string().min(1).max(300),
    fetchedAt: TimestampSchema,
    contentHash: HashSchema,
  })
  .readonly();

export const MAX_EVIDENCE_QUOTE_CHARS = 2000;
const noMarkupOrLinks = (value: string) => !/[<>]|\]\(|https?:\/\/|www\./i.test(value);

export const KeyPointSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(noMarkupOrLinks, "key points carry no links");

export const IllustrationBriefSchema = z
  .strictObject({
    scene: z
      .string()
      .trim()
      .min(10)
      .max(400)
      .refine(noMarkupOrLinks, "illustration scene carries no links"),
    alt: z
      .string()
      .trim()
      .min(4)
      .max(140)
      .refine(noMarkupOrLinks, "illustration alt carries no links"),
    caption: z
      .string()
      .trim()
      .min(4)
      .max(80)
      .refine(noMarkupOrLinks, "illustration caption carries no links"),
  })
  .readonly();

export const ArticleSchema = z
  .strictObject({
    id: ArticleIdSchema,
    slug: SlugSchema,
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().min(1).max(400),
    category: CategorySchema,
    tags: z.array(z.string().trim().min(1).max(40)).max(10).readonly(),
    language: z.literal("ko"),
    publishedAt: TimestampSchema,
    updatedAt: TimestampSchema,
    keyPoints: z.array(KeyPointSchema).min(2).max(3).readonly().optional(),
    illustrations: z.array(IllustrationBriefSchema).min(1).max(3).readonly().optional(),
    markdown: z.string().trim().min(1).max(100_000),
    sources: z.array(CitationSchema).min(1).max(20).readonly(),
    evidence: z
      .array(
        z
          .strictObject({
            sourceId: SourceIdSchema,
            quote: z.string().trim().min(1).max(MAX_EVIDENCE_QUOTE_CHARS),
          })
          .readonly(),
      )
      .min(1)
      .max(100)
      .readonly(),
    generation: z
      .strictObject({
        model: z.string().min(1).max(120),
        promptVersion: z.string().min(1).max(80),
        generatedAt: TimestampSchema,
      })
      .readonly(),
  })
  .refine((article) => Date.parse(article.updatedAt) >= Date.parse(article.publishedAt), {
    message: "updatedAt precedes publishedAt",
  })
  .readonly();

export type Article = z.infer<typeof ArticleSchema>;
export type IllustrationBrief = z.infer<typeof IllustrationBriefSchema>;
export type ArticleId = z.infer<typeof ArticleIdSchema>;
export type Source = z.infer<typeof SourceSchema>;
export type SourceInput = z.infer<typeof SourceInputSchema>;
export type SourceId = z.infer<typeof SourceIdSchema>;
export type Hash = z.infer<typeof HashSchema>;
export type Lease = z.infer<typeof LeaseSchema>;

export type StorageErrorCode =
  | "busy"
  | "lease-lost"
  | "conflict"
  | "missing"
  | "invalid-transition"
  | "provenance"
  | "unsafe-content";

export class StorageError extends Error {
  override readonly name = "StorageError";
  constructor(
    readonly code: StorageErrorCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

export const CATEGORY_NAMES: Readonly<Record<Article["category"], string>> = {
  "developer-tools": "개발 도구",
  "server-operation": "서버 운영",
  automation: "작업 자동화",
  entertainment: "연예",
  sports: "스포츠",
  economy: "경제",
  society: "사회",
  tech: "IT·과학",
  life: "생활·문화",
};

export const UNINDEXED_CATEGORIES: ReadonlySet<string> = new Set([
  "trends",
  "entertainment",
  "sports",
  "tech",
  "life",
  "digest",
]);

export const UNLISTED_CATEGORIES: ReadonlySet<string> = new Set([
  "automation",
  "trends",
  "entertainment",
  "sports",
  "tech",
  "life",
  "digest",
]);

const textEncoder = new TextEncoder();

export async function sha256Hex(value: string | Uint8Array): Promise<Hash> {
  const bytes = typeof value === "string" ? textEncoder.encode(value) : value;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hashBuffer = await crypto.subtle.digest("SHA-256", copy);
  const view = new Uint8Array(hashBuffer);
  let hex = "";
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return HashSchema.parse(hex);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Visible prose characters of an article body: whitespace, fenced code, link addresses, bare URLs,
 * heading and list markers and any trailing 참고 자료 list are not counted.
 */
export function bodyLength(markdown: string): number {
  const body = markdown.split(/^#{1,6}[ \t]*참고 자료[ \t]*$/m)[0] ?? "";
  const prose = body
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/\s+/g, "");
  return Array.from(prose).length;
}
