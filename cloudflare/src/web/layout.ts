import type { Env } from "../types";
import { escapeHtml, escapeJsonForScript, normalizeSiteUrl, plainText } from "./escape";
import { BM_PARTNERS_BANNER, isCoupangPartnersEnabled } from "./render-article";

const EXTERNAL_FONT_STYLESHEETS = [
  "https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css",
  "https://cdn.jsdelivr.net/npm/@fontsource/noto-serif-kr@5.3.1/700.css",
] as const;

// Site icon constants ported from deploy/k3s/wordpress/blog-magazine.php.
export const BM_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#faf6ef"/><circle cx="32" cy="32" r="21" fill="none" stroke="#c4553d" stroke-opacity=".3" stroke-width="4"/><circle cx="32" cy="32" r="13" fill="#c4553d"/></svg>';

export const BM_ICON_PNG =
  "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";

export interface NavCategoryItem {
  readonly slug: string;
  readonly name: string;
  readonly count: number;
}

export interface HeadMeta {
  readonly title: string;
  readonly description?: string;
  readonly canonicalUrl?: string;
  readonly robots?: string;
  readonly ogType?: "website" | "article";
  readonly ogImage?: string;
  readonly ogImageWidth?: number;
  readonly ogImageHeight?: number;
  readonly ogImageAlt?: string;
  readonly publishedTime?: string;
  readonly modifiedTime?: string;
  readonly jsonLd?: readonly Record<string, unknown>[];
  readonly includeHeadMeta?: boolean;
  readonly rssUrl?: string;
  readonly rssTitle?: string;
}

export interface LayoutOptions {
  readonly env: Env;
  readonly cssVersion: string;
  readonly bodyClass: string;
  readonly currentPath: string;
  readonly searchQuery?: string;
  readonly navCategories: readonly NavCategoryItem[];
  readonly activeCategorySlug?: string;
  readonly activePageSlug?: string;
  readonly isHome?: boolean;
  readonly availablePages: ReadonlySet<string>;
  readonly head: HeadMeta;
  readonly mainHtml: string;
  readonly footerExtraHtml?: string;
}

export function blogPreviewTitle(title: string, postType: "post" | "page", slug: string): string {
  if (postType !== "page") {
    return title;
  }
  switch (slug) {
    case "housing-subscription-schedule":
      return `${title} | 지역별 접수일·분양가·1순위 경쟁률`;
    case "housing-subscription-score":
      return `${title} | 내 점수와 주택형별 당첨 가점 비교`;
    case "loan-calculator":
      return `${title} | 디딤돌·전세대출 금리로 월 상환액 계산`;
    default:
      return title;
  }
}

/**
 * Minimal GeneratePress structural CSS needed because Cloudflare Workers serves blog-magazine.css
 * directly without WordPress's parent generate-style.css.
 */
const GP_BASE_CSS = `*,*::before,*::after{box-sizing:border-box}
body{margin:0;-webkit-font-smoothing:antialiased}
img{max-width:100%;height:auto}
.grid-container{margin-left:auto;margin-right:auto;max-width:1200px}
.screen-reader-text{border:0;clip:rect(1px,1px,1px,1px);clip-path:inset(50%);height:1px;margin:-1px;overflow:hidden;padding:0;position:absolute;width:1px;word-wrap:normal!important}
.skip-link.screen-reader-text:focus{background:#faf6ef;clip:auto!important;clip-path:none;color:#3b2f2a;display:block;font-size:.9375rem;font-weight:700;height:auto;left:8px;padding:12px 20px;text-decoration:none;top:8px;width:auto;z-index:100000;border:2px solid #c4553d;border-radius:6px}
.main-title,.site-description{margin:0}
.main-navigation .main-nav ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;align-items:center}
.main-navigation .main-nav ul li a{display:block;text-decoration:none}
.main-navigation .menu-toggle{display:none;background:transparent;border:0;cursor:pointer;font-family:inherit;align-items:center;gap:6px}
.mobile-menu-control-wrapper{display:none}
.separate-containers .inside-article{position:relative}
.site-content{display:block}
.content-area{width:100%}
.copyright-bar{display:block}
@media(max-width:768px){
.main-navigation .menu-toggle{display:inline-flex}
.main-navigation .main-nav{display:none}
.main-navigation.toggled .main-nav{display:block}
.main-navigation.toggled .main-nav ul{flex-direction:column;align-items:stretch}
}`;

