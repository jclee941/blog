import type { ComplexIndexEntry, OpenDataBlockName, OpenDataBlockRow, PostRow } from "../types";
import {
  compactWhitespace,
  decodeHtmlEntities,
  escapeHtml,
  escapeJsonForScript,
  formatKstDateTime,
  kstMondayOfWeek,
  plainText,
  stripTags,
  toKstParts,
} from "./escape";
import { blogFinanceIntent, type FinanceIntent } from "./intent";

export const BLOG_SUPPLY_REGIONS: Readonly<Record<string, readonly string[]>> = {
  서울: ["서울특별시", "서울시"],
  부산: ["부산광역시", "부산시"],
  대구: ["대구광역시", "대구시"],
  인천: ["인천광역시", "인천시"],
  광주: ["광주광역시"],
  대전: ["대전광역시", "대전시"],
  울산: ["울산광역시", "울산시"],
  세종: ["세종특별자치시", "세종시"],
  경기: ["경기도"],
  강원: ["강원특별자치도", "강원도"],
  충북: ["충청북도", "충북도"],
  충남: ["충청남도", "충남도"],
  전북: ["전북특별자치도", "전라북도", "전북도"],
  전남: ["전라남도", "전남도"],
  경북: ["경상북도", "경북도"],
  경남: ["경상남도", "경남도"],
  제주: ["제주특별자치도", "제주도"],
};

export const BLOG_DATA_BLOCKS: readonly OpenDataBlockName[] = [
  "housing-schedule",
  "housing-scores",
  "loan-didimdol",
  "loan-jeonse",
];

export const BLOG_CALCULATORS: Readonly<Record<string, "loan" | "score">> = {
  "loan-calculator": "loan",
  "housing-subscription-score": "score",
};

export interface ScheduleNotice {
  readonly id: string;
  readonly name: string;
  readonly from: string;
  readonly dates: string;
  readonly label: string;
}

export interface SearchLink {
  readonly url: string;
  readonly title: string;
}

export function isOpenDataBlockName(name: string): name is OpenDataBlockName {
  return (BLOG_DATA_BLOCKS as readonly string[]).includes(name);
}

/** Parse attributes from a single HTML opening tag string (order-independent). */
export function parseHtmlAttrs(openTag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip tag name itself.
  const withoutName = openTag.replace(/^<\/?[a-zA-Z0-9-]+/, "").replace(/\/?>$/, "");
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(withoutName)) !== null) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

export function blogDataSearchKey(text: string): string {
  return text.replace(/\s+/gu, "").toLowerCase();
}

export function blogCurrentScheduleLead(
  block: OpenDataBlockRow | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!block) {
    return null;
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (block.checked_at < nowSec - 86400 || block.checked_at > nowSec) {
    return null;
  }
  const leadMatch = /^<p data-week-start="([0-9-]+)">([\s\S]*?)<\/p>/u.exec(block.html);
  if (!leadMatch) {
    return null;
  }
  const weekStart = leadMatch[1];
  const rawText = leadMatch[2] ?? "";
  if (weekStart !== kstMondayOfWeek(nowMs)) {
    return null;
  }
  const text = compactWhitespace(plainText(rawText));
  return text === "" ? null : text;
}

/**
 * Extract up to 3 upcoming reception notices from the housing-schedule HTML block.
 * Draw or contract dates are never treated as reception dates.
 */
