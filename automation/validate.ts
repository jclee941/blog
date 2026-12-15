import type { Article, BlogStore } from "../src/core";
import type { Settings, SourceConfig } from "./config";
import { request, WorkerError } from "./http";

// Reader-facing text must look like a normal post: no storage identities, hashes or pipeline terms.
const INTERNAL_TERMS =
  /\b[a-f0-9]{32,}\b|문서 식별자|프롬프트|provenance|sha-?256|content ?hash|source ?id|evidence/i;

/** Section headings missing a kept source URL, including the introductory prose chunk. */
export function unlinkedSections(article: Article): readonly string[] {
  return article.markdown.split(/^##? /m).flatMap((section, index) => {
    if (!section.trim() || article.sources.some((s) => section.includes(s.url))) return [];
    return [index === 0 ? "(도입)" : (section.split("\n")[0]?.trim() ?? "")];
  });
}

/** Offline checks on everything that becomes public; also the gate for already-approved articles. */
export function checkPublicContent(article: Article, env: Settings): void {
  const document = JSON.stringify(article);
  for (const secret of [env.LLM_API_KEY, env.WP_APP_PASSWORD]) {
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
    env.LLM_MODEL,
    ...env.LLM_FALLBACK_MODEL,
    ...env.DEEP_RESEARCH_MODELS,
    ...article.sources.flatMap((source) => [source.sourceId, source.contentHash]),
  ];
  if (INTERNAL_TERMS.test(prose) || identities.some((value) => prose.includes(value))) {
    throw new WorkerError("internal-metadata-in-output");
  }
}

/** Check Markdown citations before probing their source URLs. */
export function citationLinks(article: Article): ReadonlySet<string> {
  const cited = new Set(article.sources.map((s) => s.url));
  const links = new Set<string>();
  const rendered = Bun.markdown.render(article.markdown, {
    link(children, meta) {
      if (!cited.has(meta.href)) throw new WorkerError("unsupported-link");
      links.add(meta.href);
      return children;
    },
    image() {
      throw new WorkerError("unsafe-markdown");
    },
  });
  if (!rendered || links.size !== cited.size) throw new WorkerError("missing-citation-link");
  return links;
}

export async function validateArticle(
  article: Article,
  context: { readonly store: BlogStore; readonly config: SourceConfig; readonly env: Settings },
  signal: AbortSignal,
) {
  checkPublicContent(article, context.env);
  const formats = new Map(context.config.sources.map((s) => [s.url, s.format]));
  for (const citation of article.sources) {
    if (!formats.has(citation.url)) throw new WorkerError("unsupported-source");
    const source = context.store.content.getSource(citation.sourceId);
    if (!source) throw new WorkerError("missing-source");
    const age = Date.now() - Date.parse(source.publishedAt ?? source.fetchedAt);
    if (age < 0 || age > context.env.SOURCE_MAX_AGE_HOURS * 3600000) {
      throw new WorkerError("stale-source");
    }
    if (!article.evidence.some((e) => e.sourceId === source.id && source.content.includes(e.quote)))
      throw new WorkerError("unsupported-evidence");
  }
  for (const url of citationLinks(article)) {
    const format = formats.get(url);
    await request(url, {
      timeout: context.env.HTTP_TIMEOUT_MS,
      maxBytes:
        format === "news" || format === "reference"
          ? context.env.NEWS_MAX_BYTES
          : context.env.SOURCE_MAX_BYTES,
      signal,
      redirects: "same-domain",
    });
  }
  // Every prose section has a citation; quote membership is checked here and by core.
  if (unlinkedSections(article).length) throw new WorkerError("section-without-evidence-link");
  return article;
}
