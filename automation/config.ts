import { z } from "zod";
import { resolve } from "node:path";
import { HttpUrlSchema, TopicCategorySchema } from "../src/core";

const positive = z.coerce.number().int().positive();
// The LLM proxy was serving again about 15 s after it restarted (2026-11-19); half a minute
// outlasts that, so the next attempt lands on a proxy that is back.
const LLM_NETWORK_RETRY_DELAY_MS = 30_000;
const optionalSecret = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);
const commaList = (max: number) =>
  z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().max(120)).max(max));
const EnvSchema = z.object({
  BLOG_DATA_DIR: z
    .string()
    .default("/data")
    .transform((p) => resolve(p)),
  SOURCE_CONFIG_PATH: z.string().default(resolve("config/sources.json")),
  HTTP_TIMEOUT_MS: positive.max(120000).default(15000),
  SOURCE_MAX_BYTES: positive.max(500000).default(500000),
  SOURCE_MAX_AGE_HOURS: positive.max(8760).default(168),
  MAX_NEW_ARTICLES: z.coerce.number().int().min(0).max(1).default(1),
  PUBLISH_PERIOD: z.enum(["day", "hour"]).default("day"),
  // How long a run waits for another worker's writer lease before failing as storage-busy.
  LEASE_WAIT_MS: z.coerce.number().int().min(0).max(3_600_000).default(0),
  // Minimum visible body characters per article (see length.ts for what is counted).
  MIN_ARTICLE_CHARS: positive.max(20000).default(1500),
  LLM_BASE_URL: HttpUrlSchema.default("http://192.168.50.220:8317/v1"),
  LLM_MODEL: z.string().min(1).max(120).default("gemini-4-neon"),
  // Asked when LLM_MODEL's requests fail at the HTTP level (automation/model.ts chat()); unset: none.
  LLM_FALLBACK_MODEL: commaList(8),
  IMAGE_MODEL: z.string().min(1).max(120).default("gemini-nano-banana-2.1"),
  LLM_API_KEY: optionalSecret,
  LLM_TIMEOUT_MS: positive.max(600000).default(120000),
  // Wait before a model request is sent again after a dropped connection.
  LLM_NETWORK_RETRY_MS: positive.max(300000).default(LLM_NETWORK_RETRY_DELAY_MS),
  // true: strict json_schema per reply; false: plain JSON mode for models that stall on schemas.
  LLM_STRICT_JSON: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  WP_BASE_URL: HttpUrlSchema.default("http://blog.blog.svc.cluster.local:8080"),
  WP_USER: optionalSecret,
  WP_APP_PASSWORD: optionalSecret,
  // trends: today's topic comes from Google Trends (KR) and its news links; sources: config/sources.json.
  TOPIC_MODE: z.enum(["trends", "sources"]).default("trends"),
  TRENDS_RSS_URL: HttpUrlSchema.default("https://trends.google.com/trending/rss?geo=KR"),
  TRENDS_MAX_CANDIDATES: positive.max(20).default(8),
  // Safe candidates the classifier places in this category are tried first; "none" keeps feed order.
  TOPIC_PRIORITY: z.enum(["none", ...TopicCategorySchema.options]).default("economy"),
  // Safe candidates the classifier places in these categories are never written (comma list; empty:
  // none). Celebrity news and match reports added no value of their own (AdSense review 2026-11-30).
  TOPIC_EXCLUDE: z
    .string()
    .default("entertainment,sports")
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    )
    .pipe(z.array(TopicCategorySchema))
    .refine(
      (excluded) => new Set(excluded).size < TopicCategorySchema.options.length,
      "TOPIC_EXCLUDE must leave at least one category enabled",
    ),
  // When true, drop candidates the safety classifier marks lasting=false so quiet days skip cleanly
  // rather than filling slots with transient news.
  TOPIC_REQUIRE_LASTING: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  GOOGLE_NEWS_FALLBACK: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  GOOGLE_NEWS_BASE_URL: HttpUrlSchema.default("https://news.google.com"),
  // News pages carry heavy markup around a short article; only the extracted text is stored.
  NEWS_MAX_BYTES: positive.max(5_000_000).default(3_000_000),
  NEWS_MAX_AGE_HOURS: positive.max(8760).default(72),
  // Self-hosted feed database (automation/feeds.ts): seed list, kept history, clustering window.
  FEED_CONFIG_PATH: z.string().default(resolve("config/feeds.json")),
  FEED_RETENTION_HOURS: positive.max(720).default(168),
  FEED_WINDOW_HOURS: positive.max(72).default(12),
  // Whether topic selection asks the feed database for stories.
  FEED_TOPICS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  // data.go.kr key: one per account, valid for every API the account applied for (Secret
  // blog-opendata). Unset: the opendata command is not configured and the policy-news feed fails.
  DATA_GO_KR_SERVICE_KEY: optionalSecret,
  // The portal's two gateways: apis.data.go.kr takes the key as a query parameter, api.odcloud.kr
  // as an Authorization header.
  DATA_GO_KR_BASE_URL: HttpUrlSchema.default("https://apis.data.go.kr"),
  ODCLOUD_BASE_URL: HttpUrlSchema.default("https://api.odcloud.kr/api"),
  // Operator Secret blog-slack mounted as files; without its bot token and channel id no alert is sent.
  SLACK_DIR: z.string().default("/run/secrets/blog-slack"),
  SLACK_API_URL: HttpUrlSchema.default("https://slack.com/api"),
});
export type Settings = z.infer<typeof EnvSchema>;
export function settings(env: NodeJS.ProcessEnv = process.env): Settings {
  return EnvSchema.parse(env);
}
export const SourcesSchema = z
  .strictObject({
    sources: z
      .array(
        z
          .strictObject({
            url: HttpUrlSchema,
            title: z.string().min(1).max(300),
            format: z.enum(["html", "text", "news"]),
          })
          .readonly(),
      )
      .min(1)
      .max(8)
      .readonly(),
  })
  .readonly();
export type SourceConfig = z.infer<typeof SourcesSchema>;