export function blogHomeScheduleNotices(html: string, todayIso: string): ScheduleNotice[] {
  const byKey = new Map<string, ScheduleNotice>();
  const articleRe = /<article\b([^>]*)>([\s\S]*?)<\/article>/gi;
  let articleMatch: RegExpExecArray | null;
  while ((articleMatch = articleRe.exec(html)) !== null) {
    const attrs = parseHtmlAttrs(articleMatch[1] ?? "");
    const className = attrs["class"] ?? "";
    if (!/\bbm-apt\b/.test(className)) continue;
    const key = attrs["data-complex-key"] ?? "";
    const name = (attrs["data-complex-name"] ?? "").trim();
    const id = attrs["id"] ?? "";
    if (!key || !name) continue;
    const idMatch = /^housing-week-\d{4}-\d{2}-\d{2}-([a-z0-9-]+)$/.exec(id);
    if (!idMatch || idMatch[1] !== key) continue;

    const body = articleMatch[2] ?? "";
    const phaseRe = /<div\b([^>]*data-event-key=[^>]*)>([\s\S]*?)<\/div>/gi;
    let phaseMatch: RegExpExecArray | null;
    while ((phaseMatch = phaseRe.exec(body)) !== null) {
      const pAttrs = parseHtmlAttrs(phaseMatch[1] ?? "");
      const kind = pAttrs["data-event-key"] ?? "";
      if (!/^(?:special|reception|rank[12]-[a-z-]+)$/.test(kind)) continue;
      const from = pAttrs["data-start"] ?? "";
      const to = pAttrs["data-end"] ?? "";
      const inner = phaseMatch[2] ?? "";
      const dtMatch = /<dt\b[^>]*>([\s\S]*?)<\/dt>/i.exec(inner);
      const ddMatch = /<dd\b[^>]*>([\s\S]*?)<\/dd>/i.exec(inner);
      const label = compactWhitespace(plainText(dtMatch?.[1] ?? ""));
      const dates = compactWhitespace(plainText(ddMatch?.[1] ?? ""));
      if (!from || !to || to < todayIso || from > to || !label || !dates) continue;
      const existing = byKey.get(key);
      if (existing && existing.from <= from) continue;
      byKey.set(key, { id, name, from, dates, label });
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
    .slice(0, 3);
}

/**
 * Index complex anchors in a data block HTML string. Keeps the first destination for each notice.
 */
export function blogDataComplexIndex(html: string, prefix = "housing-"): ComplexIndexEntry[] {
  const seen = new Set<string>();
  const entries: ComplexIndexEntry[] = [];
  const tagRe = /<[a-zA-Z0-9-]+\b[^>]*data-complex-name=[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const attrs = parseHtmlAttrs(match[0]);
    const name = attrs["data-complex-name"] ?? "";
    if (!name.trim()) continue;
    const id = attrs["id"] ?? "";
    const key = attrs["data-complex-key"] ?? "";
    if (!key || !id.startsWith(prefix) || !/^housing-[a-z0-9-]+$/.test(id)) continue;
    const dedupeKey = `${key}:${blogDataSearchKey(name)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ name, key, id });
  }
  return entries;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match article headline+excerpt against active housing-schedule notices.
 */
export function blogArticleScheduleNotices(
  subject: string,
  block: OpenDataBlockRow | null | undefined,
  nowMs: number = Date.now(),
): ReadonlyArray<readonly [string, string]> {
  if (!block || blogCurrentScheduleLead(block, nowMs) === null) {
    return [];
  }
  const notices: Array<readonly [string, string]> = [];
  const lot = "[a-z]?\\d+(?:-\\d+)?(?:블록|단지|BL)";
  const type = "공공분양|민영";
  const nameSplitRe = new RegExp(`^(.+?)(?:\\s+(${lot}))?(?:\\s*\\((${type})\\))?$`, "iu");

  for (const entry of blogDataComplexIndex(block.html)) {
    const nameMatch = nameSplitRe.exec(entry.name);
    if (!nameMatch) continue;
    const base = nameMatch[1] ?? "";
    const baseLot = nameMatch[2] ?? "";
    const baseType = nameMatch[3] ?? "";
    if (Array.from(blogDataSearchKey(base)).length < 4) continue;
    const words = base.trim().split(/\s+/u).filter(Boolean);
    const pattern = words.map(escapeRegExp).join("\\s*");
    const mentionRe = new RegExp(
      `(?<![\\p{L}\\p{N}])${pattern}(?:\\s*(${lot}))?(?:\\s*\\(?(${type})\\)?)?(?:에서|으로|은|는|이|가|을|를|의|에|도)?(?![\\p{L}\\p{N}])`,
      "giu",
    );
    const mentions = [...subject.matchAll(mentionRe)];
    if (mentions.length === 0) continue;

    let qualified = false;
    let rejected = false;
    for (const m of mentions) {
      const mLot = m[1] ?? "";
      const mType = m[2] ?? "";
      if (
        (mLot !== "" && mLot.toLowerCase() !== baseLot.toLowerCase()) ||
        (mType !== "" && mType !== baseType)
      ) {
        rejected = true;
        break;
      }
      if (mLot !== "" || mType !== "") {
        qualified = true;
      }
    }
    if (rejected) continue;
    if (words.length === 1 && (baseLot !== "" || baseType !== "") && !qualified) {
      continue;
    }

    let label: string | null = null;
    if (entry.id.startsWith("housing-week-")) label = "청약 일정";
    else if (entry.id.startsWith("housing-winners-")) label = "당첨자 발표";
    else if (entry.id.startsWith("housing-closed-")) label = "마감 경쟁률";
    if (label !== null) {
      notices.push([`#${entry.id}`, `${entry.name} · ${label} 보기`]);
    }
  }
  return notices;
}

/** Extract unique [blog_data name="..."] block names from page HTML, ignoring [[escaped]]. */
export function blogPageDataBlocks(contentHtml: string): OpenDataBlockName[] {
  const names: OpenDataBlockName[] = [];
  const seen = new Set<string>();
  const re = /(\[?)\[blog_data\b([^\]]*)\](\]?)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(contentHtml)) !== null) {
    if (match[1] === "[" && match[3] === "]") continue;
    const attrText = match[2] ?? "";
    const nameMatch = /\bname\s*=\s*(?:"([a-z-]+)"|'([a-z-]+)'|([a-z-]+))/.exec(attrText);
    const name = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "";
    if (name && isOpenDataBlockName(name) && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function extractNoticeRowKeys(html: string, prefix: string): Set<string> {
  const part = "(?:[0-9]+|x(?:[0-9a-f]{2})+)";
  const keyRe = new RegExp(`^${part}-${part}$`);
  const counts = new Map<string, { count: number; valid: boolean }>();
  const trRe = /<tr\b([^>]*)>\s*<td\b/gi;
  let match: RegExpExecArray | null;
  while ((match = trRe.exec(html)) !== null) {
    const attrs = parseHtmlAttrs(match[1] ?? "");
    const id = attrs["id"] ?? "";
    if (!id.startsWith(prefix)) continue;
    const key = id.slice(prefix.length);
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
      existing.valid = false;
      continue;
    }
    const valid = attrs["data-complex-key"] === key && keyRe.test(key);
    counts.set(key, { count: 1, valid });
  }
  const result = new Set<string>();
  for (const [key, info] of counts) {
    if (info.count === 1 && info.valid) {
      result.add(key);
    }
  }
  return result;
}

/**
 * Cross-link schedule rows (housing-closed-*) and score rows (housing-scores-*)
 * when both blocks and their target pages exist with a single matching [blog_data] shortcode.
 */
export function blogDataNoticeLinks(
  name: OpenDataBlockName,
  html: string,
  pageSlug: string,
  siteUrl: string,
  otherBlock: OpenDataBlockRow | null | undefined,
  otherPage: PostRow | null | undefined,
): string {
  const map: Partial<Record<OpenDataBlockName, readonly [string, string, string]>> = {
    "housing-schedule": ["housing-subscription-schedule", "housing-closed-", "1순위 경쟁률 보기"],
    "housing-scores": ["housing-subscription-score", "housing-scores-", "당첨 가점 보기"],
  };
  const currentMeta = map[name];
  if (!currentMeta || pageSlug !== currentMeta[0]) {
    return html;
  }
  const otherName: OpenDataBlockName =
    name === "housing-schedule" ? "housing-scores" : "housing-schedule";
  const otherMeta = map[otherName];
  if (
    !otherMeta ||
    !otherBlock ||
    !otherPage ||
    otherPage.status !== "publish" ||
    otherPage.is_password_protected === 1
  ) {
    return html;
  }
  // Require exactly one [blog_data name="<other>"] shortcode on the target page.
  const scMatches = [
    ...otherPage.content_html.matchAll(/(\[?)\[blog_data\b([^\]]*)\](\]?)/g),
  ].filter((m) => {
    if (m[1] === "[" && m[3] === "]") return false;
    const nm = /\bname\s*=\s*(?:"([a-z-]+)"|'([a-z-]+)'|([a-z-]+))/.exec(m[2] ?? "");
    return (nm?.[1] ?? nm?.[2] ?? nm?.[3] ?? "") === otherName;
  });
  if (scMatches.length !== 1) {
    return html;
  }

  const [otherSlug, otherPrefix, otherLabel] = otherMeta;
  const currentPrefix = currentMeta[1];
  const targets = extractNoticeRowKeys(otherBlock.html, otherPrefix);
  const currentKeys = extractNoticeRowKeys(html, currentPrefix);
  const baseUrl = `${siteUrl.replace(/\/+$/, "")}/${otherSlug}/`;
  const part = "(?:[0-9]+|x(?:[0-9a-f]{2})+)";
  const keyRe = new RegExp(`^${part}-${part}$`);

  return html.replace(
    /(<tr\b[^>]*>)(\s*<td\b[^>]*>[\s\S]*?)(<\/td>)/gi,
    (full, trOpen: string, tdBody: string, tdClose: string) => {
      const attrs = parseHtmlAttrs(trOpen);
      const id = attrs["id"] ?? "";
      if (!id.startsWith(currentPrefix)) return full;
      const key = id.slice(currentPrefix.length);
      if (
        !keyRe.test(key) ||
        attrs["data-complex-key"] !== key ||
        !currentKeys.has(key) ||
        !targets.has(key)
      ) {
        return full;
      }
      const href = `${baseUrl}#${otherPrefix}${key}`;
      const note = `<small><a href="${escapeHtml(href)}">${escapeHtml(otherLabel)}</a></small>`;
      return `${trOpen}${tdBody}${note}${tdClose}`;
    },
  );
}

