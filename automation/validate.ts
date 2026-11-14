import type { Article, BlogStore } from "../src/core";
import type { Settings, SourceConfig } from "./config";
import { request, WorkerError } from "./http";

export async function validateArticle(
  article: Article,
  context: { readonly store: BlogStore; readonly config: SourceConfig; readonly env: Settings },
  signal: AbortSignal,
) {
  const document = JSON.stringify(article);
  for (const secret of [
    context.env.LLM_API_KEY,
    context.env.GOOGLE_CLIENT_SECRET,
    context.env.GOOGLE_REFRESH_TOKEN,
  ]) {
    if (secret && document.includes(secret)) throw new WorkerError("secret-in-output");
  }
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(document)) {
    throw new WorkerError("secret-in-output");
  }
  const urls = new Set(context.config.sources.map((s) => s.url));
  const cited = new Set(article.sources.map((s) => s.url));
  for (const citation of article.sources) {
    if (!urls.has(citation.url)) throw new WorkerError("unsupported-source");
    const source = context.store.content.getSource(citation.sourceId);
    if (!source) throw new WorkerError("missing-source");
    const age = Date.now() - Date.parse(source.publishedAt ?? source.fetchedAt);
    if (age < 0 || age > context.env.SOURCE_MAX_AGE_HOURS * 3600000) {
      throw new WorkerError("stale-source");
    }
    if (!article.evidence.some((e) => e.sourceId === source.id && source.content.includes(e.quote)))
      throw new WorkerError("unsupported-evidence");
  }
  if (/<|>|!\[|\{|\}|(?:javascript|data|vbscript)\s*:/i.test(article.markdown)) {
    throw new WorkerError("unsafe-markdown");
  }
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
  for (const url of links) {
    await request(url, {
      timeout: context.env.HTTP_TIMEOUT_MS,
      maxBytes: context.env.SOURCE_MAX_BYTES,
      signal,
    });
  }
  // Every prose section has a citation; quote membership is checked here and by core.
  for (const section of article.markdown.split(/^##? /m).filter((s) => s.trim())) {
    if (!article.sources.some((s) => section.includes(s.url))) {
      throw new WorkerError("section-without-evidence-link");
    }
  }
  return article;
}
