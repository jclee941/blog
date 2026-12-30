import { z } from "zod";
import type { Env } from "../types";
import { HttpUrlSchema, TopicCategorySchema } from "./schema";

const positive = z.coerce.number().int().positive();
const LLM_NETWORK_RETRY_DELAY_MS = 30_000;
const optionalSecret = z.preprocess(
  (value) => (value === "" || value === undefined ? undefined : value),
  z.string().min(1).optional(),
);
const nonNegativeInt = (max: number, fallback: number) =>
  z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z.coerce.number().int().min(0).max(max).default(fallback),
  );
const flag = z.enum(["true", "false"]).transform((value) => value === "true");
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

export const WorkerSettingsSchema = z.object({
  SITE_URL: HttpUrlSchema.default("https://blog.jclee.me"),
  SITE_NAME: z.string().min(1).default("오늘의 온도"),
  STAGING_MODE: flag.default(false),
  INDEXNOW_KEY: optionalSecret,
  GA4_PROPERTY_ID: z.string().default(""),
  GSC_PROPERTY_ID: z.string().default(""),

  HTTP_TIMEOUT_MS: positive.max(120_000).default(15_000),
  SOURCE_MAX_BYTES: positive.max(500_000).default(500_000),
  SOURCE_MAX_AGE_HOURS: positive.max(8760).default(168),
  MAX_NEW_ARTICLES: z.coerce.number().int().min(0).max(1).default(1),
  PUBLISH_PERIOD: z.enum(["day", "hour"]).default("day"),
  LEASE_WAIT_MS: z.coerce.number().int().min(0).max(3_600_000).default(0),
  MIN_ARTICLE_CHARS: positive.max(20_000).default(1800),

  LLM_BASE_URL: HttpUrlSchema,
  LLM_MODEL: z.string().min(1).max(120),
  LLM_FALLBACK_MODEL: commaList(8),
  DEEP_RESEARCH_MODELS: commaList(4),
  DEEP_RESEARCH_TIMEOUT_MS: positive.max(1_200_000).default(900_000),
  IMAGE_MODEL: z.string().min(1).max(120),
  LLM_API_KEY: optionalSecret,
  LLM_TIMEOUT_MS: positive.max(600_000).default(240_000),
  LLM_NETWORK_RETRY_MS: positive.max(300_000).default(LLM_NETWORK_RETRY_DELAY_MS),
  LLM_STRICT_JSON: flag.default(true),

  TOPIC_MODE: z.enum(["trends", "sources"]).default("trends"),
  TRENDS_RSS_URL: HttpUrlSchema.default("https://trends.google.com/trending/rss?geo=KR"),
  TRENDS_MAX_CANDIDATES: positive.max(20).default(8),
  TOPIC_PRIORITY: z.enum(["none", ...TopicCategorySchema.options]).default("economy"),
  TOPIC_EXCLUDE: z
    .string()
    .default("")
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
  TOPIC_REQUIRE_LASTING: flag.default(true),
  GOOGLE_NEWS_FALLBACK: flag.default(false),
  GOOGLE_NEWS_BASE_URL: HttpUrlSchema.default("https://news.google.com"),
  NEWS_MAX_BYTES: positive.max(5_000_000).default(3_000_000),
  NEWS_MAX_AGE_HOURS: positive.max(8760).default(72),

  FEED_RETENTION_HOURS: positive.max(720).default(168),
  FEED_WINDOW_HOURS: positive.max(72).default(12),
  FEED_TOPICS: flag.default(true),

  DATA_GO_KR_SERVICE_KEY: optionalSecret,
  DATA_GO_KR_BASE_URL: HttpUrlSchema.default("https://apis.data.go.kr"),
  ODCLOUD_BASE_URL: HttpUrlSchema.default("https://api.odcloud.kr/api"),

  SLACK_API_URL: HttpUrlSchema.default("https://slack.com/api"),
  SLACK_BOT_TOKEN: optionalSecret,
  SLACK_CHANNEL_ID: optionalSecret,
  SLACK_THREAD_TS: optionalSecret,

  T3_DEFECT_WEBHOOK_ENABLED: flag.default(false),
  T3_DEFECT_WEBHOOK_COOLDOWN_SEC: nonNegativeInt(86_400, 1800),
  T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC: nonNegativeInt(86_400, 21_600),
  T3_DEFECT_WEBHOOK_URL: optionalSecret,
  T3_DEFECT_WEBHOOK_HMAC_SECRET: optionalSecret,
});

