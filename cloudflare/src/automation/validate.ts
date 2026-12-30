import { WEB_SOURCE_HEADERS } from "./collect";
import type { SourceConfig, WorkerSettings } from "./env";
import { requestBytes, WorkerError } from "./http";
import { extractMarkdownLinks } from "./markdown";
import type { Article } from "./schema";
import type { CfBlogStore } from "./storage";

// Reader-facing text must look like a normal post: no storage identities, hashes or pipeline terms.
const INTERNAL_TERMS =
  /\b[a-f0-9]{32,}\b|문서 식별자|프롬프트|provenance|sha-?256|content ?hash|source ?id|evidence/i;
const FUTURE_TOLERANCE_MS = 10 * 60_000;
const REACHABILITY_ATTEMPTS = 2;
const REACHABILITY_RETRY_DELAY_MS = 500;

/** Section headings missing a kept source URL, including the introductory prose chunk. */
export function unlinkedSections(article: Article): readonly string[] {
  return article.markdown.split(/^##? /m).flatMap((section, index) => {
    if (!section.trim() || article.sources.some((s) => section.includes(s.url))) return [];
    return [index === 0 ? "(도입)" : (section.split("\n")[0]?.trim() ?? "")];
  });
}

/** Offline checks on everything that becomes public; also the gate for already-approved articles. */
export function checkPublicContent(article: Article, settings: WorkerSettings): void {
  const document = JSON.stringify(article);
  for (const secret of [
    settings.LLM_API_KEY,
    settings.DATA_GO_KR_SERVICE_KEY,
    settings.SLACK_BOT_TOKEN,
    settings.T3_DEFECT_WEBHOOK_URL,
    settings.T3_DEFECT_WEBHOOK_HMAC_SECRET,
  ]) {
    if (secret && document.includes(secret)) throw new WorkerError("secret-in-output");
  }
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(document)) {
    throw new WorkerError("secret-in-output");
  }
  if (/<|>|!\[|(?:javascript|data|vbscript)\s*:/i.test(article.markdown)) {
    throw new WorkerError("unsafe-markdown");
  }
  const fields = [
    article.title,
    article.description,
    ...article.tags,
    ...(article.keyPoints ?? []),
    ...(article.illustrations?.flatMap((brief) => [brief.alt, brief.caption]) ?? []),
  ];
  if (fields.some((field) => /[<>]/.test(field))) throw new WorkerError("unsafe-markdown");
  const prose = article.sources.reduce(
    (text, source) => text.replaceAll(source.url, ""),
    [...fields, article.markdown].join("\n"),
  );
  const identities = [
    article.id,
    article.generation.model,
    article.generation.promptVersion,
    settings.LLM_MODEL,
    ...settings.LLM_FALLBACK_MODEL,
    ...settings.DEEP_RESEARCH_MODELS,
    ...article.sources.flatMap((source) => [source.sourceId, source.contentHash]),
  ];
  if (INTERNAL_TERMS.test(prose) || identities.some((value) => value && prose.includes(value))) {
    throw new WorkerError("internal-metadata-in-output");
  }
}

/** Check Markdown citations before probing their source URLs. */
export function citationLinks(article: Article): ReadonlySet<string> {
  const cited = new Set(article.sources.map((s) => s.url));
  const links = new Set<string>();
  const extracted = extractMarkdownLinks(article.markdown);
  for (const href of extracted) {
    if (!cited.has(href)) throw new WorkerError("unsupported-link");
    links.add(href);
  }
  if (links.size !== cited.size) throw new WorkerError("missing-citation-link");
  return links;
}

function pauseReachability(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function probeCitationUrl(
  url: string,
  format: SourceConfig["sources"][number]["format"] | undefined,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<void> {
  const webSource = format === "news" || format === "reference";
  for (let attempt = 1; ; attempt++) {
    try {
      await requestBytes(
        url,
        {
          timeout: settings.HTTP_TIMEOUT_MS,
          maxBytes: webSource ? settings.NEWS_MAX_BYTES : settings.SOURCE_MAX_BYTES,
          signal,
          redirects: "same-domain",
        },
        webSource ? { headers: WEB_SOURCE_HEADERS } : {},
      );
      return;
    } catch (error) {
      const transient = error instanceof WorkerError && error.transient;
      if (signal.aborted || !transient || attempt >= REACHABILITY_ATTEMPTS) throw error;
      if (!(await pauseReachability(REACHABILITY_RETRY_DELAY_MS * attempt, signal))) {
        throw error;
      }
    }
  }
}

export async function validateArticle(
  article: Article,
  context: {
    readonly store: CfBlogStore;
    readonly config: SourceConfig;
    readonly settings: WorkerSettings;
  },
  signal: AbortSignal,
): Promise<Article> {
  checkPublicContent(article, context.settings);
  const formats = new Map(context.config.sources.map((s) => [s.url, s.format]));
  for (const citation of article.sources) {
    if (!formats.has(citation.url)) throw new WorkerError("unsupported-source");
    const source = await context.store.getSource(citation.sourceId, signal);
    if (!source) throw new WorkerError("missing-source");
    const age = Date.now() - Date.parse(source.publishedAt ?? source.fetchedAt);
    if (age < -FUTURE_TOLERANCE_MS || age > context.settings.SOURCE_MAX_AGE_HOURS * 3_600_000) {
      throw new WorkerError("stale-source");
    }
    if (
      !article.evidence.some((e) => e.sourceId === source.id && source.content.includes(e.quote))
    ) {
      throw new WorkerError("unsupported-evidence");
    }
  }
  for (const url of citationLinks(article)) {
    await probeCitationUrl(url, formats.get(url), context.settings, signal);
  }
  if (unlinkedSections(article).length) throw new WorkerError("section-without-evidence-link");
  return article;
}