const BLOG_SCHEDULE_FILTER_TEMPLATE = `<template><div class="bm-schedule-filter">
\t<label><span>공급 지역</span> <select class="bm-schedule-region"><option value="">전체</option></select></label>
\t<p class="bm-schedule-status" role="status" aria-atomic="true"></p>
</div></template>
<script>
(() => {
\tconst script = document.currentScript;
\tconst block = script.parentElement;
\tconst nav = block.querySelector('.bm-schedule-nav');
\tif (!nav) return;
\tconst sections = [
\t\t['[data-schedule-week="this"]', '.bm-apt', '이번 주 접수', '이번 주에 접수하는'],
\t\t['[data-schedule-week="next"]', '.bm-apt', '다음 주 접수', '다음 주에 접수하는'],
\t\t['[data-schedule-results="winners"]', 'tbody tr', '당첨자 발표', '이번 주에 당첨자를 발표하는'],
\t\t['[data-schedule-results="closed"]', 'tbody tr', '마감 경쟁률', '최근 접수를 마감한'],
\t].flatMap(([selector, item, label, empty]) => {
\t\tconst list = block.querySelector(selector);
\t\treturn list ? [{list, items: [...list.querySelectorAll(item)], label, empty}] : [];
\t});
\tconst items = sections.flatMap(section => section.items);
\tconst regions = new Set(items.map(item => item.dataset.supplyRegion));
\tif ([...regions].some(region => !region)) return;
\tconst fromUrl = () => new URL(location.href).searchParams.get('region') || '';
\tconst initial = fromUrl();
\tif (block.dataset.regions.split(' ').includes(initial)) regions.add(initial);
\tif (!regions.size) return;

\tconst filter = script.previousElementSibling.content.firstElementChild;
\tconst select = filter.querySelector('select');
\tconst status = filter.querySelector('[role="status"]');
\tif (block.querySelector('#housing-winners + table, #housing-competition + table')) {
\t\tfilter.querySelector('label span').textContent = '접수 일정 공급 지역';
\t}
\tfor (const region of [...regions].sort((a, b) => a.localeCompare(b, 'ko'))) {
\t\tselect.add(new Option(region, region));
\t}
\tconst emptyMessages = sections.map(({list, items}) => {
\t\tif (!items.length) return null;
\t\tconst message = document.createElement('p');
\t\tmessage.className = 'bm-schedule-empty';
\t\tmessage.hidden = true;
\t\tlist.after(message);
\t\treturn message;
\t});
\tfunction update() {
\t\tconst region = select.value;
\t\tconst counts = sections.map(({list, items, label, empty}, i) => {
\t\t\tlet count = 0;
\t\t\tfor (const item of items) {
\t\t\t\titem.hidden = region !== '' && item.dataset.supplyRegion !== region;
\t\t\t\tif (!item.hidden) count++;
\t\t\t}
\t\t\tif (list.hasAttribute('data-schedule-results')) list.hidden = count === 0;
\t\t\tconst message = emptyMessages[i];
\t\t\tif (message) {
\t\t\t\tmessage.hidden = count !== 0;
\t\t\t\tif (!count) message.textContent = region + ' 지역에서 ' + empty + ' 단지가 없습니다.';
\t\t\t}
\t\t\treturn label + ' ' + count + '곳';
\t\t});
\t\tstatus.textContent = counts.join(' · ');
\t}
\tfunction revealTarget() {
\t\tconst target = document.getElementById(location.hash.slice(1));
\t\tif (!target || !block.contains(target)) return;
\t\tconst price = target.matches('details[id^="housing-price-"]');
\t\tconst item = price ? target.closest('.bm-apt') : target;
\t\tconst hidden = items.includes(item) && item.hidden;
\t\tif (hidden) {
\t\t\tselect.value = '';
\t\t\twriteRegion();
\t\t\tupdate();
\t\t}
\t\tif (price) target.open = true;
\t\tif (price || hidden) target.scrollIntoView();
\t}
\tnav.after(filter);
\tfunction writeRegion() {
\t\tconst url = new URL(location.href);
\t\tif (select.value) url.searchParams.set('region', select.value);
\t\telse url.searchParams.delete('region');
\t\thistory.replaceState(history.state, '', url);
\t}
\tfunction restore() {
\t\tselect.value = regions.has(fromUrl()) ? fromUrl() : '';
\t\tupdate();
\t\trevealTarget();
\t}
\tselect.addEventListener('change', () => { update(); writeRegion(); });
\tdocument.addEventListener('click', event => {
\t\tconst link = event.target.closest?.('a[href]');
\t\tif (link?.href === location.href && link.hash.startsWith('#housing-price-')) revealTarget();
\t});
\twindow.addEventListener('hashchange', revealTarget);
\twindow.addEventListener('pageshow', restore);
\twindow.addEventListener('popstate', restore);
\trestore();
})();
</script>
<template><details class="bm-schedule-calendar">
\t<summary>달력에 저장</summary>
\t<fieldset><legend>저장할 일정 선택</legend></fieldset>
\t<button type="button" disabled>선택한 일정 다운로드 (.ics)</button>
</details></template>
<script>
(() => {
\tconst script = document.currentScript;
\tconst template = script.previousElementSibling;
\tconst encoder = new TextEncoder();
\tconst today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul'}).format(new Date());

\tfunction escapeText(text) {
\t\treturn text.replace(/\\\\/g, '\\\\\\\\').replace(/\\r\\n|\\r|\\n/g, '\\\\n').replace(/[;,]/g, '\\\\$&');
\t}
\tfunction fold(line) {
\t\tlet folded = '';
\t\tlet width = 0;
\t\tfor (const character of line) {
\t\t\tconst bytes = encoder.encode(character).length;
\t\t\tif (width + bytes > 75) {
\t\t\t\tfolded += '\\r\\n ';
\t\t\t\twidth = 1;
\t\t\t}
\t\t\tfolded += character;
\t\t\twidth += bytes;
\t\t}
\t\treturn folded;
\t}
\tfunction download(complex, events) {
\t\tconst {complexName, complexKey, asOf} = complex.dataset;
\t\tconst notice = complex.querySelector('h3 a[href], td:first-child > a[href]');
\t\tconst source = notice && /^https?:$/.test(notice.protocol) ? notice.href : '';
\t\tconst description = '자료: 한국부동산원 청약홈 · ' + asOf + ' (KST) 기준'
\t\t\t+ (source ? '\\n모집공고: ' + source : '\\n청약홈에서 모집공고를 확인하세요.');
\t\tconst stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\\.\\d{3}Z$/, 'Z');
\t\tconst lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', __BLOG_SCHEDULE_PRODID__];
\t\tfor (const {row, title} of events) {
\t\t\tconst {eventKey, start, end} = row.dataset;
\t\t\tconst exclusive = new Date(end + 'T00:00:00Z');
\t\t\texclusive.setUTCDate(exclusive.getUTCDate() + 1);
\t\t\tlines.push('BEGIN:VEVENT', 'UID:' + complexKey + '.' + eventKey + '@blog.jclee.me',
\t\t\t\t'DTSTAMP:' + stamp, 'DTSTART;VALUE=DATE:' + start.replaceAll('-', ''),
\t\t\t\t'DTEND;VALUE=DATE:' + exclusive.toISOString().slice(0, 10).replaceAll('-', ''),
\t\t\t\t'SUMMARY:' + escapeText(complexName + ' · ' + title),
\t\t\t\t'DESCRIPTION:' + escapeText(description));
\t\t\tif (source) lines.push('URL:' + source);
\t\t\tlines.push('END:VEVENT');
\t\t}
\t\tlines.push('END:VCALENDAR');
\t\tconst file = new Blob([lines.map(fold).join('\\r\\n') + '\\r\\n'], {type: 'text/calendar;charset=utf-8'});
\t\tconst link = document.createElement('a');
\t\tlink.href = URL.createObjectURL(file);
\t\tlink.download = complexName + ' 청약 일정.ics';
\t\tlink.click();
\t\tsetTimeout(() => URL.revokeObjectURL(link.href), 1000);
\t}

\tfor (const complex of script.parentElement.querySelectorAll('[data-complex-key][data-complex-name][data-as-of]')) {
\t\tconst rows = complex.querySelectorAll('[data-event-key][data-start][data-end]');
\t\tif (!rows.length) continue;
\t\tconst details = template.content.firstElementChild.cloneNode(true);
\t\tconst summary = details.querySelector('summary');
\t\tsummary.setAttribute('aria-label', complex.dataset.complexName + ' · ' + summary.textContent);
\t\tconst fieldset = details.querySelector('fieldset');
\t\tconst button = details.querySelector('button');
\t\tconst events = Array.from(rows, row => {
\t\t\tconst title = row.dataset.eventLabel ?? row.querySelector('dt').textContent;
\t\t\tconst dates = (row.querySelector('dd') ?? row).textContent;
\t\t\tconst label = document.createElement('label');
\t\t\tconst checkbox = document.createElement('input');
\t\t\tcheckbox.type = 'checkbox';
\t\t\tconst ended = row.dataset.end < today ? ' (종료)' : '';
\t\t\tlabel.append(checkbox, ' ' + title + ' · ' + dates + ended);
\t\t\tfieldset.append(label);
\t\t\treturn {row, title, checkbox};
\t\t});
\t\tfieldset.addEventListener('change', () => {
\t\t\tbutton.disabled = !events.some(event => event.checkbox.checked);
\t\t});
\t\tbutton.addEventListener('click', () => download(complex, events.filter(event => event.checkbox.checked)));
\t\t(complex.querySelector('td:first-child') ?? complex).append(details);
\t}
})();
</script>`;

