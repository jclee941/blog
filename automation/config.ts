import { z } from "zod";
import { resolve } from "node:path";
import { HttpUrlSchema } from "../src/core";

const positive = z.coerce.number().int().positive();
const EnvSchema = z.object({
  BLOG_DATA_DIR: z
    .string()
    .default("/data")
    .transform((p) => resolve(p)),
  BLOG_INITIAL_SITE: z
    .string()
    .default("/app/dist")
    .transform((p) => resolve(p)),
  SOURCE_CONFIG_PATH: z.string().default(resolve("config/sources.json")),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HTTP_TIMEOUT_MS: positive.max(120000).default(15000),
  SOURCE_MAX_BYTES: positive.max(500000).default(500000),
  SOURCE_MAX_AGE_HOURS: positive.max(8760).default(168),
  MAX_NEW_ARTICLES: z.coerce.number().int().min(0).max(1).default(1),
  LLM_BASE_URL: HttpUrlSchema.default("http://ytauto-cpa.youtube.svc.cluster.local:8317/v1"),
  LLM_MODEL: z.string().min(1).max(120).default("gemini-4-argon-high"),
  LLM_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  LLM_TIMEOUT_MS: positive.max(600000).default(120000),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_REFRESH_TOKEN: z.string().min(1).optional(),
  GOOGLE_TOKEN_URL: HttpUrlSchema.default("https://oauth2.googleapis.com/token"),
  GOOGLE_SEARCH_BASE_URL: HttpUrlSchema.default(
    "https://searchconsole.googleapis.com/webmasters/v3",
  ),
  GOOGLE_ADSENSE_BASE_URL: HttpUrlSchema.default("https://adsense.googleapis.com/v2"),
  SEARCH_CONSOLE_SITE_URL: z.string().min(1).optional(),
  ADSENSE_ACCOUNT_ID: z
    .string()
    .regex(/^accounts\/pub-\d+$/)
    .optional(),
  ADSENSE_ENABLED: z.enum(["true", "false"]).default("false"),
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
            format: z.enum(["html", "text"]),
          })
          .readonly(),
      )
      .min(1)
      .max(8)
      .readonly(),
  })
  .readonly();
export type SourceConfig = z.infer<typeof SourcesSchema>;
