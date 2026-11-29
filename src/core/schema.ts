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
// Zod still runs the refinement after z.url() has rejected the value, so the URL is parsed without
// throwing: an unparsable string must surface as a validation issue, not a TypeError.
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
/** One line of the summary shown above the body: plain text, no links or markup. */
export const KeyPointSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(noMarkupOrLinks, "key points carry no links");
/** Editorial scene brief and localized metadata for one generated photograph. */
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
    // Absent in articles stored before key points existed.
    keyPoints: z.array(KeyPointSchema).min(2).max(3).readonly().optional(),
    // Absent in articles stored before editorial illustration briefs existed.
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

export const IntegrationSchema = z
  .strictObject({
    provider: z.enum(["search-console", "adsense"]),
    status: z.enum(["disabled", "not-configured", "ready", "failed"]),
    checkedAt: TimestampSchema,
    detail: z.string().max(1000),
  })
  .readonly();
export const ReportSchema = z
  .strictObject({
    provider: z.enum(["search-console", "adsense"]),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date(),
    fetchedAt: TimestampSchema,
    dimensions: z.record(z.string(), z.string()).readonly(),
    metrics: z.record(z.string(), z.number().finite()).readonly(),
  })
  .readonly();

export type Article = z.infer<typeof ArticleSchema>;
export type IllustrationBrief = z.infer<typeof IllustrationBriefSchema>;
export type ArticleId = z.infer<typeof ArticleIdSchema>;
export type Source = z.infer<typeof SourceSchema>;
export type SourceId = z.infer<typeof SourceIdSchema>;
export type Hash = z.infer<typeof HashSchema>;
export type Lease = z.infer<typeof LeaseSchema>;
export type Integration = z.infer<typeof IntegrationSchema>;
export type Report = z.infer<typeof ReportSchema>;