export function renderBlogScheduleFilter(siteName: string): string {
  const prodId = escapeJsonForScript(`PRODID:-//${siteName}//청약 일정//KO`);
  return BLOG_SCHEDULE_FILTER_TEMPLATE.replace("__BLOG_SCHEDULE_PRODID__", prodId);
}

export function renderBlogDataBlock(
  name: OpenDataBlockName,
  pageSlug: string,
  siteName: string,
  siteUrl: string,
  blocks: ReadonlyMap<string, OpenDataBlockRow>,
  pages: ReadonlyMap<string, PostRow>,
): string {
  const block = blocks.get(name);
  if (!block) {
    return "";
  }
  const rateTarget =
    pageSlug === "loan-calculator" && (name === "loan-didimdol" || name === "loan-jeonse")
      ? ` id="${escapeHtml(name)}"`
      : "";
  const regionsAttr =
    name === "housing-schedule"
      ? ` data-regions="${escapeHtml(Object.keys(BLOG_SUPPLY_REGIONS).join(" "))}"`
      : "";
  const otherName: OpenDataBlockName | null =
    name === "housing-schedule"
      ? "housing-scores"
      : name === "housing-scores"
        ? "housing-schedule"
        : null;
  const otherSlug =
    otherName === "housing-scores"
      ? "housing-subscription-score"
      : otherName === "housing-schedule"
        ? "housing-subscription-schedule"
        : null;
  const innerHtml =
    otherName && otherSlug
      ? blogDataNoticeLinks(
          name,
          block.html,
          pageSlug,
          siteUrl,
          blocks.get(otherName),
          pages.get(otherSlug),
        )
      : block.html;
  const checkedStr = `${formatKstDateTime(block.checked_at, true)} 확인`;
  const filter =
    name === "housing-schedule" && block.html.includes("data-schedule-week=")
      ? renderBlogScheduleFilter(siteName)
      : "";
  return `<div class="bm-data"${rateTarget}${regionsAttr}>${innerHtml}<p class="bm-data__checked">${escapeHtml(checkedStr)}</p>${filter}</div>`;
}

export function expandBlogDataShortcodes(
  contentHtml: string,
  pageSlug: string,
  siteName: string,
  siteUrl: string,
  blocks: ReadonlyMap<string, OpenDataBlockRow>,
  pages: ReadonlyMap<string, PostRow>,
): string {
  return contentHtml.replace(
    /(\[?)\[blog_data\b([^\]]*)\](\]?)/g,
    (full, pre: string, attrText: string, post: string) => {
      if (pre === "[" && post === "]") {
        return `[blog_data${attrText}]`;
      }
      const nameMatch = /\bname\s*=\s*(?:"([a-z-]+)"|'([a-z-]+)'|([a-z-]+))/.exec(attrText);
      const name = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "";
      if (!isOpenDataBlockName(name)) {
        return "";
      }
      return renderBlogDataBlock(name, pageSlug, siteName, siteUrl, blocks, pages);
    },
  );
}

// --- Calculators (ported from blog-calculator.php) -----------------------------------------------

function calculatorOptions(options: ReadonlyArray<readonly [string | number, string]>): string {
  return options
    .map(
      ([value, label]) =>
        `<option value="${escapeHtml(String(value))}">${escapeHtml(label)}</option>`,
    )
    .join("");
}

