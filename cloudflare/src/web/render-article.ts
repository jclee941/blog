import type { Env, MediaRow, MediaSize, OpenDataBlockRow, PostRow, TagRow } from "../types";
import { BLOG_HUB_MIN_POSTS, getCategoryMeta, isUnindexedCategory } from "./categories";
import {
  crc32,
  encodeSlugPath,
  escapeHtml,
  formatKstDate,
  formatKstDateTime,
  formatKstTime,
  kstMondayOfWeek,
  normalizeSiteUrl,
  parseTimestampMs,
  plainText,
  safeHttpUrl,
  stripTags,
  toKstParts,
  toW3c,
  truncateWidth,
} from "./escape";
import { blogFinanceIntent } from "./intent";
import { blogArticleScheduleNotices, parseHtmlAttrs } from "./tools";

export const BM_COVER_PALETTES = 6;
export const BM_COVER_ARTS = 3;

export const BM_SIZES_CARD =
  "(max-width: 640px) calc(100vw - 32px), (max-width: 1024px) calc(50vw - 28px), 368px";
export const BM_SIZES_LEAD = "(max-width: 1024px) calc(100vw - 48px), 672px";
export const BM_SIZES_POST = "(max-width: 768px) calc(100vw - 32px), 720px";

export const BM_SOURCE_PUBLISHERS: Readonly<Record<string, string>> = {
  "it.chosun.com": "IT조선",
  "health.chosun.com": "헬스조선",
  "biz.chosun.com": "조선비즈",
  "chosun.com": "조선일보",
  "yna.co.kr": "연합뉴스",
  "newsis.com": "뉴시스",
  "hani.co.kr": "한겨레",
  "sports.khan.co.kr": "스포츠경향",
  "einfomax.co.kr": "연합인포맥스",
  "kbs.co.kr": "KBS",
  "gukjenews.com": "국제뉴스",
  "kyeonggi.com": "경기일보",
  "news1.kr": "뉴스1",
  "newspim.com": "뉴스핌",
  "joongang.co.kr": "중앙일보",
  "seoul.co.kr": "서울신문",
  "kmib.co.kr": "국민일보",
  "munhwa.com": "문화일보",
  "hankyung.com": "한국경제",
  "donga.com": "동아일보",
  "khan.co.kr": "경향신문",
  "mk.co.kr": "매일경제",
  "mt.co.kr": "머니투데이",
  "sedaily.com": "서울경제",
  "asiae.co.kr": "아시아경제",
  "fnnews.com": "파이낸셜뉴스",
  "segye.com": "세계일보",
  "heraldcorp.com": "헤럴드경제",
  "ohmynews.com": "오마이뉴스",
  "pressian.com": "프레시안",
  "jtbc.co.kr": "JTBC",
  "sbs.co.kr": "SBS",
  "etnews.com": "전자신문",
  "zdnet.co.kr": "ZDNet Korea",
  "bloter.net": "블로터",
  "kormedi.com": "코메디닷컴",
  "sportalkorea.com": "스포탈코리아",
  "mohw.go.kr": "보건복지부",
  "korea.kr": "정책브리핑",
};

const COVER_ARTS: readonly string[] = [
  '<circle cx="320" cy="40" r="60"/><circle cx="320" cy="40" r="110"/><circle cx="320" cy="40" r="160"/><circle cx="320" cy="40" r="210"/>',
  '<path d="M-20 200 L120 -20 M30 220 L170 0 M80 240 L220 20 M130 260 L270 40 M180 280 L320 60 M230 300 L370 80 M280 320 L420 100"/>',
  '<path d="M0 40 H400 M0 80 H400 M0 120 H400 M0 160 H400 M60 0 V250 M120 0 V250 M180 0 V250 M240 0 V250 M300 0 V250 M360 0 V250"/>',
];

export function postPermalink(siteUrl: string, slug: string): string {
  return `${normalizeSiteUrl(siteUrl)}/${encodeSlugPath(slug)}/`;
}

function toMediaSizeEntry(item: unknown): MediaSize | null {
  if (
    typeof item === "object" &&
    item !== null &&
    "url" in item &&
    "width" in item &&
    "height" in item &&
    typeof item.url === "string" &&
    typeof item.width === "number" &&
    typeof item.height === "number"
  ) {
    return {
      file: "file" in item && typeof item.file === "string" ? item.file : "",
      url: item.url,
      width: item.width,
      height: item.height,
    };
  }
  return null;
}

