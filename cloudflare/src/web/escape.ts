const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  hellip: "…",
  middot: "·",
  ndash: "–",
  mdash: "-",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  laquo: "«",
  raquo: "»",
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replaceAll("<", "\\u003C").replaceAll(">", "\\u003E");
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    const named = NAMED_ENTITIES[entity];
    return named ?? full;
  });
}

/** Strips HTML/script/style tags cleanly (parity with WordPress wp_strip_all_tags). */
export function stripTags(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, "");
}

/** Plain text with HTML entities decoded and whitespace normalized. */
export function plainText(html: string): string {
  return decodeHtmlEntities(stripTags(html));
}

/** Normalize whitespace to single spaces after converting to plain text. */
export function compactWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** Strip WordPress shortcodes such as [blog_data name="..."] while preserving [[escaped]]. */
export function stripShortcodes(content: string): string {
  return content
    .replace(/\[\[([a-zA-Z0-9_-]+(?:\s+[^\]]*)?)\]\]/g, "[$1]")
    .replace(/\[blog_data\b[^\]]*\]/g, "");
}

/** Trim text to approximately maxWords whitespace-separated tokens. */
export function trimWords(text: string, maxWords: number, more = "…"): string {
  const cleaned = compactWhitespace(plainText(text));
  if (!cleaned) {
    return "";
  }
  const words = cleaned.split(" ");
  if (words.length <= maxWords) {
    return cleaned;
  }
  return words.slice(0, maxWords).join(" ") + more;
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
    (code >= 0x2e80 && code <= 0xa4cf) || // CJK Radicals..Yi
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xfe10 && code <= 0xfe6f) || // Vertical/Small forms
    (code >= 0xff00 && code <= 0xff60) || // Fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * Truncates text to a display column width (CJK/Hangul chars count as width 2, ASCII as width 1),
 * matching PHP mb_strimwidth behavior.
 */
export function truncateWidth(text: string, maxWidth: number, marker = "…"): string {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += isWideCodePoint(code) ? 2 : 1;
  }
  if (width <= maxWidth) {
    return text;
  }
  let markerWidth = 0;
  for (const ch of marker) {
    const code = ch.codePointAt(0) ?? 0;
    markerWidth += isWideCodePoint(code) ? 2 : 1;
  }
  const budget = Math.max(0, maxWidth - markerWidth);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const w = isWideCodePoint(code) ? 2 : 1;
    if (used + w > budget) {
      break;
    }
    out += ch;
    used += w;
  }
  return out + marker;
}

export interface KstParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly isoDate: string; // YYYY-MM-DD
}

export function parseTimestampMs(input: string | number | Date): number {
  if (input instanceof Date) {
    return input.getTime();
  }
  if (typeof input === "number") {
    // Heuristic: values under 10^11 are Unix seconds.
    return input < 100_000_000_000 ? input * 1000 : input;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return Number.NaN;
  }
  // Treat SQL/WP GMT datetime strings without zone as UTC.
  const normalized =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
      ? trimmed.replace(" ", "T") + "Z"
      : trimmed;
  return Date.parse(normalized);
}

export function toKstParts(input: string | number | Date): KstParts {
  const ms = parseTimestampMs(input);
  const shifted = new Date(Number.isFinite(ms) ? ms + KST_OFFSET_MS : Date.now() + KST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    isoDate: `${year}-${pad(month)}-${pad(day)}`,
  };
}

/** Korean date string, e.g. "2026년 12월 24일" or "12월 24일" when includeYear is false. */
export function formatKstDate(input: string | number | Date, includeYear = true): string {
  const p = toKstParts(input);
  return includeYear ? `${p.year}년 ${p.month}월 ${p.day}일` : `${p.month}월 ${p.day}일`;
}

/** Korean date+time string in KST, e.g. "2026년 12월 24일 09:30". */
export function formatKstDateTime(input: string | number | Date, includeYear = true): string {
  const p = toKstParts(input);
  const hh = String(p.hour).padStart(2, "0");
  const mm = String(p.minute).padStart(2, "0");
  const date = includeYear ? `${p.year}년 ${p.month}월 ${p.day}일` : `${p.month}월 ${p.day}일`;
  return `${date} ${hh}:${mm}`;
}

export function formatKstTime(input: string | number | Date): string {
  const p = toKstParts(input);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** Formats timestamp as W3C / RFC 3339 with +09:00 offset (matching wp_date(DATE_W3C)). */
export function toW3c(input: string | number | Date): string {
  const p = toKstParts(input);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+09:00`;
}

/** Returns Monday YYYY-MM-DD of the KST week containing `input`. */
export function kstMondayOfWeek(input: string | number | Date): string {
  const p = toKstParts(input);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const diff = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + diff);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Unsigned 32-bit CRC32 (matches 64-bit PHP crc32() for deterministic cover palettes). */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const TEXT_ENCODER = new TextEncoder();

export function crc32(text: string): number {
  const bytes = TEXT_ENCODER.encode(text);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = entry ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Safe HTTP/HTTPS URL validator returning empty string if invalid. */
export function safeHttpUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

/** Encode a single URL path segment preserving already-safe ASCII slugs. */
export function encodeSlugPath(slug: string): string {
  return encodeURIComponent(slug);
}

export function normalizeSiteUrl(siteUrl: string): string {
  return siteUrl.replace(/\/+$/, "");
}

export function isValidPageNum(raw: string | undefined): number | null {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}
