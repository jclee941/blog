import type { CategorySlug } from "../types";

export interface CategoryMeta {
  readonly name: string;
  readonly description: string;
  readonly indexed: boolean;
  readonly listed: boolean;
}

/** A tag archive with at least this many indexable posts is a topic hub; thinner ones stay noindex. */
export const BLOG_HUB_MIN_POSTS = 5;

/**
 * Single category registry ported from deploy/k3s/wordpress/blog-hardening.php.
 * - indexed: false keeps posts and archives out of search engines, home/search feeds and sitemaps.
 * - listed: false hides categories from navigation and taxonomy sitemaps.
 */
export const BLOG_CATEGORIES: Readonly<Record<CategorySlug, CategoryMeta>> = {
  "developer-tools": {
    name: "개발 도구",
    description: "",
    indexed: true,
    listed: true,
  },
  "server-operation": {
    name: "서버 운영",
    description: "",
    indexed: true,
    listed: true,
  },
  automation: {
    name: "작업 자동화",
    description: "",
    indexed: true,
    listed: false,
  },
  trends: {
    name: "트렌드",
    description: "",
    indexed: false,
    listed: false,
  },
  entertainment: {
    name: "연예",
    description: "화제가 된 방송, 영화, 음악과 연예계 소식을 배경부터 차분하게 정리합니다.",
    indexed: false,
    listed: false,
  },
  sports: {
    name: "스포츠",
    description: "경기 결과와 이적, 대회 소식을 맥락과 함께 알기 쉽게 정리합니다.",
    indexed: false,
    listed: false,
  },
  economy: {
    name: "경제",
    description:
      "주택 청약·분양과 대출 금리, 부동산 세금, 물가와 생활금융 변화를 실용 정보 중심으로 정리합니다.",
    indexed: true,
    listed: true,
  },
  society: {
    name: "사회",
    description:
      "연금·정년·근로 기준과 복지 지원금 등 생활에 직접 닿는 제도 변화를 공식 자료와 함께 정리합니다.",
    indexed: true,
    listed: true,
  },
  tech: {
    name: "IT·과학",
    description: "새로운 기술과 서비스, 과학 연구 소식을 어렵지 않게 풀어 정리합니다.",
    indexed: false,
    listed: false,
  },
  life: {
    name: "생활·문화",
    description: "날씨, 여행, 음식, 문화 행사처럼 일상과 맞닿은 이야기를 정리합니다.",
    indexed: false,
    listed: false,
  },
  digest: {
    name: "하루 정리",
    description: "하루 동안 올라온 글을 저녁마다 한 편으로 묶어 정리합니다.",
    indexed: false,
    listed: false,
  },
};

/**
 * Public static and tool pages allow-listed for edge caching.
 * /contact/ and any ad-hoc page stay out of the edge cache.
 */
export const BLOG_CACHEABLE_PAGES: readonly string[] = [
  "about",
  "subscribe",
  "housing-subscription-schedule",
  "loan-calculator",
  "housing-subscription-score",
  "privacy-policy",
];

const CATEGORY_ENTRIES: ReadonlyArray<readonly [CategorySlug, CategoryMeta]> = Object.keys(
  BLOG_CATEGORIES,
)
  .filter(isCategorySlug)
  .map((slug) => [slug, BLOG_CATEGORIES[slug]]);

export function isCategorySlug(slug: string): slug is CategorySlug {
  return Object.hasOwn(BLOG_CATEGORIES, slug);
}

export function getCategoryMeta(slug: string | null | undefined): CategoryMeta | null {
  if (!slug || !isCategorySlug(slug)) {
    return null;
  }
  return BLOG_CATEGORIES[slug];
}

export function unindexedCategories(): CategorySlug[] {
  return CATEGORY_ENTRIES.filter(([, meta]) => !meta.indexed).map(([slug]) => slug);
}

export function unlistedCategories(): CategorySlug[] {
  return CATEGORY_ENTRIES.filter(([, meta]) => !meta.listed).map(([slug]) => slug);
}

export function isUnindexedCategory(slug: string | null | undefined): boolean {
  const meta = getCategoryMeta(slug);
  return meta !== null && !meta.indexed;
}