function parseMediaSizes(raw: string | null): MediaSize[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const items: unknown[] = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null
        ? Object.values(parsed)
        : [];
    const result: MediaSize[] = [];
    for (const item of items) {
      const entry = toMediaSizeEntry(item);
      if (entry) {
        result.push(entry);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function buildMediaSrcset(media: MediaRow): string {
  const entries = new Map<number, string>();
  if (media.width && media.width > 0 && media.source_url) {
    entries.set(media.width, media.source_url);
  }
  for (const s of parseMediaSizes(media.sizes_json)) {
    if (s.width > 0 && s.url) {
      entries.set(s.width, s.url);
    }
  }
  if (entries.size < 2) {
    return "";
  }
  return Array.from(entries.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([w, url]) => `${url} ${w}w`)
    .join(", ");
}

function bmCoverKeyword(title: string): string {
  const cleaned = plainText(title).trim();
  const head = cleaned.split(/[,，、:：·|]/u)[0] ?? cleaned;
  const words = head.trim().split(/\s+/u).filter(Boolean);
  return truncateWidth(words.slice(0, 3).join(" "), 32, "…");
}

function bmCoverArt(variant: number): string {
  const art =
    COVER_ARTS[((variant % COVER_ARTS.length) + COVER_ARTS.length) % COVER_ARTS.length] ?? "";
  return `<svg class="bm-cover__art" viewBox="0 0 400 250" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false">${art}</svg>`;
}

export function bmCover(
  post: PostRow,
  siteUrl: string,
  media: MediaRow | null | undefined,
  linked: boolean,
  sizes: string,
  lcp = false,
): string {
  const hash = crc32(post.slug !== "" ? post.slug : String(post.id));
  const palette = hash % BM_COVER_PALETTES;
  const hasPhoto = media !== null && media !== undefined && media.source_url !== "";
  let inner = "";
  let cls = "";

  if (hasPhoto && media) {
    const alt = linked
      ? ""
      : media.alt_text.trim() !== ""
        ? media.alt_text.trim()
        : plainText(post.title);
    const srcset = buildMediaSrcset(media);
    const attrs: string[] = [
      `src="${escapeHtml(media.source_url)}"`,
      `alt="${escapeHtml(alt)}"`,
      'decoding="async"',
      `loading="${lcp ? "eager" : "lazy"}"`,
      `sizes="${escapeHtml(sizes)}"`,
    ];
    if (lcp) attrs.push('fetchpriority="high"');
    if (media.width && media.width > 0) attrs.push(`width="${media.width}"`);
    if (media.height && media.height > 0) attrs.push(`height="${media.height}"`);
    if (srcset) attrs.push(`srcset="${escapeHtml(srcset)}"`);
    inner = `<img ${attrs.join(" ")}>`;
    cls = "bm-cover bm-cover--photo";

    if (!linked && post.is_password_protected === 0) {
      const caption = stripTags(media.caption).trim();
      if (caption !== "") {
        return `<figure class="bm-cover-figure"><div class="${cls}">${inner}</div><figcaption>${escapeHtml(caption)}</figcaption></figure>`;
      }
    }
  } else {
    const catMeta = getCategoryMeta(post.category_slug);
    const label = catMeta ? `<span class="bm-cover__cat">${escapeHtml(catMeta.name)}</span>` : "";
    const artVariant = Math.floor(hash / BM_COVER_PALETTES) % BM_COVER_ARTS;
    inner = `${bmCoverArt(artVariant)}${label}<span class="bm-cover__kw">${escapeHtml(bmCoverKeyword(post.title))}</span>`;
    cls = `bm-cover bm-cover--${palette}`;
  }

  if (linked) {
    return `<a class="${cls}" href="${escapeHtml(postPermalink(siteUrl, post.slug))}" tabindex="-1" aria-hidden="true">${inner}</a>`;
  }
  return `<div class="${cls}"${hasPhoto ? "" : ' aria-hidden="true"'}>${inner}</div>`;
}

export function renderReadTime(post: PostRow, nowMs: number = Date.now()): string {
  const bodyBeforeSources = post.content_html.split(/<h2\b[^>]*>\s*참고 자료\s*<\/h2>/u)[0] ?? "";
  const chars = stripTags(bodyBeforeSources).replace(/\s+/gu, "").length;
  const minutes = Math.max(1, Math.ceil(chars / 500));

  const pubMs = parseTimestampMs(post.published_at);
  const modMs = parseTimestampMs(post.modified_at);
  const currentYear = toKstParts(nowMs).year;
  const formatStamp = (ms: number): string =>
    formatKstDateTime(ms, toKstParts(ms).year !== currentYear);

  let times = `<time class="bm-published" datetime="${escapeHtml(toW3c(pubMs))}">${escapeHtml(formatStamp(pubMs))} 입력</time>`;
  if (Number.isFinite(modMs) && Number.isFinite(pubMs) && (modMs - pubMs) / 1000 >= 600) {
    const sameDay = toKstParts(pubMs).isoDate === toKstParts(modMs).isoDate;
    const modLabel =
      sameDay && toKstParts(modMs).year === currentYear ? formatKstTime(modMs) : formatStamp(modMs);
    times += ` · <time class="bm-updated" datetime="${escapeHtml(toW3c(modMs))}">${escapeHtml(modLabel)} 수정</time>`;
  }
  return `<p class="bm-readtime">${times} · 읽는 시간 약 ${minutes}분</p>`;
}

export function bmSourcePublisher(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !parsed.hostname ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return "";
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  let domain = host;
  while (domain.includes(".")) {
    const known = BM_SOURCE_PUBLISHERS[domain];
    if (known) {
      return known;
    }
    const dot = domain.indexOf(".");
    domain = domain.slice(dot + 1);
  }
  return host;
}

export function bmArticleSources(content: string, postUrl = ""): string {
  const pattern = /<h2>참고 자료<\/h2>\s*<ul>([\s\S]*?)<\/ul>/u;
  const match = pattern.exec(content);
  if (!match) {
    return content;
  }
  const listHtml = match[1] ?? "";
  const sources: string[] = [];
  const itemsHtml = listHtml.replace(
    /<li>\s*(<a\b[^>]*>)([\s\S]*?)<\/a>\s*<\/li>/gu,
    (full, aOpen: string, aInner: string) => {
      const attrs = parseHtmlAttrs(aOpen);
      const url = attrs["href"] ?? "";
      const publisher = url ? bmSourcePublisher(url) : "";
      if (!publisher) {
        return full;
      }
      sources.push(publisher);
      return `<li>${aOpen}<strong>${escapeHtml(publisher)}</strong> · ${aInner}</a></li>`;
    },
  );
  const replacement = `<h2 id="bm-article-sources" class="bm-sources__title">참고 자료</h2><ul class="bm-sources">${itemsHtml}</ul>`;
  let updated =
    content.slice(0, match.index) + replacement + content.slice(match.index + match[0].length);
  const linkCount = [...listHtml.matchAll(/<a\b[^>]*>/gi)].length;
  if (sources.length === 1 && linkCount === 1) {
    const singlePub = sources[0] ?? "";
    updated =
      `<p class="bm-source-note">${escapeHtml(singlePub)} 원문 한 건을 바탕으로 정리했습니다. 수치의 기준과 전망의 전제는 <a href="${escapeHtml(`${postUrl}#bm-article-sources`)}">참고 자료</a>에서 확인하세요.</p>` +
      updated;
  }
  return updated;
}

export function bmToc(content: string): string {
  const items: string[] = [];
  const withIds = content.replace(
    /<h2\b([^>]*)>([\s\S]*?)<\/h2>/gu,
    (full, attrs: string, inner: string) => {
      const label = stripTags(inner).trim();
      if (label === "참고 자료" || /\bid=/.test(attrs)) {
        return full;
      }
      const id = `section-${items.length + 1}`;
      items.push(`<li><a href="#${id}">${escapeHtml(label)}</a></li>`);
      return `<h2 id="${id}"${attrs}>${inner}</h2>`;
    },
  );
  if (items.length < 4) {
    return withIds;
  }
  const toc = `<nav class="bm-toc" aria-labelledby="bm-toc-title"><p class="bm-toc__title" id="bm-toc-title">이 글의 구성</p><ol>${items.join("")}</ol></nav>`;
  const anchor = /<div class="bm-keypoints"[\s\S]*?<\/div>|<p\b[\s\S]*?<\/p>/u.exec(withIds);
  if (!anchor) {
    return withIds;
  }
  const pos = anchor.index + anchor[0].length;
  return withIds.slice(0, pos) + toc + withIds.slice(pos);
}

export function enrichContentImages(
  content: string,
  siteUrl: string,
  mediaByUrl: ReadonlyMap<string, MediaRow>,
): string {
  const baseUrl = normalizeSiteUrl(siteUrl);
  const uploadPrefix = `${baseUrl}/wp-content/uploads/`;
  return content.replace(
    /<img\b([^>]*?)\bsrc="([^"]+)"([^>]*)>/gi,
    (full, before: string, src: string, after: string) => {
      const isLocal = src.startsWith(uploadPrefix) || src.startsWith("/wp-content/uploads/");
      if (!isLocal) return full;
      const attrs = before + after;
      const lookupKey = src.startsWith("/") ? `${baseUrl}${src}` : src;
      const media = mediaByUrl.get(lookupKey) ?? mediaByUrl.get(src);
      if (!media) return full;
      let extra = "";
      if (!/\bwidth=/.test(attrs) && media.width && media.height) {
        extra += ` width="${media.width}" height="${media.height}"`;
      }
      if (!/\bsrcset=/.test(attrs)) {
        const srcset = buildMediaSrcset(media);
        if (srcset) {
          extra += ` srcset="${escapeHtml(srcset)}" sizes="${escapeHtml(BM_SIZES_POST)}"`;
        }
      }
      if (!extra) return full;
      return `<img${extra}${before.trimEnd()} src="${src}"${after}>`;
    },
  );
}

export function bmArticleTool(subject: string): readonly [string, string, string] | null {
  switch (blogFinanceIntent(subject)) {
    case "score":
      return [
        "housing-subscription-score",
        "article_tool_score_click",
        "내 청약 가점 계산하고 최근 당첨 가점과 비교하기",
      ];
    case "schedule":
      return [
        "housing-subscription-schedule",
        "article_tool_schedule_click",
        "이번 주 아파트 청약 일정과 모집공고 보기",
      ];
    case "loan":
      return ["loan-calculator", "article_tool_loan_click", "대출 금리로 월 상환액 계산하기"];
    case null:
      return null;
    default:
      return null;
  }
}

export function applyArticleToolCta(
  content: string,
  post: PostRow,
  siteUrl: string,
  availablePages: ReadonlySet<string>,
  scheduleBlock: OpenDataBlockRow | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (post.is_password_protected === 1 || isUnindexedCategory(post.category_slug)) {
    return content;
  }
  const subject = plainText(`${post.title}. ${post.excerpt}`);
  const tool = bmArticleTool(subject);
  if (!tool) {
    return content;
  }
  const [slug, event, label] = tool;
  if (!availablePages.has(slug)) {
    return content;
  }
  const choices =
    slug === "housing-subscription-schedule"
      ? blogArticleScheduleNotices(subject, scheduleBlock, nowMs)
      : [];
  const url = `${normalizeSiteUrl(siteUrl)}/${slug}/`;
  const effectiveChoices: ReadonlyArray<readonly [string, string]> =
    choices.length > 0 ? choices : [["", label]];
  const links = effectiveChoices.map(
    ([fragment, text]) =>
      `<a data-blog-tool="${escapeHtml(slug)}" data-blog-event="${escapeHtml(event)}" href="${escapeHtml(`${url}${fragment}`)}">${escapeHtml(text)}</a>`,
  );
  const monday = kstMondayOfWeek(nowMs);
  const postDateIso = toKstParts(post.published_at).isoDate;
  const earlier =
    slug === "housing-subscription-schedule" && choices.length === 0 && postDateIso < monday;
  const heading = earlier
    ? `${formatKstDate(post.published_at)}에 작성한 글입니다`
    : "함께 확인하기";
  const body =
    links.length === 1 ? `<p>${links[0]}</p>` : `<ul><li>${links.join("</li><li>")}</li></ul>`;
  const cta = `<aside class="bm-tool-cta" aria-label="관련 도구"><p class="bm-tool-cta__label">${escapeHtml(heading)}</p>${body}</aside>`;
  if (earlier) {
    return cta + content;
  }
  const refMatch = /<h2\b[^>]*>\s*참고 자료\s*<\/h2>/u.exec(content);
  if (refMatch) {
    return content.slice(0, refMatch.index) + cta + content.slice(refMatch.index);
  }
  return content + cta;
}

// --- Follow-up articles (ported from blog-followup.php) ------------------------------------------

export interface FollowupPost {
  readonly post: PostRow;
  readonly tags: readonly TagRow[];
}

interface FollowupSubject {
  readonly title: string;
  readonly lead: string;
  readonly excerpt: string;
  readonly tags: readonly string[];
}

function compactText(text: string): string {
  return plainText(text).replace(/\s+/gu, "").toLowerCase();
}

function followupSubject(item: FollowupPost): FollowupSubject {
  const lead = item.post.excerpt.split(/(?<=[.!?])\s+/u, 2)[0] ?? "";
  const tagSet = new Set<string>();
  for (const tag of item.tags) {
    tagSet.add(compactText(tag.name));
  }
  return {
    title: compactText(item.post.title),
    lead: compactText(lead),
    excerpt: compactText(item.post.excerpt),
    tags: Array.from(tagSet),
  };
}

function followupRelated(current: FollowupSubject, prior: FollowupSubject): boolean {
  const priorSet = new Set(prior.tags);
  const shared = current.tags.filter((t) => priorSet.has(t));
  if (shared.length < 2) {
    return false;
  }
  for (const tag of shared) {
    if (
      Array.from(tag).length < 4 ||
      !current.title.includes(tag) ||
      !prior.title.includes(tag) ||
      !current.lead.includes(tag) ||
      !prior.lead.includes(tag)
    ) {
      continue;
    }
    for (const context of shared) {
      if (
        Array.from(context).length >= 3 &&
        !tag.includes(context) &&
        !context.includes(tag) &&
        current.excerpt.includes(context) &&
        prior.excerpt.includes(context)
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractNumbers(text: string): string[] {
  return [...text.replaceAll(",", "").matchAll(/\d+(?:\.\d+)?/gu)].map((m) => m[0]);
}

function followupDetail(
  post: PostRow,
  prior: PostRow,
  siteHost: string,
): readonly [string, string] | null {
  const parts = post.content_html.split(/<h2\b[^>]*>\s*참고 자료\s*<\/h2>/u, 2);
  if (parts.length !== 2) {
    return null;
  }
  const bodyPart = parts[0] ?? "";
  const refsPart = parts[1] ?? "";
  const boxMatch = /<div class="bm-keypoints"[^>]*>([\s\S]*?)<\/div>/u.exec(bodyPart);
  if (!boxMatch) {
    return null;
  }
  const refs = new Set([...refsPart.matchAll(/<a href="([^"]+)"/gu)].map((m) => m[1] ?? ""));
  const summaryNums = extractNumbers(plainText(boxMatch[1] ?? ""));
  const priorNums = new Set(
    extractNumbers(plainText(`${prior.title} ${prior.excerpt} ${prior.content_html}`)),
  );
  const newNums = new Set(summaryNums.filter((n) => !priorNums.has(n)));
  if (newNums.size === 0) {
    return null;
  }

  const measureRe =
    /(?:(\d{4})년\s*)?(\d[\d,]*(?:\.\d+)?)\s*(?:세|살|명|가구|억원|만원|원|%|퍼센트|건|곳)/gu;
  for (const pMatch of bodyPart.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gu)) {
    const paragraph = pMatch[1] ?? "";
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/u)) {
      const linkMatch = /<a href="([^"]+)">([^<>]+)<\/a>/u.exec(sentence);
      if (!linkMatch) continue;
      const rawHref = linkMatch[1] ?? "";
      if (!refs.has(rawHref)) continue;
      const url = plainText(rawHref);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        continue;
      }
      if (parsed.protocol !== "https:" || !parsed.hostname || parsed.hostname === siteHost) {
        continue;
      }
      const anchorText = plainText(linkMatch[2] ?? "");
      for (const m of anchorText.matchAll(measureRe)) {
        const numsInMeasure = extractNumbers(m[0]);
        if (numsInMeasure.some((n) => newNums.has(n))) {
          const text = plainText(sentence).trim();
          if (Array.from(text).length <= 200 && /[.!?]$/u.test(text)) {
            return [text, url];
          }
        }
      }
    }
  }
  return null;
}