export const BLOG_CALCULATOR_JS = `(() => {
\tconst won = (value) => \`\${Math.round(value).toLocaleString("ko-KR")}원\`;
\tfunction repayment(amount, rate, months, method) {
\t\tconst logGrowth = Math.log1p(rate);
\t\tconst discountedTerm = -Math.expm1(-months * logGrowth);
\t\tconst years = [];
\t\tlet balance = amount;
\t\tlet interestPaid = 0;
\t\tlet first = 0;
\t\tlet last = 0;
\t\tfor (let month = 1; month <= months; month++) {
\t\t\tconst interest = balance * rate;
\t\t\tconst remaining = months - month;
\t\t\tlet nextBalance;
\t\t\tif (method === "bullet") nextBalance = remaining > 0 ? amount : 0;
\t\t\telse if (method === "annuity" && rate > 0) nextBalance = amount * (-Math.expm1(-remaining * logGrowth) / discountedTerm);
\t\t\telse nextBalance = amount * (remaining / months);
\t\t\tconst principal = balance - nextBalance;
\t\t\tlast = principal + interest;
\t\t\tif (month === 1) first = last;
\t\t\tbalance = nextBalance;
\t\t\tinterestPaid += interest;
\t\t\tconst year = Math.floor((month - 1) / 12);
\t\t\tyears[year] ??= { principal: 0, interest: 0, balance: 0 };
\t\t\tyears[year].principal += principal;
\t\t\tyears[year].interest += interest;
\t\t\tyears[year].balance = balance;
\t\t}
\t\treturn { first, last, interestPaid, years };
\t}
\tfunction repaymentRow(label, amounts) {
\t\tconst row = document.createElement("tr");
\t\tconst heading = row.appendChild(document.createElement("th"));
\t\theading.scope = "row";
\t\theading.textContent = label;
\t\tfor (const amount of amounts) row.appendChild(document.createElement("td")).textContent = won(amount);
\t\treturn row;
\t}
\tfunction printLoan(form, result) {
\t\tconst tables = form.querySelector('[data-out="tables"]');
\t\tif (form.hidden || tables.hidden) return;
\t\tconst sheet = document.createElement("article");
\t\tsheet.className = "bm-loan-print";
\t\tsheet.hidden = true;
\t\tsheet.appendChild(document.createElement("h1")).textContent = "대출 상환 계산 결과";
\t\tsheet.appendChild(document.createElement("p")).textContent = \`대출 원금 \${won(form.elements.amount.valueAsNumber * 10000)}\`;
\t\tsheet.appendChild(document.createElement("p")).textContent = result.getAttribute("aria-label");
\t\tsheet.append(tables.querySelector("table").cloneNode(true));
\t\tsheet.appendChild(document.createElement("p")).textContent = "같은 금리가 만기까지 유지된다고 가정한 추정액입니다. 실제 상환액은 우대금리, 납입일, 수수료에 따라 달라질 수 있습니다.";
\t\tdocument.body.append(sheet);
\t\twindow.addEventListener("afterprint", () => sheet.remove(), { once: true });
\t\twindow.print();
\t}
\tfunction scoreComparison(table) {
\t\tconst rows = Array.from(table.querySelectorAll("tbody tr"), (row) => {
\t\t\tconst cell = row.cells[1];
\t\t\tconst plans = cell ? [...cell.querySelectorAll("span[data-cutoff][data-plan]")].filter((plan) =>
\t\t\t\tplan.dataset.plan.trim() && Number.isFinite(Number(plan.dataset.cutoff)) && Number(plan.dataset.cutoff) > 0
\t\t\t) : [];
\t\t\tconst summary = document.createElement("small");
\t\t\tsummary.className = "bm-calc__plans";
\t\t\treturn { row, cell, plans, original: cell ? [...cell.childNodes] : [], summary };
\t\t});
\t\tconst comparablePlans = rows.reduce((count, { plans }) => count + plans.length, 0);
\t\tif (comparablePlans === 0) return null;
\t\tconst label = document.createElement("label");
\t\tlabel.className = "bm-calc__filter";
\t\tconst checkbox = document.createElement("input");
\t\tcheckbox.type = "checkbox";
\t\tlabel.append(checkbox, "내 가점이 지난 최저 당첨 가점 이상인 주택형만 보기");
\t\tconst status = document.createElement("p");
\t\tstatus.className = "bm-calc__match";
\t\tstatus.setAttribute("role", "status");
\t\ttable.before(label, status);
\t\tlet score = null;
\t\tfunction render(total) {
\t\t\tscore = total;
\t\t\tcheckbox.disabled = total === null;
\t\t\tif (checkbox.disabled) checkbox.checked = false;
\t\t\tconst filtered = checkbox.checked;
\t\t\tconst wasFiltered = table.classList.contains("is-filtered");
\t\t\ttable.classList.toggle("is-filtered", filtered);
\t\t\tlet complexes = 0;
\t\t\tlet planCount = 0;
\t\t\tfor (const { row, cell, plans, original, summary } of rows) {
\t\t\t\tconst reached = plans.filter((plan) =>
\t\t\t\t\tplan.classList.toggle("is-reached", total !== null && total >= Number(plan.dataset.cutoff))
\t\t\t\t);
\t\t\t\trow.hidden = filtered && reached.length === 0;
\t\t\t\tif (!plans.length) continue;
\t\t\t\tif (reached.length) complexes++;
\t\t\t\tplanCount += reached.length;
\t\t\t\tsummary.remove();
\t\t\t\tif (filtered) {
\t\t\t\t\tcell.replaceChildren(...reached.flatMap((plan, index) =>
\t\t\t\t\t\tindex ? [", ", plan.cloneNode(true)] : [plan.cloneNode(true)]
\t\t\t\t\t));
\t\t\t\t} else {
\t\t\t\t\tif (wasFiltered) cell.replaceChildren(...original);
\t\t\t\t\tif (total !== null) {
\t\t\t\t\t\tsummary.textContent = \`\${plans.length}개 주택형 중 \${reached.length}개\${reached.length ? \` · \${reached.map((plan) => plan.dataset.plan).join(", ")}\` : ""}\`;
\t\t\t\t\t\tcell.append(summary);
\t\t\t\t\t}
\t\t\t\t}
\t\t\t}
\t\t\ttable.hidden = filtered && complexes === 0;
\t\t\tconst counts = \`\${complexes}개 단지 · \${planCount}개 주택형\`;
\t\t\tif (total === null) status.textContent = "필수 항목 세 가지를 선택하면 지난 당첨 가점과 비교할 수 있습니다.";
\t\t\telse if (table.hidden) status.textContent = \`최근 한 달 공개 결과 중 해당 주택형이 없습니다. (\${counts})\`;
\t\t\telse if (filtered) status.textContent = \`지난 최저 당첨 가점이 내 가점 \${total}점 이하인 \${counts}만 표시합니다.\`;
\t\t\telse status.textContent = \`비교 가능한 \${comparablePlans}개 주택형 중 지난 최저 당첨 가점이 내 가점 \${total}점 이하인 곳은 \${counts}입니다.\`;
\t\t}
\t\tfunction revealTarget() {
\t\t\tif (!checkbox.checked) return;
\t\t\trequestAnimationFrame(() => {
\t\t\t\tconst target = table.querySelector("tbody tr:target");
\t\t\t\tif (!checkbox.checked || !target || !(target.hidden || table.hidden)) return;
\t\t\t\tcheckbox.checked = false;
\t\t\t\trender(score);
\t\t\t\ttarget.scrollIntoView();
\t\t\t});
\t\t}
\t\tcheckbox.addEventListener("change", () => render(score));
\t\twindow.addEventListener("hashchange", revealTarget);
\t\twindow.addEventListener("popstate", revealTarget);
\t\twindow.addEventListener("pageshow", revealTarget);
\t\treturn render;
\t}
\tfunction bindPlanPrice(form, run) {
\t\tconst bridge = document.querySelector(".bm-plan-bridge");
\t\tconst funds = bridge.querySelector("input");
\t\tconst status = bridge.querySelector('[role="status"]');
\t\tlet price = null;
\t\tfunction syncPrice() {
\t\t\tconst match = /^#plan-price=([1-9]\\d*)$/.exec(location.hash);
\t\t\tlet next = match ? Number(match[1]) : null;
\t\t\tif (location.hash === "#loan-didimdol" || location.hash === "#loan-jeonse") {
\t\t\t\tif (!Object.hasOwn(history.state ?? {}, "blogPlanPrice")) {
\t\t\t\t\thistory.replaceState({ ...history.state, blogPlanPrice: price }, "");
\t\t\t\t}
\t\t\t\tnext = history.state.blogPlanPrice;
\t\t\t}
\t\t\tif (!Number.isSafeInteger(next) || next <= 0 || !Number.isSafeInteger(next * 10000)) next = null;
\t\t\tif (price === next) return;
\t\t\tprice = next;
\t\t\tfunds.value = "";
\t\t\tfunds.removeAttribute("aria-invalid");
\t\t\tstatus.textContent = "";
\t\t\tform.elements.amount.value = form.elements.amount.defaultValue;
\t\t\tbridge.hidden = price === null;
\t\t\tform.hidden = price !== null;
\t\t\tdocument.getElementById("bm-plan-price").textContent = price === null ? "" : \`선택한 주택형 최고 분양가 \${price.toLocaleString("ko-KR")}만원\`;
\t\t\trun();
\t\t}
\t\twindow.addEventListener("hashchange", syncPrice);
\t\twindow.addEventListener("popstate", syncPrice);
\t\twindow.addEventListener("pageshow", syncPrice);
\t\tsyncPrice();
\t\tform.elements.amount.addEventListener("input", () => { status.textContent = ""; });
\t\tfunds.addEventListener("input", () => {
\t\t\tform.hidden = true;
\t\t\tstatus.textContent = "";
\t\t\tfunds.removeAttribute("aria-invalid");
\t\t});
\t\tbridge.querySelector("button").addEventListener("click", () => {
\t\t\tif (!funds.validity.valid || !Number.isSafeInteger(funds.valueAsNumber)) {
\t\t\t\tstatus.textContent = "자기자금을 0만원 이상의 정수로 입력해 주세요.";
\t\t\t\tfunds.setAttribute("aria-invalid", "true");
\t\t\t\tfunds.focus();
\t\t\t\treturn;
\t\t\t}
\t\t\tconst remainder = Math.max(0, price - funds.valueAsNumber);
\t\t\tform.hidden = remainder === 0;
\t\t\tif (!remainder) {
\t\t\t\tstatus.textContent = "자기자금으로 이 분양가를 충당할 수 있습니다. 남은 분양 대금은 0원입니다.";
\t\t\t\treturn;
\t\t\t}
\t\t\tform.elements.amount.value = String(remainder);
\t\t\trun();
\t\t\tstatus.textContent = \`차액 \${remainder.toLocaleString("ko-KR")}만원을 대출 금액에 적용했습니다.\`;
\t\t\tform.elements.amount.focus();
\t\t});
\t}
\tconst calculators = {
\t\tloan(form, out) {
\t\t\tconst guidance = {
\t\t\t\tamount: "대출 금액을 1만원 이상의 정수로 입력해 주세요.",
\t\t\t\trate: "연 이자율을 0~30% 범위에서 소수 둘째 자리까지 입력해 주세요. 무이자는 0을 입력하세요.",
\t\t\t\tyears: "대출 기간을 1~50년 범위의 정수로 입력해 주세요.",
\t\t\t};
\t\t\tlet valid = true;
\t\t\tfor (const [name, message] of Object.entries(guidance)) {
\t\t\t\tconst input = form.elements[name];
\t\t\t\tconst invalid = input.value.trim() === "" || !input.validity.valid;
\t\t\t\tconst error = form.querySelector(\`[data-error="\${name}"]\`);
\t\t\t\tinput.setAttribute("aria-invalid", String(invalid));
\t\t\t\terror.textContent = invalid ? message : "";
\t\t\t\terror.hidden = !invalid;
\t\t\t\tif (invalid) valid = false;
\t\t\t}
\t\t\tconst field = (name) => Number(form.elements[name].value);
\t\t\tconst amount = field("amount") * 10000;
\t\t\tconst rate = field("rate") / 1200;
\t\t\tconst months = Math.round(field("years") * 12);
\t\t\tif (!valid || !Number.isFinite(amount) || !(amount > 0) || !(rate >= 0) || !(months >= 1) || months > 600) {
\t\t\t\tout("conditions").textContent = "입력값을 확인해 주세요. 올바른 값을 입력하면 계산 결과가 표시됩니다.";
\t\t\t\tfor (const name of ["monthly", "interest", "total"]) out(name).textContent = "-";
\t\t\t\tout("scenario").textContent = "";
\t\t\t\tout("tables").hidden = true;
\t\t\t\tout("details").open = false;
\t\t\t\tout("schedule-label").textContent = "연차별 상환 내역";
\t\t\t\tout("comparison").replaceChildren();
\t\t\t\tout("schedule").replaceChildren();
\t\t\t\treturn out("conditions").textContent;
\t\t\t}
\t\t\tconst methods = form.elements.method;
\t\t\tconst results = Array.from(methods.options, (option) => repayment(amount, rate, months, option.value));
\t\t\tconst { first, last, interestPaid, years } = results[methods.selectedIndex];
\t\t\tconst selectedLabel = methods.selectedOptions[0].textContent;
\t\t\tout("conditions").textContent = \`적용 조건: \${form.dataset.rateSource || "직접 입력"} · 연 \${field("rate")}% · \${field("years")}년 · \${selectedLabel}\`;
\t\t\tconst higherRate = (Math.round(field("rate") * 100) + 50) / 100;
\t\t\tif (higherRate <= 30) {
\t\t\t\tconst higher = repayment(amount, higherRate / 1200, months, methods.value);
\t\t\t\tout("scenario").textContent = \`같은 \${selectedLabel} 방식에서 금리가 0.5%p 높다면 (연 \${higherRate}%): 첫 달 상환액 \${won(higher.first)} (+\${won(higher.first - first)}), 총 이자 \${won(higher.interestPaid)} (+\${won(higher.interestPaid - interestPaid)}).\`;
\t\t\t} else {
\t\t\t\tout("scenario").textContent = "금리가 0.5%p 높아지면 계산 범위(연 30% 이하)를 벗어납니다.";
\t\t\t}
\t\t\tout("monthly").textContent =
\t\t\t\tmethods.value === "annuity"
\t\t\t\t\t? won(first)
\t\t\t\t\t: methods.value === "principal"
\t\t\t\t\t\t? \`첫 달 \${won(first)}, 마지막 달 \${won(last)}\`
\t\t\t\t\t\t: \`매달 이자 \${won(first)}, 만기 달 원금과 이자 \${won(last)}\`;
\t\t\tout("interest").textContent = won(interestPaid);
\t\t\tout("total").textContent = won(amount + interestPaid);
\t\t\tout("comparison").replaceChildren(...results.map((result, index) =>
\t\t\t\trepaymentRow(methods.options[index].textContent, [result.first, result.last, result.interestPaid])
\t\t\t));
\t\t\tout("schedule-label").textContent = \`\${selectedLabel} 연차별 상환 내역 (\${years.length}년)\`;
\t\t\tout("schedule").replaceChildren(
\t\t\t\t...years.map((year, index) => repaymentRow(\`\${index + 1}년차\`, [year.principal, year.interest, year.balance])),
\t\t\t);
\t\t\tout("tables").hidden = false;
\t\t\treturn \`\${out("conditions").textContent}. 첫 달 상환액 \${won(first)}. 총 이자 \${out("interest").textContent}, 총 상환액 \${out("total").textContent}.\`;
\t\t},
\t\tscore(form, out) {
\t\t\tconst complete = ["homeless", "family", "account"].every((name) => form.elements[name].value !== "");
\t\t\tout("conditions").textContent = complete ? "" : "필수 항목 세 가지를 모두 선택하면 총점과 주택형별 비교 결과가 표시됩니다.";
\t\t\tif (!complete) {
\t\t\t\tfor (const name of ["homeless", "family", "account", "total"]) out(name).textContent = "-";
\t\t\t\treturn null;
\t\t\t}
\t\t\tconst field = (name) => Number(form.elements[name].value);
\t\t\tconst account = Math.min(17, field("account") + field("spouse"));
\t\t\tconst total = field("homeless") + field("family") + account;
\t\t\tout("homeless").textContent = \`\${field("homeless")}점\`;
\t\t\tout("family").textContent = \`\${field("family")}점\`;
\t\t\tout("account").textContent = \`\${account}점\`;
\t\t\tout("total").textContent = \`\${total}점\`;
\t\t\treturn total;
\t\t},
\t};
\tfor (const form of document.querySelectorAll("form.bm-calc")) {
\t\tconst comparisons = [];
\t\tconst result = form.querySelector(".bm-calc__result");
\t\tconst run = (announce = false) => {
\t\t\tconst value = calculators[form.dataset.calc](form, (name) => form.querySelector(\`[data-out="\${name}"]\`));
\t\t\tif (form.dataset.calc === "loan") {
\t\t\t\tresult.setAttribute("aria-label", value);
\t\t\t\tform.querySelector('[role="status"]').textContent = announce ? value : "";
\t\t\t} else {
\t\t\t\tfor (const compare of comparisons) compare(value);
\t\t\t}
\t\t};
\t\tform.addEventListener("input", (event) => {
\t\t\tif (["rate", "years", "method"].includes(event.target.name)) delete form.dataset.rateSource;
\t\t\trun(true);
\t\t});
\t\tform.addEventListener("submit", (event) => event.preventDefault());
\t\tdocument.addEventListener("DOMContentLoaded", () => {
\t\t\tif (form.dataset.calc === "score") {
\t\t\t\tfor (const table of document.querySelectorAll("table.bm-cutoffs")) {
\t\t\t\t\tconst compare = scoreComparison(table);
\t\t\t\t\tif (compare) comparisons.push(compare);
\t\t\t\t}
\t\t\t}
\t\t\trun();
\t\t});
\t\tif (form.dataset.calc === "loan") {
\t\t\tbindPlanPrice(form, run);
\t\t\tform.querySelector("[data-print-loan]").addEventListener("click", () => {
\t\t\t\trun();
\t\t\t\tprintLoan(form, result);
\t\t\t});
\t\t\tdocument.addEventListener("click", (event) => {
\t\t\t\tconst button = event.target instanceof Element ? event.target.closest("button[data-rate]") : null;
\t\t\t\tif (!button) return;
\t\t\t\tform.dataset.rateSource = button.dataset.rateSource || "공시 금리표";
\t\t\t\tfor (const name of ["rate", "years", "method"]) {
\t\t\t\t\tif (button.dataset[name]) form.elements[name].value = button.dataset[name];
\t\t\t\t}
\t\t\t\tif (!button.dataset.method && form.elements.method.value === "bullet") {
\t\t\t\t\tform.elements.method.value = "annuity";
\t\t\t\t}
\t\t\t\trun();
\t\t\t\tconst target = form.hidden
\t\t\t\t\t? document.querySelector(".bm-plan-bridge input")
\t\t\t\t\t: form.querySelector('input[aria-invalid="true"]') || result;
\t\t\t\ttarget.focus();
\t\t\t});
\t\t}
\t\trun();
\t}
})();`;