export function buildBreadcrumbs(
  trail: ReadonlyArray<readonly [string, string]>,
): Record<string, unknown> {
  return {
    "@type": "BreadcrumbList",
    itemListElement: trail.map(([name, url], idx) => ({
      "@type": "ListItem",
      position: idx + 1,
      name,
      item: url,
    })),
  };
}

export function renderLayout(options: LayoutOptions): string {
  const { env, head } = options;
  const siteUrl = normalizeSiteUrl(env.SITE_URL);
  const homeUrl = `${siteUrl}/`;
  const siteName = env.SITE_NAME || "오늘의 온도";
  const tagline = env.SITE_TAGLINE || "청약 일정과 대출 금리, 생활경제 소식을 정리합니다";
  const includeMeta = head.includeHeadMeta !== false;
  const description = head.description ?? "";
  const titlePlain = plainText(head.title);
  const ogImage =
    head.ogImage && head.ogImage !== "" ? head.ogImage : `${siteUrl}/apple-touch-icon.png`;
  const ogImageAlt = head.ogImageAlt && head.ogImageAlt !== "" ? head.ogImageAlt : titlePlain;
  const twitterCard = head.ogImage && head.ogImage !== "" ? "summary_large_image" : "summary";

  const headParts: string[] = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(titlePlain)}</title>`,
  ];

  if (env.NAVER_VERIFICATION) {
    headParts.push(
      `<meta name="naver-site-verification" content="${escapeHtml(env.NAVER_VERIFICATION)}">`,
    );
  }
  if (head.robots) {
    headParts.push(`<meta name="robots" content="${escapeHtml(head.robots)}">`);
  }

  headParts.push(
    `<link rel="icon" href="${escapeHtml(`${siteUrl}/favicon.svg`)}" type="image/svg+xml">`,
    `<link rel="apple-touch-icon" href="${escapeHtml(`${siteUrl}/apple-touch-icon.png`)}">`,
    '<meta name="theme-color" content="#faf6ef">',
    '<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin="anonymous">',
    ...EXTERNAL_FONT_STYLESHEETS.flatMap((href) => [
      `<link rel="preload" as="style" href="${href}" crossorigin="anonymous" onload="this.onload=null;this.rel='stylesheet'">`,
      `<noscript><link rel="stylesheet" href="${href}" crossorigin="anonymous"></noscript>`,
    ]),
    `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(siteName)} &raquo; 피드" href="${escapeHtml(`${siteUrl}/feed/`)}">`,
  );

  if (head.rssUrl && head.rssTitle) {
    headParts.push(
      `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(head.rssTitle)}" href="${escapeHtml(head.rssUrl)}">`,
    );
  }

  headParts.push(`<style id="gp-base-css">${GP_BASE_CSS}</style>`);
  headParts.push(
    `<link rel="stylesheet" id="blog-magazine-css" href="/wp-content/mu-plugins/blog-magazine.css?ver=${escapeHtml(options.cssVersion)}">`,
  );

  if (includeMeta) {
    if (description) {
      headParts.push(`<meta name="description" content="${escapeHtml(description)}">`);
    }
    if (head.canonicalUrl) {
      headParts.push(`<link rel="canonical" href="${escapeHtml(head.canonicalUrl)}">`);
    }
    const ogProps: ReadonlyArray<readonly [string, string]> = [
      ["og:locale", "ko_KR"],
      ["og:site_name", siteName],
      ["og:type", head.ogType ?? "website"],
      ["og:title", titlePlain],
      ["og:url", head.canonicalUrl ?? `${siteUrl}${options.currentPath}`],
      ["og:description", description],
      ["og:image", ogImage],
      ["og:image:width", head.ogImageWidth ? String(head.ogImageWidth) : ""],
      ["og:image:height", head.ogImageHeight ? String(head.ogImageHeight) : ""],
      ["og:image:alt", ogImageAlt],
      ["article:published_time", head.publishedTime ?? ""],
      ["article:modified_time", head.modifiedTime ?? ""],
    ];
    for (const [prop, content] of ogProps) {
      if (content) {
        headParts.push(`<meta property="${escapeHtml(prop)}" content="${escapeHtml(content)}">`);
      }
    }
    headParts.push(`<meta name="twitter:card" content="${twitterCard}">`);
    headParts.push(`<meta name="twitter:title" content="${escapeHtml(titlePlain)}">`);
    if (description) {
      headParts.push(`<meta name="twitter:description" content="${escapeHtml(description)}">`);
    }
    headParts.push(`<meta name="twitter:image" content="${escapeHtml(ogImage)}">`);
    headParts.push(`<meta name="twitter:image:alt" content="${escapeHtml(ogImageAlt)}">`);
    if (head.jsonLd && head.jsonLd.length > 0) {
      const schema = { "@context": "https://schema.org", "@graph": head.jsonLd };
      headParts.push(`<script type="application/ld+json">${escapeJsonForScript(schema)}</script>`);
    }
  }

  // GA4 gtag.js (skipped when measurement ID is empty)
  if (env.GA4_MEASUREMENT_ID) {
    const id = encodeURIComponent(env.GA4_MEASUREMENT_ID);
    const idJson = escapeJsonForScript(env.GA4_MEASUREMENT_ID);
    headParts.push(
      `<script async src="https://www.googletagmanager.com/gtag/js?id=${escapeHtml(id)}"></script>`,
      `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag("js",new Date());gtag("config",${idJson});</script>`,
    );
  }

  // AdSense loader (skipped when client is empty)
  if (env.ADSENSE_CLIENT) {
    const client = encodeURIComponent(env.ADSENSE_CLIENT);
    headParts.push(
      `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${escapeHtml(client)}" crossorigin="anonymous"></script>`,
    );
  }

  // Header nav items: 홈 + indexed/listed categories by post count + tools + 구독
  const navItems: string[] = [];
  navItems.push(
    `<li class="menu-item${options.isHome ? " current-menu-item" : ""}"><a href="${escapeHtml(homeUrl)}"${options.isHome ? ' aria-current="page"' : ""}>홈</a></li>`,
  );
  for (const cat of options.navCategories) {
    const current = options.activeCategorySlug === cat.slug;
    navItems.push(
      `<li class="menu-item${current ? " current-menu-item" : ""}"><a href="${escapeHtml(`${siteUrl}/category/${cat.slug}/`)}"${current ? ' aria-current="page"' : ""}>${escapeHtml(cat.name)}</a></li>`,
    );
  }
  const navPages: ReadonlyArray<readonly [string, string]> = [
    ["housing-subscription-schedule", "아파트 청약 일정"],
    ["housing-subscription-score", "청약 가점 계산기"],
    ["loan-calculator", "대출 이자 계산기"],
    ["subscribe", "구독"],
  ];
  for (const [slug, label] of navPages) {
    if (!options.availablePages.has(slug)) continue;
    const current = options.activePageSlug === slug;
    navItems.push(
      `<li class="menu-item${current ? " current-menu-item" : ""}"><a href="${escapeHtml(`${siteUrl}/${slug}/`)}"${current ? ' aria-current="page"' : ""}>${escapeHtml(label)}</a></li>`,
    );
  }

  // Footer columns
  const footerCatItems = options.navCategories
    .map(
      (c) =>
        `<li class="cat-item"><a href="${escapeHtml(`${siteUrl}/category/${c.slug}/`)}">${escapeHtml(c.name)}</a></li>`,
    )
    .join("");
  const footerCatCol = footerCatItems
    ? `<nav class="bm-footer__col" aria-label="카테고리"><p class="bm-footer__head">카테고리</p><ul>${footerCatItems}</ul></nav>`
    : "";

  const footerToolItems: string[] = [];
  for (const [slug, label] of navPages.slice(0, 3)) {
    if (options.availablePages.has(slug)) {
      footerToolItems.push(
        `<li><a href="${escapeHtml(`${siteUrl}/${slug}/`)}">${escapeHtml(label)}</a></li>`,
      );
    }
  }
  const footerToolCol =
    footerToolItems.length > 0
      ? `<nav class="bm-footer__col" aria-label="청약·대출 도구"><p class="bm-footer__head">청약·대출 도구</p><ul>${footerToolItems.join("")}</ul></nav>`
      : "";

  const subscribeLink = options.availablePages.has("subscribe")
    ? `<li><a href="${escapeHtml(`${siteUrl}/subscribe/`)}">구독 방법</a></li>`
    : "";

  const footerInfoItems: string[] = [];
  const infoPages: ReadonlyArray<readonly [string, string]> = [
    ["about", "소개"],
    ["contact", "문의"],
    ["privacy-policy", "개인정보처리방침"],
  ];
  for (const [slug, label] of infoPages) {
    if (options.availablePages.has(slug)) {
      footerInfoItems.push(
        `<li><a href="${escapeHtml(`${siteUrl}/${slug}/`)}">${escapeHtml(label)}</a></li>`,
      );
    }
  }
  const footerInfoCol =
    footerInfoItems.length > 0
      ? `<nav class="bm-footer__col" aria-label="사이트 정보"><p class="bm-footer__head">사이트 정보</p><ul>${footerInfoItems.join("")}</ul></nav>`
      : "";

  const currentYear = new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCFullYear();
  const searchVal = options.searchQuery ?? "";

  const searchForm = `<form role="search" method="get" class="search-form" action="${escapeHtml(homeUrl)}">
<label><span class="screen-reader-text">검색어</span><input type="search" class="search-field" placeholder="검색 &hellip;" value="${escapeHtml(searchVal)}" name="s" title="검색어"></label>
<button type="submit" class="search-submit" aria-label="검색"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg></button>
</form>`;

  const navScript = `<script>(function(){var n=document.getElementById("site-navigation");if(!n)return;var b=n.querySelector(".menu-toggle");if(!b)return;b.addEventListener("click",function(){var o=n.classList.toggle("toggled");b.setAttribute("aria-expanded",String(o));});})();</script>`;
  const mainHtml = isCoupangPartnersEnabled(env)
    ? options.mainHtml
    : options.mainHtml.replaceAll(`${BM_PARTNERS_BANNER}\n`, "").replaceAll(BM_PARTNERS_BANNER, "");

  return `<!DOCTYPE html>
<html lang="ko-KR">
<head>
${headParts.join("\n")}
</head>
<body class="${escapeHtml(options.bodyClass)}">
<a class="screen-reader-text skip-link" href="#content" title="콘텐츠로 바로가기">콘텐츠로 바로가기</a>
<header class="site-header" id="masthead">
<div class="inside-header grid-container">
<div class="site-branding">
<p class="main-title"><a href="${escapeHtml(homeUrl)}" rel="home">${escapeHtml(siteName)}</a></p>
<p class="site-description">${escapeHtml(tagline)}</p>
</div>
${searchForm}
</div>
</header>
<nav class="main-navigation" id="site-navigation" aria-label="메인 메뉴">
<div class="inside-navigation grid-container">
<button class="menu-toggle" aria-controls="primary-menu" aria-expanded="false" type="button"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M4 7h16M4 12h16M4 17h16"/></svg><span>메뉴</span></button>
<div id="primary-menu" class="main-nav">
<ul id="menu-main" class="menu sf-menu">${navItems.join("")}</ul>
</div>
</div>
</nav>
<div class="site grid-container container hfeed" id="page">
<div class="site-content" id="content">
<div class="content-area" id="primary">
<main class="site-main" id="main">
${mainHtml}
</main>
</div>
</div>
</div>
<div class="site-footer">
<footer class="site-info" aria-label="사이트">
<div class="inside-site-info grid-container">
<div class="bm-footer">
<div class="bm-footer__brand"><p class="bm-footer__name">${escapeHtml(siteName)}</p><p>${escapeHtml(tagline)}</p></div>
${footerCatCol}
${footerToolCol}
<nav class="bm-footer__col" aria-label="구독"><p class="bm-footer__head">구독</p><ul><li><a href="${escapeHtml(`${siteUrl}/feed/`)}">RSS 피드</a></li>${subscribeLink}</ul></nav>
${footerInfoCol}
</div>
<div class="copyright-bar"><span class="copyright">&copy; ${currentYear} ${escapeHtml(siteName)}</span></div>
</div>
</footer>
</div>
${navScript}
${options.footerExtraHtml ?? ""}
</body>
</html>`;
}