function isFollowupPublic(post: PostRow): boolean {
  return (
    post.post_type === "post" &&
    post.status === "publish" &&
    post.is_password_protected === 0 &&
    !isUnindexedCategory(post.category_slug)
  );
}

function findFollowupPrevious(
  target: FollowupPost,
  targetSubject: FollowupSubject,
  targetPubMs: number,
  neighbors: readonly FollowupPost[],
  siteUrl: string,
  siteHost: string,
): {
  readonly post: PostRow;
  readonly url: string;
  readonly detail: readonly [string, string];
} | null {
  const minMs = targetPubMs - 2 * 86400 * 1000;
  const maxMs = targetPubMs - 1000;
  const priors = neighbors
    .filter((n) => {
      if (n.post.id === target.post.id || n.post.category_slug !== target.post.category_slug) {
        return false;
      }
      const ms = parseTimestampMs(n.post.published_at);
      return Number.isFinite(ms) && ms >= minMs && ms <= maxMs;
    })
    .sort((a, b) => {
      const diff = parseTimestampMs(b.post.published_at) - parseTimestampMs(a.post.published_at);
      return diff !== 0 ? diff : b.post.id - a.post.id;
    })
    .slice(0, 48);

  for (const prior of priors) {
    if (!isFollowupPublic(prior.post) || !followupRelated(targetSubject, followupSubject(prior))) {
      continue;
    }
    const detail = followupDetail(target.post, prior.post, siteHost);
    const url = postPermalink(siteUrl, prior.post.slug);
    return detail ? { post: prior.post, url, detail } : null;
  }
  return null;
}