export function renderCalculator(kind: "loan" | "score", contentHtml = ""): string {
  let bridge = "";
  let form = "";
  if (kind === "loan") {
    bridge =
      '<section class="bm-plan-bridge" hidden aria-labelledby="bm-plan-price">' +
      '<p id="bm-plan-price" class="bm-plan-bridge__title"></p><p>이 주택형의 최고 공급금액에서 분양 대금에 쓸 자기자금을 뺀 금액을 계산합니다. 옵션 비용과 세금은 별도입니다.</p>' +
      '<label>자기자금(만원)<input type="number" inputmode="numeric" min="0" step="1" required autocomplete="off" aria-describedby="bm-plan-status"></label>' +
      '<button type="button">차액을 대출 금액에 적용</button> <a href="/loan-calculator/">대출 금액 직접 입력</a>' +
      '<p id="bm-plan-status" role="status"></p></section>';
    const links: string[] = [];
    const rateTargets: ReadonlyArray<readonly [string, string]> = [
      ["loan-didimdol", "디딤돌 금리 보기"],
      ["loan-jeonse", "은행별 전세금리 보기"],
    ];
    for (const [id, label] of rateTargets) {
      if (contentHtml.includes(`id="${id}"`)) {
        links.push(`<a href="#${escapeHtml(id)}">${escapeHtml(label)}</a>`);
      }
    }
    const rates =
      links.length > 0
        ? `<nav class="bm-loan-rates" aria-label="대출 금리표 바로가기">${links.join(" ")}</nav>`
        : "";
    form =
      '<form class="bm-calc" data-calc="loan" novalidate>' +
      rates +
      '<div class="bm-calc__fields">' +
      '<label>대출 금액(만원)<input name="amount" type="number" inputmode="numeric" min="1" step="1" value="30000" required aria-describedby="bm-loan-amount-error"><span id="bm-loan-amount-error" data-error="amount" hidden></span></label>' +
      '<label>연 이자율(%)<input name="rate" type="number" inputmode="decimal" min="0" max="30" step="0.01" value="4.5" required aria-describedby="bm-loan-rate-error"><span id="bm-loan-rate-error" data-error="rate" hidden></span></label>' +
      '<label>대출 기간(년)<input name="years" type="number" inputmode="numeric" min="1" max="50" step="1" value="30" required aria-describedby="bm-loan-years-error"><span id="bm-loan-years-error" data-error="years" hidden></span></label>' +
      `<label>상환 방식<select name="method">${calculatorOptions([
        ["annuity", "원리금균등"],
        ["principal", "원금균등"],
        ["bullet", "만기일시"],
      ])}</select></label>` +
      '</div><div class="bm-calc__result" role="group" tabindex="-1"><p data-out="conditions"></p><dl>' +
      '<div><dt>월 상환액</dt><dd data-out="monthly">-</dd></div>' +
      '<div><dt>총 이자</dt><dd data-out="interest">-</dd></div>' +
      '<div><dt>총 상환액</dt><dd data-out="total">-</dd></div>' +
      '</dl><p data-out="scenario"></p></div><span class="screen-reader-text" role="status"></span><div class="bm-calc__tables" data-out="tables" hidden>' +
      '<table><caption>같은 조건의 상환 방식 비교</caption><thead><tr><th scope="col">상환 방식</th><th scope="col">첫 달 상환액</th><th scope="col">마지막 달 상환액</th><th scope="col">총 이자</th></tr></thead><tbody data-out="comparison"></tbody></table>' +
      "<p>실제 선택할 수 있는 상환 방식은 대출 상품에 따라 다릅니다.</p>" +
      '<details data-out="details"><summary data-out="schedule-label">연차별 상환 내역</summary>' +
      '<table><caption>연차별 상환 내역</caption><thead><tr><th scope="col">연차</th><th scope="col">갚은 원금</th><th scope="col">낸 이자</th><th scope="col">남은 원금</th></tr></thead><tbody data-out="schedule"></tbody></table></details>' +
      '<button type="button" data-print-loan>결과 인쇄</button></div></form>';
  } else {
    const homeless: Array<readonly [number, string]> = [
      [0, "주택 소유 또는 만 30세 미만 미혼 (0점)"],
      [2, "1년 미만 (2점)"],
    ];
    const account: Array<readonly [number, string]> = [
      [1, "6개월 미만 (1점)"],
      [2, "6개월 이상 1년 미만 (2점)"],
    ];
    for (let year = 1; year < 15; year++) {
      homeless.push([2 * year + 2, `${year}년 이상 ${year + 1}년 미만 (${2 * year + 2}점)`]);
      account.push([year + 2, `${year}년 이상 ${year + 1}년 미만 (${year + 2}점)`]);
    }
    homeless.push([32, "15년 이상 (32점)"]);
    account.push([17, "15년 이상 (17점)"]);
    const family: Array<readonly [number, string]> = [];
    for (let people = 0; people <= 6; people++) {
      family.push([
        5 * people + 5,
        `${people}명${people === 6 ? " 이상" : ""} (${5 * people + 5}점)`,
      ]);
    }
    const spouse: Array<readonly [number, string]> = [
      [0, "없음 (0점)"],
      [1, "1년 미만 (1점)"],
      [2, "1년 이상 2년 미만 (2점)"],
      [3, "2년 이상 (3점)"],
    ];
    form =
      '<form class="bm-calc" data-calc="score" novalidate><div class="bm-calc__fields">' +
      `<label>무주택 기간 (필수)<select name="homeless" required><option value="">선택해 주세요</option>${calculatorOptions(homeless)}</select></label>` +
      `<label>부양가족 수 (필수)<select name="family" required><option value="">선택해 주세요</option>${calculatorOptions(family)}</select></label>` +
      `<label>청약통장 가입 기간 (필수)<select name="account" required><option value="">선택해 주세요</option>${calculatorOptions(account)}</select></label>` +
      `<label>배우자 청약통장 가입 기간 (선택)<select name="spouse" aria-describedby="bm-spouse-help">${calculatorOptions(spouse)}</select><small id="bm-spouse-help">배우자의 실제 가입 기간을 선택하세요. 절반을 인정해 최대 3점을 더하며, 본인과 합쳐 최대 17점입니다.</small></label>` +
      '</div><div class="bm-calc__result" aria-live="polite"><p data-out="conditions"></p><dl>' +
      '<div><dt>총점(84점 만점)</dt><dd data-out="total">-</dd></div>' +
      '<div><dt>무주택 기간(32점)</dt><dd data-out="homeless">-</dd></div>' +
      '<div><dt>부양가족(35점)</dt><dd data-out="family">-</dd></div>' +
      '<div><dt>청약통장(17점)</dt><dd data-out="account">-</dd></div>' +
      "</dl></div></form>";
  }
  const fallback =
    kind === "loan"
      ? '<style>.bm-calc[data-calc="loan"] { display: none; }</style><p>자바스크립트가 꺼져 있습니다. 아래 금리표에서 연 이자율을 확인한 뒤 <a href="#loan-manual">월 상환액을 직접 계산하는 방법</a>을 따라 해 보세요.</p>'
      : "<p>계산기는 자바스크립트를 켜야 동작합니다. 아래 표로 직접 계산할 수 있습니다.</p>";
  return `${bridge}${form}<noscript>${fallback}</noscript><script>${BLOG_CALCULATOR_JS}</script>`;
}

