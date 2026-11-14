const ALLOWED_TAGS = new Set([
  "h2",
  "h3",
  "h4",
  "p",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "strong",
  "em",
  "del",
  "a",
  "hr",
  "br",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);

function escapeHtmlText(input: string): string {
  return input.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sanitizeHref(rawHref: string): string | null {
  const trimmed = rawHref.replace(/&amp;/g, "&").trim();
  if (trimmed.startsWith("#") || trimmed.startsWith("/")) {
    return trimmed.replace(/"/g, "&quot;");
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString().replace(/"/g, "&quot;");
  } catch {
    return null;
  }
}

function sanitizeRenderedHtml(html: string): string {
  // Replace h1 in article markdown with h2 so page h1 remains unique
  const demoted = html.replace(/<h1(\b[^>]*)>/gi, "<h2$1>").replace(/<\/h1>/gi, "</h2>");

  return demoted.replace(
    /<(\/?)([a-zA-Z0-9-]+)([^>]*)>/g,
    (_full, slash: string, rawTag: string, attrs: string) => {
      const tag = rawTag.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) {
        return "";
      }
      if (slash === "/") {
        return `</${tag}>`;
      }
      if (tag === "a") {
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
        const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
        const safeHref = sanitizeHref(rawHref);
        if (!safeHref) {
          return "<a>";
        }
        const external = safeHref.startsWith("http://") || safeHref.startsWith("https://");
        const relAttr = external ? ' rel="noopener noreferrer"' : "";
        return `<a href="${safeHref}"${relAttr}>`;
      }
      if (tag === "code") {
        const classMatch = /\bclass\s*=\s*"(language-[a-z0-9-]+)"/i.exec(attrs);
        if (classMatch?.[1]) {
          return `<code class="${classMatch[1]}">`;
        }
      }
      return `<${tag}>`;
    },
  );
}

export function renderSafeMarkdown(markdown: string): string {
  const preEscaped = escapeHtmlText(markdown);
  const rawRendered = Bun.markdown.html(preEscaped);
  return sanitizeRenderedHtml(rawRendered);
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