/**
 * Pure follow-up banner builder ported from blog-followup.php.
 * Returns HTML `<aside class="bm-followup">...</aside>` to prepend, or empty string.
 */
export function bmFollowupContent(
  current: FollowupPost,
  neighbors: readonly FollowupPost[],
  siteUrl: string,
  nowMs: number = Date.now(),
): string {
  if (!isFollowupPublic(current.post)) {
    return "";
  }
  const subject = followupSubject(current);
  const pubMs = parseTimestampMs(current.post.published_at);
  if (subject.tags.length < 2 || !Number.isFinite(pubMs) || pubMs > nowMs) {
    return "";
  }
  const normalizedSite = normalizeSiteUrl(siteUrl);
  let siteHost = "";
  try {
    siteHost = new URL(normalizedSite).hostname;
  } catch {
    return "";
  }

  let banner = "";
  const previous = findFollowupPrevious(
    current,
    subject,
    pubMs,
    neighbors,
    normalizedSite,
    siteHost,
  );
  if (previous) {
    banner += `<aside class="bm-followup" aria-label="후속 보도"><p><strong>후속 보도</strong> · 이전 기사 <a href="${escapeHtml(previous.url)}">${escapeHtml(plainText(previous.post.title))}</a></p><p>${escapeHtml(previous.detail[0])} <a href="${escapeHtml(previous.detail[1])}">근거 자료</a></p></aside>`;
  }

  const laterMinMs = pubMs + 1000;
  const laterMaxMs = pubMs + 2 * 86400 * 1000;
  const laters = neighbors
    .filter((n) => {
      if (n.post.id === current.post.id || n.post.category_slug !== current.post.category_slug) {
        return false;
      }
      const ms = parseTimestampMs(n.post.published_at);
      return Number.isFinite(ms) && ms >= laterMinMs && ms <= laterMaxMs && ms <= nowMs;
    })
    .sort((a, b) => {
      const diff = parseTimestampMs(b.post.published_at) - parseTimestampMs(a.post.published_at);
      return diff !== 0 ? diff : b.post.id - a.post.id;
    })
    .slice(0, 48);

  for (const later of laters) {
    if (!isFollowupPublic(later.post)) continue;
    const laterSubject = followupSubject(later);
    if (!followupRelated(laterSubject, subject)) continue;
    const laterPubMs = parseTimestampMs(later.post.published_at);
    const selected = findFollowupPrevious(
      later,
      laterSubject,
      laterPubMs,
      [current, ...neighbors],
      normalizedSite,
      siteHost,
    );
    if (!selected || selected.post.id !== current.post.id) continue;
    const laterUrl = postPermalink(normalizedSite, later.post.slug);
    const isoDate = toKstParts(laterPubMs).isoDate;
    const labelDate = formatKstDate(laterPubMs, true);
    banner =
      `<aside class="bm-followup" aria-label="이 기사의 후속 보도"><p><strong>후속 보도</strong> · <time datetime="${escapeHtml(isoDate)}">${escapeHtml(labelDate)}</time> <a href="${escapeHtml(laterUrl)}">${escapeHtml(plainText(later.post.title))}</a></p></aside>` +
      banner;
    break;
  }
  return banner;
}