// --- Search helpers (ported from blog-opendata.php) ----------------------------------------------

export function blogDataSearchRegion(compactQuery: string): string | null {
  const match = /^(.+?)(?:아파트)?청약일정$/u.exec(compactQuery);
  if (!match) return null;
  const candidate = match[1] ?? "";
  for (const [region, aliases] of Object.entries(BLOG_SUPPLY_REGIONS)) {
    if (candidate === region || aliases.includes(candidate)) {
      return region;
    }
  }
  return null;
}

export function blogDataSearchTool(
  compactQuery: string,
  pages: ReadonlyMap<string, PostRow>,
): PostRow | null {
  let slug: string | null = null;
  switch (compactQuery) {
    case "청약일정":
    case "아파트청약일정":
      slug = "housing-subscription-schedule";
      break;
    case "청약가점계산기":
    case "청약점수계산기":
    case "청약가점계산":
      slug = "housing-subscription-score";
      break;
    case "대출이자계산기":
    case "상환액계산기":
    case "대출상환액계산기":
    case "월상환액계산기":
      slug = "loan-calculator";
      break;
    default:
      if (blogDataSearchRegion(compactQuery)) {
        slug = "housing-subscription-schedule";
      }
      break;
  }
  if (!slug) return null;
  const page = pages.get(slug);
  return page && page.status === "publish" && page.is_password_protected === 0 ? page : null;
}