export type WorkerSettings = z.infer<typeof WorkerSettingsSchema>;

export function parseSettings(env: Env): WorkerSettings {
  return WorkerSettingsSchema.parse({
    SITE_URL: env.SITE_URL,
    SITE_NAME: env.SITE_NAME,
    STAGING_MODE: env.STAGING_MODE,
    INDEXNOW_KEY: env.INDEXNOW_KEY,
    GA4_PROPERTY_ID: env.GA4_PROPERTY_ID,
    GSC_PROPERTY_ID: env.GSC_PROPERTY_ID,
    HTTP_TIMEOUT_MS: env.HTTP_TIMEOUT_MS,
    MAX_NEW_ARTICLES: env.MAX_NEW_ARTICLES,
    PUBLISH_PERIOD: env.PUBLISH_PERIOD,
    MIN_ARTICLE_CHARS: env.MIN_ARTICLE_CHARS,
    LLM_BASE_URL: env.LLM_BASE_URL,
    LLM_MODEL: env.LLM_MODEL,
    LLM_FALLBACK_MODEL: env.LLM_FALLBACK_MODEL,
    DEEP_RESEARCH_MODELS: env.DEEP_RESEARCH_MODELS,
    IMAGE_MODEL: env.IMAGE_MODEL,
    LLM_API_KEY: env.LLM_API_KEY,
    LLM_TIMEOUT_MS: env.LLM_TIMEOUT_MS,
    LLM_STRICT_JSON: env.LLM_STRICT_JSON,
    TRENDS_RSS_URL: env.TRENDS_RSS_URL,
    TOPIC_PRIORITY: env.TOPIC_PRIORITY,
    TOPIC_EXCLUDE: env.TOPIC_EXCLUDE,
    TOPIC_REQUIRE_LASTING: env.TOPIC_REQUIRE_LASTING,
    GOOGLE_NEWS_FALLBACK: env.GOOGLE_NEWS_FALLBACK,
    GOOGLE_NEWS_BASE_URL: env.GOOGLE_NEWS_BASE_URL,
    FEED_TOPICS: env.FEED_TOPICS,
    DATA_GO_KR_SERVICE_KEY: env.DATA_GO_KR_SERVICE_KEY,
    DATA_GO_KR_BASE_URL: env.DATA_GO_KR_BASE_URL,
    ODCLOUD_BASE_URL: env.ODCLOUD_BASE_URL,
    SLACK_API_URL: env.SLACK_API_URL,
    SLACK_BOT_TOKEN: env.SLACK_BOT_TOKEN,
    SLACK_CHANNEL_ID: env.SLACK_CHANNEL_ID,
    SLACK_THREAD_TS: env.SLACK_THREAD_TS,
    T3_DEFECT_WEBHOOK_ENABLED: env.T3_DEFECT_WEBHOOK_ENABLED,
    T3_DEFECT_WEBHOOK_COOLDOWN_SEC: env.T3_DEFECT_WEBHOOK_COOLDOWN_SEC,
    T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC: env.T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC,
    T3_DEFECT_WEBHOOK_URL: env.T3_DEFECT_WEBHOOK_URL,
    T3_DEFECT_WEBHOOK_HMAC_SECRET: env.T3_DEFECT_WEBHOOK_HMAC_SECRET,
  });
}

export const SourcesSchema = z
  .strictObject({
    sources: z
      .array(
        z
          .strictObject({
            url: HttpUrlSchema,
            title: z.string().min(1).max(300),
            format: z.enum(["html", "text", "news", "reference"]),
          })
          .readonly(),
      )
      .min(1)
      .max(8)
      .readonly(),
  })
  .readonly();

export type SourceConfig = z.infer<typeof SourcesSchema>;
