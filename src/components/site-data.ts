import { z } from "zod";
import { loadBuildArticles } from "../core/releases";
import type { Article } from "../core/schema";

export type CategorySlug = Article["category"];

export type CategoryMeta = {
  readonly slug: CategorySlug;
  readonly label: string;
  readonly summary: string;
  readonly scope: string;
};

export const SITE_META = {
  title: "JCLEE 기술 저널",
  subtitle: "개발 도구 · 서버 운영 · 작업 자동화 기술 기록",
  description:
    "공식 기술 문서와 릴리스 노트를 근거로 개발 도구, 리눅스 및 쿠버네티스 서버 운영, 작업 자동화 구성을 검증하고 기록하는 한국어 기술 간행물입니다.",
  language: "ko-KR",
} as const;

const CATEGORY_MAP: Readonly<Record<CategorySlug, CategoryMeta>> = {
  "developer-tools": {
    slug: "developer-tools",
    label: "개발 도구",
    summary: "런타임, 컴파일러, 정적 분석기, 패키지 매니저의 공식 변경사항과 동작 계약",
    scope: "Bun, TypeScript, OXC, 빌드 파이프라인 및 로컬 개발 환경 검증",
  },
  "server-operation": {
    slug: "server-operation",
    label: "서버 운영",
    summary: "리눅스 커널, k3s 클러스터, 스토리지 내구성, 네트워크 및 보안 운영 기준",
    scope: "단일 노드 k3s, SQLite WAL 내구성, 백업 복구 및 관측성 구성",
  },
  automation: {
    slug: "automation",
    label: "작업 자동화",
    summary: "배치 스케줄링, 멱등성 작업 상태 관리, 배포 자동화 및 릴리스 원자성",
    scope: "일일 수집 파이프라인, 릴리스 포인터 스위치, 실패 복구 및 검증 게이트",
  },
};

export const CATEGORIES: readonly CategoryMeta[] = [
  CATEGORY_MAP["developer-tools"],
  CATEGORY_MAP["server-operation"],
  CATEGORY_MAP.automation,
] as const;

export function getCategoryMeta(slug: CategorySlug): CategoryMeta {
  switch (slug) {
    case "developer-tools":
      return CATEGORY_MAP["developer-tools"];
    case "server-operation":
      return CATEGORY_MAP["server-operation"];
    case "automation":
      return CATEGORY_MAP.automation;
    default:
      return assertNever(slug);
  }
}

export function getSiteOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env["SITE_URL"]?.trim();
  if (!raw) return "https://blog.jclee.me";
  try {
    const parsed = new URL(raw);
    return parsed.origin;
  } catch {
    return "https://blog.jclee.me";
  }
}

export function canonicalUrl(
  pathname: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const origin = getSiteOrigin(env);
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return new URL(normalized, origin).toString();
}

export function getSortedArticles(path?: string): readonly Article[] {
  const articles = [...loadBuildArticles(path)];
  return articles.sort(
    (left, right) =>
      Date.parse(right.publishedAt) - Date.parse(left.publishedAt) ||
      left.id.localeCompare(right.id),
  );
}

export function formatKoreanDate(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}년 ${month}월 ${day}일`;
}

export function formatIsoDateTime(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp;
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const AdSenseIdSchema = z.string().regex(/^ca-pub-\d{10,20}$/);

export type AdSenseConfig =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly publisherId: string };

export function resolvePublisherId(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const parsed = AdSenseIdSchema.safeParse(env["ADSENSE_PUBLISHER_ID"]?.trim() ?? "");
  return parsed.success ? parsed.data : null;
}

export function resolveAdSenseConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AdSenseConfig {
  const publisherId = resolvePublisherId(env);
  if (env["ADSENSE_ENABLED"]?.trim().toLowerCase() !== "true" || publisherId === null) {
    return { enabled: false };
  }
  return { enabled: true, publisherId };
}

/** ads.txt body, or null when no valid publisher ID is configured (the route then emits no file). */
export function resolveAdsTxt(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const publisherId = resolvePublisherId(env);
  return publisherId === null
    ? null
    : `google.com, ${publisherId.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0\n`;
}

const SiteVerificationSchema = z.string().regex(/^[A-Za-z0-9_-]{10,100}$/);

export function resolveSiteVerification(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const parsed = SiteVerificationSchema.safeParse(env["GOOGLE_SITE_VERIFICATION"]?.trim() ?? "");
  return parsed.success ? parsed.data : null;
}

export type JsonLd = Readonly<Record<string, unknown>>;

/** JSON for an inline ld+json script; "<" is escaped so content cannot close the tag. */
export function serializeJsonLd(data: JsonLd): string {
  return JSON.stringify(data).replaceAll("<", "\\u003c");
}

const SITE_ORGANIZATION = { "@type": "Organization", name: SITE_META.title } as const;

export function websiteJsonLd(): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE_META.title,
    description: SITE_META.description,
    url: canonicalUrl("/"),
    inLanguage: "ko",
  };
}

export function blogPostingJsonLd(article: Article): JsonLd {
  const url = canonicalUrl(`/articles/${article.slug}/`);
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: article.title,
    description: article.description,
    datePublished: article.publishedAt,
    dateModified: article.updatedAt,
    inLanguage: "ko",
    url,
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
    author: SITE_ORGANIZATION,
    publisher: SITE_ORGANIZATION,
    citation: article.sources.map((source) => source.url),
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled category variant: ${String(value)}`);
}