function parseComplexesJson(raw: string | null): ComplexIndexEntry[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const result: ComplexIndexEntry[] = [];
    for (const item of parsed) {
      if (
        typeof item === "object" &&
        item !== null &&
        "name" in item &&
        "key" in item &&
        "id" in item &&
        typeof item.name === "string" &&
        typeof item.key === "string" &&
        typeof item.id === "string"
      ) {
        result.push({ name: item.name, key: item.key, id: item.id });
      }
    }
    return result;
  } catch {
    return null;
  }
}

export function blogDataComplexResults(
  rawQuery: string,
  siteUrl: string,
  blocks: ReadonlyMap<string, OpenDataBlockRow>,
  pages: ReadonlyMap<string, PostRow>,
): SearchLink[] {
  let query = rawQuery.trim();
  const sections: Array<{ block: OpenDataBlockName; slug: string; label: string }> = [
    { block: "housing-schedule", slug: "housing-subscription-schedule", label: "청약 일정" },
    { block: "housing-scores", slug: "housing-subscription-score", label: "당첨 가점" },
  ];
  let prefix = "";
  const intentMatch =
    /^(.+?)\s*(청약\s*일정|일정|당첨자\s*발표|당첨\s*발표|발표|당첨\s*가점|가점|(?:1\s*순위\s*)?경쟁률|분양가)$/u.exec(
      query,
    );
  if (intentMatch) {
    query = (intentMatch[1] ?? "").trim();
    const intent = blogDataSearchKey(intentMatch[2] ?? "");
    if (intent.endsWith("가점")) {
      const idx = sections.findIndex((s) => s.block === "housing-schedule");
      if (idx !== -1) sections.splice(idx, 1);
    } else {
      const idx = sections.findIndex((s) => s.block === "housing-scores");
      if (idx !== -1) sections.splice(idx, 1);
      const sched = sections.find((s) => s.block === "housing-schedule");
      if (sched) {
        if (intent.endsWith("발표")) {
          prefix = "housing-winners-";
          sched.label = "당첨자 발표";
        } else if (intent.endsWith("경쟁률")) {
          prefix = "housing-closed-";
          sched.label = "1순위 경쟁률";
        } else if (intent === "분양가") {
          prefix = "housing-price-";
          sched.label = "주택형별 최고 분양가";
        } else {
          prefix = "housing-week-";
        }
      }
    }
  }

  const key = blogDataSearchKey(query);
  const tokens = query
    .toLowerCase()
    .split(/\s+/u)
    .filter((t) => t.length > 0);
  const isDigits = /^[0-9]+$/.test(key);
  const baseUrl = siteUrl.replace(/\/+$/, "");
  const exact: SearchLink[] = [];
  const partial: SearchLink[] = [];

  for (const section of sections) {
    const page = pages.get(section.slug);
    const data = blocks.get(section.block);
    if (!page || page.status !== "publish" || page.is_password_protected === 1 || !data) {
      continue;
    }
    const entries =
      prefix !== ""
        ? blogDataComplexIndex(data.html, prefix)
        : (parseComplexesJson(data.complexes_json) ?? blogDataComplexIndex(data.html));
    const nameCounts = new Map<string, number>();
    if (prefix === "housing-price-") {
      for (const entry of entries) {
        nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
      }
    }
    for (const entry of entries) {
      const nameKey = blogDataSearchKey(entry.name);
      if (isDigits) {
        if (!entry.key.split("-").includes(key)) continue;
      } else if (tokens.length === 0 || tokens.some((tok) => !nameKey.includes(tok))) {
        continue;
      }
      const notice = (nameCounts.get(entry.name) ?? 0) > 1 ? ` · 공고 ${entry.key}` : "";
      const link: SearchLink = {
        url: `${baseUrl}/${section.slug}/#${entry.id}`,
        title: `${entry.name}${notice} · ${section.label}`,
      };
      if (nameKey === key) exact.push(link);
      else partial.push(link);
    }
  }
  return [...exact, ...partial];
}

// --- Tool hub pages (ported from blog-magazine.php) ----------------------------------------------

export function bmToolIntents(slug: string): readonly FinanceIntent[] | null {
  switch (slug) {
    case "housing-subscription-schedule":
      return ["schedule", "score"];
    case "housing-subscription-score":
      return ["score", "schedule"];
    case "loan-calculator":
      return ["loan"];
    default:
      return null;
  }
}

export function bmToolRelatedPosts(
  slug: string,
  candidates: readonly PostRow[],
  limit = 6,
): PostRow[] {
  const intents = bmToolIntents(slug);
  if (!intents || limit <= 0) {
    return [];
  }
  const buckets: PostRow[][] = intents.map(() => []);
  for (const candidate of candidates) {
    const subject = plainText(`${candidate.title} ${candidate.excerpt}`);
    const intent = blogFinanceIntent(subject);
    if (!intent) continue;
    const rank = intents.indexOf(intent);
    if (rank === -1) continue;
    buckets[rank]?.push(candidate);
  }
  const selected: PostRow[] = [];
  for (const group of buckets) {
    for (const post of group) {
      selected.push(post);
      if (selected.length >= limit) {
        return selected;
      }
    }
  }
  return selected;
}

/** Render the homepage schedule/tools highlight box. */
export function renderHomeScheduleSection(
  siteUrl: string,
  schedulePage: PostRow | null | undefined,
  scheduleBlock: OpenDataBlockRow | null | undefined,
  pages: ReadonlyMap<string, PostRow>,
  nowMs: number = Date.now(),
): string {
  if (!schedulePage || schedulePage.status !== "publish") {
    return "";
  }
  const baseUrl = siteUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/housing-subscription-schedule/`;
  const lead = blogCurrentScheduleLead(scheduleBlock, nowMs);
  let html = `<section class="bm-home-schedule"><h2><a href="${escapeHtml(url)}">아파트 청약 일정 보기</a></h2>`;
  if (lead !== null && scheduleBlock) {
    html += `<p>${escapeHtml(lead)}</p>`;
    const todayIso = toKstParts(nowMs).isoDate;
    const notices = blogHomeScheduleNotices(scheduleBlock.html, todayIso);
    if (notices.length > 0) {
      const checkedParts = toKstParts(scheduleBlock.checked_at);
      const checkedLabel = `${checkedParts.month}월 ${checkedParts.day}일 ${String(checkedParts.hour).padStart(2, "0")}:${String(checkedParts.minute).padStart(2, "0")}`;
      html += `<p class="bm-home-notices-title" id="bm-home-notices-title">가까운 접수 일정 <span>청약홈 · ${escapeHtml(checkedLabel)} 확인</span></p>`;
      html += `<ul class="bm-home-notices" aria-labelledby="bm-home-notices-title">`;
      for (const notice of notices) {
        html += `<li><a href="${escapeHtml(`${url}#${notice.id}`)}">${escapeHtml(notice.name)}</a><span>${escapeHtml(notice.dates)} · ${escapeHtml(notice.label)}</span></li>`;
      }
      html += "</ul>";
    }
  }
  const toolSpecs: ReadonlyArray<readonly [string, string, string]> = [
    ["housing-subscription-score", "청약 가점 계산기", "내 가점과 최근 당첨 가점 비교"],
    ["loan-calculator", "대출 이자 계산기", "디딤돌·전세 금리 월 상환액"],
  ];
  const tools: string[] = [];
  for (const [slug, title, hint] of toolSpecs) {
    const p = pages.get(slug);
    if (p && p.status === "publish" && p.is_password_protected === 0) {
      tools.push(
        `<li><a href="${escapeHtml(`${baseUrl}/${slug}/`)}"><strong>${escapeHtml(title)}</strong> · ${escapeHtml(hint)}</a></li>`,
      );
    }
  }
  if (tools.length > 0) {
    html += `<ul class="bm-home-tools">${tools.join("")}</ul>`;
  }
  html += "</section>";
  return html;
}

export function stripHtmlTagsForText(html: string): string {
  return stripTags(html);
}