// --- Digest / share / subscribe / disclosure / partners / hubs / related -------------------------

export function bmDigestSubscription(content: string, siteUrl: string): string {
  const baseUrl = normalizeSiteUrl(siteUrl);
  const legacy =
    '<p>매일 저녁 하루 정리를 받아 보고 싶다면 <a href="/subscribe/">구독 안내</a>를 확인해 보세요.</p>';
  const cleaned = content.replace(legacy, "");
  if (cleaned.includes('<p class="bm-digest-subscribe">')) {
    return cleaned;
  }
  return `${cleaned.trimEnd()}\n<p class="bm-digest-subscribe">매일 아침 청약·대출·세금·연금·생활금융 분야의 실용 정보를 골라 정리합니다. <a href="${escapeHtml(`${baseUrl}/category/digest/feed/`)}">하루 정리 RSS 구독</a> · <a href="${escapeHtml(`${baseUrl}/feed/`)}">전체 글 RSS 구독</a> · <a href="${escapeHtml(`${baseUrl}/subscribe/`)}">구독 방법 보기</a></p>`;
}

export function renderShareBar(postUrl: string, title: string): string {
  const t = plainText(title);
  const links: ReadonlyArray<readonly [string, string]> = [
    ["X", `https://x.com/intent/post?${new URLSearchParams({ url: postUrl, text: t }).toString()}`],
    [
      "페이스북",
      `https://www.facebook.com/sharer/sharer.php?${new URLSearchParams({ u: postUrl }).toString()}`,
    ],
    [
      "네이버",
      `https://share.naver.com/web/shareView?${new URLSearchParams({ url: postUrl, title: t }).toString()}`,
    ],
    [
      "밴드",
      `https://band.us/plugin/share?${new URLSearchParams({ body: `${t} ${postUrl}`, route: postUrl }).toString()}`,
    ],
  ];
  const buttons = links
    .map(
      ([label, href]) =>
        `<a class="bm-share__btn" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
    )
    .join("");
  return `<div class="bm-share" data-url="${escapeHtml(postUrl)}" data-title="${escapeHtml(t)}"><p class="bm-share__label">이 글 공유하기</p><div class="bm-share__buttons"><button type="button" class="bm-share__btn bm-share__native" hidden>공유</button>${buttons}<button type="button" class="bm-share__btn bm-share__copy" aria-live="polite">링크 복사</button></div><div class="bm-share__manual" hidden><label>이 주소를 복사하세요 <input type="text" readonly value="${escapeHtml(postUrl)}"></label></div></div>
<script>(function(){var bar=document.currentScript.previousElementSibling;var data={title:bar.dataset.title,url:bar.dataset.url};var nat=bar.querySelector('.bm-share__native');if(navigator.share){nat.hidden=false;nat.addEventListener('click',function(){navigator.share(data).catch(function(){});});}var copy=bar.querySelector('.bm-share__copy');var manual=bar.querySelector('.bm-share__manual');copy.addEventListener('click',async function(){try{await navigator.clipboard.writeText(data.url);manual.hidden=true;copy.textContent='복사했습니다';}catch{copy.textContent='링크 복사';manual.hidden=false;var input=manual.querySelector('input');input.focus();input.select();}});})();</script>`;
}

export function renderSubscribeBox(
  post: PostRow,
  siteUrl: string,
  availablePages: ReadonlySet<string>,
): string {
  if (post.category_slug === "digest") {
    return "";
  }
  const baseUrl = normalizeSiteUrl(siteUrl);
  const catMeta = getCategoryMeta(post.category_slug);
  const catLink =
    post.category_slug && catMeta
      ? `<a href="${escapeHtml(`${baseUrl}/category/${post.category_slug}/feed/`)}">${escapeHtml(catMeta.name)} 글만 받기</a>`
      : "";
  const subLink = availablePages.has("subscribe")
    ? `<a href="${escapeHtml(`${baseUrl}/subscribe/`)}">구독 방법 보기</a>`
    : "";
  return `<aside class="bm-subscribe" aria-labelledby="bm-subscribe-title"><h2 id="bm-subscribe-title">구독하기</h2><p>매일 아침 청약·대출·세금·연금·생활금융 분야의 실용 정보를 골라 정리합니다. 새 글이 나오면 RSS로 받아 볼 수 있습니다.</p><div class="bm-subscribe__links"><a class="bm-subscribe__primary" href="${escapeHtml(`${baseUrl}/feed/`)}">전체 글 RSS 구독</a>${catLink}${subLink}</div></aside>`;
}

export function bmArticleDisclosure(postId: number, siteUrl: string): string {
  const baseUrl = normalizeSiteUrl(siteUrl);
  return `<div class="bm-disclosure">이 글은 공공기관 보도자료와 언론 보도를 바탕으로 AI의 도움을 받아 정리한 글입니다. 본문에 연결된 원문 자료를 함께 확인해 주세요. <a href="${escapeHtml(`${baseUrl}/about/`)}">편집 원칙 보기</a> <form method="get" action="${escapeHtml(`${baseUrl}/contact/#respond`)}"><input type="hidden" name="article" value="${postId}"><button type="submit">잘못된 내용 알리기</button></form></div>`;
}

export const BM_PARTNERS_BANNER = `<aside class="bm-partners" aria-label="쿠팡 추천 상품">
<div class="bm-partners__slot"></div>
<script>(function(){var box=document.currentScript.parentNode;var slot=box.querySelector('.bm-partners__slot');function load(){var s=document.createElement('script');s.src='https://ads-partners.coupang.com/g.js';s.onload=function(){new PartnersCoupang.G({"id":1051312,"template":"carousel","trackingCode":"AF4097691","width":"100%","height":"140","tsource":"","container":slot});};document.head.appendChild(s);}if('IntersectionObserver' in window){new IntersectionObserver(function(entries,observer){if(entries[0].isIntersecting){observer.disconnect();load();}},{rootMargin:'300px'}).observe(box);}else{load();}})();</script>
<p class="bm-partners__note">이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.</p>
</aside>`;

export function isCoupangPartnersEnabled(env: Pick<Env, "COUPANG_PARTNERS_ENABLED">): boolean {
  return env.COUPANG_PARTNERS_ENABLED?.trim().toLowerCase() !== "false";
}

export function renderPartnersBanner(enabled = true): string {
  return enabled ? BM_PARTNERS_BANNER : "";
}

const CORE_TOOL_LINKS: ReadonlyArray<readonly [string, string, string]> = [
  ["housing-subscription-schedule", "아파트 청약 일정", "모집공고·경쟁률"],
  ["housing-subscription-score", "청약 가점 계산기", "당첨 가점 비교"],
  ["loan-calculator", "대출 이자 계산기", "월 상환액 계산"],
];

export function renderArticleToolNav(
  post: PostRow,
  siteUrl: string,
  availablePages: ReadonlySet<string>,
): string {
  if (
    post.is_password_protected === 1 ||
    (post.category_slug !== "economy" && post.category_slug !== "society") ||
    isUnindexedCategory(post.category_slug)
  ) {
    return "";
  }
  const subject = plainText(`${post.title}. ${post.excerpt}`);
  if (bmArticleTool(subject) !== null) {
    return "";
  }
  const baseUrl = normalizeSiteUrl(siteUrl);
  const items = CORE_TOOL_LINKS.filter(([slug]) => availablePages.has(slug)).map(
    ([slug, label, hint]) =>
      `<li><a href="${escapeHtml(`${baseUrl}/${slug}/`)}">${escapeHtml(label)}<span>${escapeHtml(hint)}</span></a></li>`,
  );
  if (items.length === 0) {
    return "";
  }
  return `<nav class="bm-hubs bm-tool-nav" aria-labelledby="bm-tool-nav-title"><h2 id="bm-tool-nav-title">청약·대출 도구 바로가기</h2><ul class="bm-hubs__list">${items.join("")}</ul></nav>`;
}

export const BM_POST_FOOTER_EXTRA = `<div class="bm-progress" aria-hidden="true"></div>
<script>(function(){document.querySelectorAll('.entry-content a[data-blog-tool]').forEach(function(link){link.addEventListener('click',function(){if(typeof window.gtag==='function'){window.gtag('event',link.dataset.blogEvent,{tool_slug:link.dataset.blogTool,link_url:link.href});}});});})();</script>`;

export function renderHubChips(
  tags: readonly TagRow[],
  hubCounts: ReadonlyMap<number, number>,
  siteUrl: string,
): string {
  const hubs = tags.filter((t) => (hubCounts.get(t.id) ?? 0) >= BLOG_HUB_MIN_POSTS);
  if (hubs.length === 0) {
    return "";
  }
  const baseUrl = normalizeSiteUrl(siteUrl);
  const items = hubs
    .map((t) => {
      const count = hubCounts.get(t.id) ?? 0;
      return `<li><a href="${escapeHtml(`${baseUrl}/tag/${encodeSlugPath(t.slug)}/`)}">${escapeHtml(t.name)}<span>${count}편</span></a></li>`;
    })
    .join("");
  return `<aside class="bm-hubs" aria-labelledby="bm-hubs-title"><h2 id="bm-hubs-title">이 주제 더 보기</h2><ul class="bm-hubs__list">${items}</ul></aside>`;
}

export function renderLoopArticle(
  post: PostRow,
  siteUrl: string,
  media: MediaRow | null | undefined,
  options: { readonly lead?: boolean; readonly lcp?: boolean; readonly excerptWidth?: number } = {},
): string {
  const isLead = options.lead === true;
  const sizes = isLead ? BM_SIZES_LEAD : BM_SIZES_CARD;
  const baseUrl = normalizeSiteUrl(siteUrl);
  const catMeta = getCategoryMeta(post.category_slug);
  const catHtml =
    post.category_slug && catMeta
      ? `<span class="cat-links"><a href="${escapeHtml(`${baseUrl}/category/${post.category_slug}/`)}">${escapeHtml(catMeta.name)}</a></span>`
      : "";
  const url = postPermalink(baseUrl, post.slug);
  const excerptRaw = stripTags(post.excerpt).trim();
  const excerpt =
    options.excerptWidth !== undefined
      ? truncateWidth(excerptRaw, options.excerptWidth, "…")
      : excerptRaw;
  const summaryHtml = excerpt
    ? `<div class="entry-summary"><p>${escapeHtml(excerpt)}</p></div>`
    : "";
  const isoDate = toW3c(post.published_at);
  const dateLabel = formatKstDate(post.published_at, true);

  return `<article id="post-${post.id}" class="post type-post status-publish format-standard hentry${isLead ? " bm-lead" : ""}"><div class="inside-article">${bmCover(post, baseUrl, media, true, sizes, options.lcp === true)}<header class="entry-header"><h2 class="entry-title"><a href="${escapeHtml(url)}" rel="bookmark">${escapeHtml(plainText(post.title))}</a></h2><div class="entry-meta">${catHtml}<span class="posted-on"><time class="entry-date published" datetime="${escapeHtml(isoDate)}">${escapeHtml(dateLabel)}</time></span></div></header>${summaryHtml}</div></article>`;
}

export function renderPostCard(
  post: PostRow,
  siteUrl: string,
  media: MediaRow | null | undefined,
  options: { readonly lead?: boolean; readonly lcp?: boolean; readonly excerptWidth?: number } = {},
): string {
  const isLead = options.lead === true;
  const sizes = isLead ? BM_SIZES_LEAD : BM_SIZES_CARD;
  const catMeta = getCategoryMeta(post.category_slug);
  const catHtml =
    post.category_slug && catMeta
      ? `<span class="bm-card__cat">${escapeHtml(catMeta.name)}</span>`
      : "";
  const url = postPermalink(siteUrl, post.slug);
  const excerptRaw = stripTags(post.excerpt).trim();
  const excerpt =
    options.excerptWidth !== undefined
      ? truncateWidth(excerptRaw, options.excerptWidth, "…")
      : excerptRaw;
  const excerptHtml = excerpt ? `<p class="bm-card__excerpt">${escapeHtml(excerpt)}</p>` : "";
  const isoDate = toW3c(post.published_at);
  const dateLabel = formatKstDate(post.published_at, true);

  return `<article class="bm-card${isLead ? " bm-lead" : ""}">${bmCover(post, siteUrl, media, true, sizes, options.lcp === true)}<div class="bm-card__meta">${catHtml}<time datetime="${escapeHtml(isoDate)}">${escapeHtml(dateLabel)}</time></div><h3 class="bm-card__title"><a href="${escapeHtml(url)}">${escapeHtml(plainText(post.title))}</a></h3>${excerptHtml}</article>`;
}

export function renderRelatedCards(
  title: string,
  headingId: string,
  posts: readonly PostRow[],
  siteUrl: string,
  mediaById: ReadonlyMap<number, MediaRow>,
  extraClass = "",
): string {
  if (posts.length === 0) {
    return "";
  }
  const cls = extraClass ? `bm-related ${extraClass}` : "bm-related";
  const cards = posts
    .map((p) => {
      const media = p.featured_media_id ? mediaById.get(p.featured_media_id) : undefined;
      return renderPostCard(p, siteUrl, media, { excerptWidth: 90 });
    })
    .join("");
  return `<aside class="${escapeHtml(cls)}" aria-labelledby="${escapeHtml(headingId)}"><h2 id="${escapeHtml(headingId)}">${escapeHtml(title)}</h2><div class="bm-related__grid">${cards}</div></aside>`;
}

export function renderHubTimeline(
  tagName: string,
  posts: readonly PostRow[],
  siteUrl: string,
): string {
  const rows: string[] = [];
  for (const post of posts.slice(0, 8)) {
    const boxMatch = /<div class="bm-keypoints"[\s\S]*?<ul>([\s\S]*?)<\/ul>/u.exec(
      post.content_html,
    );
    if (!boxMatch) continue;
    const points = [...(boxMatch[1] ?? "").matchAll(/<li>([\s\S]*?)<\/li>/gu)];
    if (points.length === 0) continue;
    const facts = points.map((pt) => `<li>${escapeHtml(plainText(pt[1] ?? ""))}</li>`).join("");
    const iso = toW3c(post.published_at);
    const label = formatKstDate(post.published_at, false);
    const url = postPermalink(siteUrl, post.slug);
    rows.push(
      `<li><time datetime="${escapeHtml(iso)}">${escapeHtml(label)}</time><a href="${escapeHtml(url)}">${escapeHtml(plainText(post.title))}</a><ul>${facts}</ul></li>`,
    );
  }
  if (rows.length === 0) {
    return "";
  }
  return `<section class="bm-timeline" aria-labelledby="bm-timeline-title"><h2 id="bm-timeline-title">${escapeHtml(tagName)} 주요 흐름</h2><ol>${rows.join("")}</ol></section>`;
}

export function isHousingPost(post: PostRow): boolean {
  const subject = plainText(`${post.title} ${post.excerpt}`);
  const intent = blogFinanceIntent(subject);
  return intent === "schedule" || intent === "score";
}

export interface ArticleRenderContext {
  readonly post: PostRow;
  readonly tags: readonly TagRow[];
  readonly hubCounts: ReadonlyMap<number, number>;
  readonly siteUrl: string;
  readonly featuredMedia: MediaRow | null | undefined;
  readonly mediaById: ReadonlyMap<number, MediaRow>;
  readonly mediaByUrl: ReadonlyMap<string, MediaRow>;
  readonly availablePages: ReadonlySet<string>;
  readonly scheduleBlock: OpenDataBlockRow | null | undefined;
  readonly followupNeighbors: readonly FollowupPost[];
  readonly relatedPosts: readonly PostRow[];
  readonly prevPost?: PostRow | null;
  readonly nextPost?: PostRow | null;
  readonly partnersEnabled?: boolean;
  readonly nowMs?: number;
}

export function renderFullArticle(ctx: ArticleRenderContext): string {
  const nowMs = ctx.nowMs ?? Date.now();
  const url = postPermalink(ctx.siteUrl, ctx.post.slug);
  const titlePlain = plainText(ctx.post.title);
  const catMeta = getCategoryMeta(ctx.post.category_slug);
  const catLink =
    ctx.post.category_slug && catMeta
      ? `<span class="cat-links"><a href="${escapeHtml(`${normalizeSiteUrl(ctx.siteUrl)}/category/${ctx.post.category_slug}/`)}">${escapeHtml(catMeta.name)}</a></span>`
      : "";
  const dateMeta = `<span class="posted-on"><time class="entry-date published" datetime="${escapeHtml(toW3c(ctx.post.published_at))}">${escapeHtml(formatKstDate(ctx.post.published_at, true))}</time></span>`;

  // Apply content filters in WordPress priority order.
  // Compute follow-up from the raw HTML first so `<h2>참고 자료</h2>` matches cleanly before transformation.
  const followupBanner = bmFollowupContent(
    { post: ctx.post, tags: ctx.tags },
    ctx.followupNeighbors,
    ctx.siteUrl,
    nowMs,
  );
  let body = ctx.post.content_html;
  if (ctx.post.is_password_protected === 0) {
    body = bmArticleSources(body, url);
  }
  if (ctx.post.category_slug === "digest" && ctx.post.is_password_protected === 0) {
    body = bmDigestSubscription(body, ctx.siteUrl);
  }
  body = bmToc(body);
  body = enrichContentImages(body, ctx.siteUrl, ctx.mediaByUrl);
  body = applyArticleToolCta(
    body,
    ctx.post,
    ctx.siteUrl,
    ctx.availablePages,
    ctx.scheduleBlock,
    nowMs,
  );
  if (followupBanner) {
    body = followupBanner + body;
  }

  const cover = bmCover(ctx.post, ctx.siteUrl, ctx.featuredMedia, false, BM_SIZES_POST, true);
  const readTime = renderReadTime(ctx.post, nowMs);
  const hubs = renderHubChips(ctx.tags, ctx.hubCounts, ctx.siteUrl);
  const related = renderRelatedCards(
    "함께 읽을 글",
    "bm-related-title",
    ctx.relatedPosts,
    ctx.siteUrl,
    ctx.mediaById,
  );
  const share = renderShareBar(url, ctx.post.title);
  const toolNav = renderArticleToolNav(ctx.post, ctx.siteUrl, ctx.availablePages);
  const subscribe = renderSubscribeBox(ctx.post, ctx.siteUrl, ctx.availablePages);
  const disclosure =
    ctx.post.category_slug !== "digest" && ctx.post.is_password_protected === 0
      ? bmArticleDisclosure(ctx.post.id, ctx.siteUrl)
      : "";
  const partners = renderPartnersBanner(ctx.partnersEnabled !== false);

  const navParts: string[] = [];
  if (ctx.prevPost) {
    navParts.push(
      `<div class="nav-previous"><a href="${escapeHtml(postPermalink(ctx.siteUrl, ctx.prevPost.slug))}" rel="prev">${escapeHtml(plainText(ctx.prevPost.title))}</a></div>`,
    );
  }
  if (ctx.nextPost) {
    navParts.push(
      `<div class="nav-next"><a href="${escapeHtml(postPermalink(ctx.siteUrl, ctx.nextPost.slug))}" rel="next">${escapeHtml(plainText(ctx.nextPost.title))}</a></div>`,
    );
  }
  const postNav =
    navParts.length > 0
      ? `<nav id="nav-below" class="post-navigation" aria-label="이전 글과 다음 글">${navParts.join("")}</nav>`
      : "";

  return `<article id="post-${ctx.post.id}" class="post type-post status-publish format-standard hentry">
<div class="inside-article">
<header class="entry-header">
<h1 class="entry-title">${escapeHtml(titlePlain)}</h1>
<div class="entry-meta">${catLink}${dateMeta}</div>
${readTime}
</header>
${cover}
<div class="entry-content">
${body}
</div>
${hubs}
${related}
${share}
${toolNav ? `${toolNav}\n` : ""}${subscribe}
${disclosure}
${partners ? `${partners}\n` : ""}<footer class="entry-meta">${postNav}</footer>
</div>
</article>`;
}

export function renderFeedItemContent(post: PostRow, siteUrl: string): string {
  const baseUrl = normalizeSiteUrl(siteUrl);
  const url = postPermalink(baseUrl, post.slug);
  if (post.is_password_protected === 1) {
    return post.content_html;
  }
  if (post.category_slug === "digest") {
    const rewritten = post.content_html.replaceAll(
      'href="/category/',
      `href="${escapeHtml(`${baseUrl}/category/`)}`,
    );
    return bmDigestSubscription(rewritten, baseUrl);
  }
  const withSources = bmArticleSources(post.content_html, url);
  const disclosure = bmArticleDisclosure(post.id, baseUrl);
  return withSources.includes(disclosure) ? withSources : `${withSources}\n${disclosure}`;
}

export function safeUrlForHref(url: string): string {
  return safeHttpUrl(url);
}
