export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
  WRITER_LOCK: DurableObjectNamespace;
  DAILY_WORKFLOW: Workflow;
  VISITORS_WORKFLOW: Workflow;
  SELF?: Fetcher;

  // Non-secret runtime vars
  SITE_URL: string;
  SITE_NAME: string;
  SITE_TAGLINE: string;
  GA4_MEASUREMENT_ID: string;
  GA4_PROPERTY_ID: string;
  GSC_PROPERTY_ID: string;
  ADSENSE_CLIENT: string;
  COUPANG_PARTNERS_ENABLED?: string;
  INDEXNOW_KEY?: string;
  NAVER_VERIFICATION: string;
  STAGING_MODE: string;

  // Automation vars
  FEED_TOPICS: string;
  GOOGLE_NEWS_FALLBACK: string;
  MAX_NEW_ARTICLES: string;
  TOPIC_PRIORITY: string;
  TOPIC_EXCLUDE: string;
  TOPIC_REQUIRE_LASTING: string;
  PUBLISH_PERIOD: string;
  MIN_ARTICLE_CHARS: string;
  IMAGE_MODEL: string;
  LLM_BASE_URL: string;
  LLM_MODEL: string;
  LLM_FALLBACK_MODEL: string;
  DEEP_RESEARCH_MODELS: string;
  LLM_TIMEOUT_MS: string;
  HTTP_TIMEOUT_MS?: string;
  LLM_STRICT_JSON: string;
  DATA_GO_KR_BASE_URL: string;
  ODCLOUD_BASE_URL: string;
  TRENDS_RSS_URL: string;
  GOOGLE_NEWS_BASE_URL: string;
  SLACK_API_URL: string;
  T3_DEFECT_WEBHOOK_ENABLED?: string;
  T3_DEFECT_WEBHOOK_COOLDOWN_SEC?: string;
  T3_DEFECT_WEBHOOK_FEED_COOLDOWN_SEC?: string;

  // Secrets (never printed)
  LLM_API_KEY?: string;
  DATA_GO_KR_SERVICE_KEY?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_CHANNEL_ID?: string;
  SLACK_THREAD_TS?: string;
  T3_DEFECT_WEBHOOK_URL?: string;
  T3_DEFECT_WEBHOOK_HMAC_SECRET?: string;
  ADMIN_TOKEN?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_OAUTH_REFRESH_TOKEN?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
}

export type CategorySlug =
  | "developer-tools"
  | "server-operation"
  | "automation"
  | "trends"
  | "entertainment"
  | "sports"
  | "economy"
  | "society"
  | "tech"
  | "life"
  | "digest";

export type OpenDataBlockName =
  | "housing-schedule"
  | "housing-scores"
  | "loan-didimdol"
  | "loan-jeonse";

export interface PostRow {
  readonly id: number;
  readonly slug: string;
  readonly post_type: "post" | "page";
  readonly status: "publish" | "draft" | "trash" | "private";
  readonly title: string;
  readonly excerpt: string;
  readonly content_html: string;
  readonly category_slug: string | null;
  readonly featured_media_id: number | null;
  readonly comment_status: string;
  readonly is_managed: number;
  readonly is_password_protected: number;
  readonly published_at: string;
  readonly modified_at: string;
}

export interface TagRow {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
}

export interface MediaSize {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly url: string;
}

export interface MediaRow {
  readonly id: number;
  readonly slug: string;
  readonly r2_key: string;
  readonly source_url: string;
  readonly mime_type: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly alt_text: string;
  readonly caption: string;
  readonly sizes_json: string | null;
  readonly created_at: string;
}

export interface ComplexIndexEntry {
  readonly name: string;
  readonly key: string;
  readonly id: string;
}

export interface OpenDataBlockRow {
  readonly name: string;
  readonly html: string;
  readonly complexes_json: string | null;
  readonly checked_at: number;
  readonly changed_at: number;
}

export interface InquiryRow {
  readonly id: number;
  readonly article_id: number | null;
  readonly author_name: string;
  readonly author_email: string;
  readonly content: string;
  readonly client_ip: string;
  readonly status: "pending" | "resolved" | "spam";
  readonly created_at: string;
}

/** Shared static assets stored under R2 `assets/` prefix (CSS, page HTML, prompts). */
export const ASSET_KEYS = {
  magazineCss: "assets/blog-magazine.css",
  promptPrefix: "assets/prompts/",
  pagePrefix: "assets/pages/",
} as const;
