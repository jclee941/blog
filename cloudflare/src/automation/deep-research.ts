import { z } from "zod";
import { fetchSource } from "./collect";
import type { WorkerSettings } from "./env";
import { classifyHttpFetchError, isIpLiteral, timed, WorkerError, workerFailure } from "./http";
import { readPrompt } from "./prompts";
import { record } from "./runlog";
import { HttpUrlSchema } from "./schema";
import type { SourceInput } from "./schema";

const MAX_SSE_BYTES = 8 * 1024 * 1024;
const MAX_RESEARCH_SOURCES = 3;
const MAX_TOTAL_SOURCES = 8;
const MAX_REDIRECT_PROBES = 12;
const MAX_BRIEF_CHARS = 12_000;
const BLOCKING_FINISH_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
]);
const EXCLUDED_HOSTS = new Set([
  "blog.jclee.me",
  "reddit.com",
  "tistory.com",
  "blog.naver.com",
  "cafe.naver.com",
  "youtube.com",
  "youtu.be",
  "x.com",
  "twitter.com",
  "facebook.com",
  "instagram.com",
  "dcinside.com",
  "scribd.com",
  "wikipedia.org",
]);
const EXCLUDED_EXT =
  /\.(?:pdf|hwp|hwpx|zip|rar|7z|xlsx?|docx?|pptx?|png|jpe?g|webp|gif|svg|mp4|mp3)$/i;
const QUOTA_MARKERS = new Set(["rate_limit_exceeded", "quota_exhausted", "resource_exhausted"]);
const RETRYABLE_ROUTE_STATUS = new Set([400, 429, 502, 503]);
const TRAILING_URL_PUNCT = ".,;:!?]}>*";
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s<>'`"\]]+/g;
const KOREAN_PARTICLES = [
  "에서는",
  "으로는",
  "에서도",
  "으로써",
  "으로서",
  "에서",
  "으로",
  "까지",
  "부터",
  "처럼",
  "보다",
  "에는",
  "에도",
  "에게",
  "한테",
  "이랑",
  "라고",
  "라는",
  "이라",
  "은",
  "는",
  "이",
  "가",
  "을",
  "를",
  "의",
  "에",
  "로",
  "과",
  "와",
  "도",
  "만",
  "랑",
  "며",
  "고",
] as const;

const SseEventSchema = z.looseObject({
  error: z.unknown().optional(),
  promptFeedback: z.looseObject({ blockReason: z.string().optional() }).optional(),
  candidates: z
    .array(
      z.looseObject({
        finishReason: z.string().optional(),
        groundingMetadata: z
          .looseObject({
            groundingChunks: z
              .array(
                z.looseObject({
                  web: z
                    .looseObject({
                      uri: z.string().optional(),
                      title: z.string().optional(),
                    })
                    .optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        citationMetadata: z
          .looseObject({
            citationSources: z
              .array(
                z.looseObject({
                  uri: z.string().optional(),
                  title: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        content: z
          .looseObject({
            parts: z
              .array(
                z.looseObject({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

export type ResearchCitation = {
  readonly url: string;
  readonly title: string;
};

export type DeepResearchReport = {
  readonly model: string;
  readonly reportMarkdown: string;
  readonly citations: readonly ResearchCitation[];
};

export type ResearchEnrichment = {
  readonly extraSources: readonly SourceInput[];
  readonly brief: string | null;
};

class DeepResearchRouteError extends WorkerError {
  constructor(
    code: string,
    readonly routeRetryable: boolean,
    detail?: string,
  ) {
    super(code, false, detail);
  }
}

export function deepResearchStreamUrl(baseUrl: string, model: string): string {
  const url = new URL(baseUrl);
  const base = url.pathname.replace(/\/$/, "").replace(/\/v1$/, "");
  url.pathname = `${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`;
  url.search = "?alt=sse";
  return url.href;
}

function stripUnbalancedClosingParen(url: string): string {
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    const ch = url[i];
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth === 0) return url.slice(0, i);
      depth--;
    }
  }
  return url;
}

function trimTrailingUrlPunct(url: string): string {
  let end = url.length;
  while (end > 0 && TRAILING_URL_PUNCT.includes(url[end - 1] ?? "")) {
    end--;
  }
  return url.slice(0, end);
}

function cleanBareUrl(rawUrl: string): string {
  let cleaned = stripUnbalancedClosingParen(rawUrl.trim());
  for (;;) {
    const trimmed = trimTrailingUrlPunct(cleaned);
    if (trimmed !== cleaned) {
      cleaned = stripUnbalancedClosingParen(trimmed);
      continue;
    }
    let strippedParticle = false;
    for (const particle of KOREAN_PARTICLES) {
      if (cleaned.endsWith(particle)) {
        const prefix = cleaned.slice(0, -particle.length);
        const last = prefix.at(-1);
        if (prefix && last !== undefined && last.charCodeAt(0) < 128 && !"/ ?&#=".includes(last)) {
          cleaned = stripUnbalancedClosingParen(prefix);
          strippedParticle = true;
          break;
        }
      }
    }
    if (!strippedParticle) break;
  }
  return cleaned;
}

function normalizeUrl(rawUrl: string, preserveRaw: boolean): string | null {
  const candidate = preserveRaw ? rawUrl.trim() : cleanBareUrl(rawUrl);
  if (!candidate || !HttpUrlSchema.safeParse(candidate).success) return null;
  const parsed = URL.parse(candidate);
  return parsed?.href ?? null;
}

export function extractResearchCitations(
  reportMarkdown: string,
  groundingChunks: readonly {
    readonly uri?: string | undefined;
    readonly title?: string | undefined;
  }[],
  citationSources: readonly {
    readonly uri?: string | undefined;
    readonly title?: string | undefined;
  }[],
): readonly ResearchCitation[] {
  const order: string[] = [];
  const titles = new Map<string, string>();
  const add = (rawUrl: string, rawTitle: string, preserveRaw: boolean) => {
    const url = normalizeUrl(rawUrl, preserveRaw);
    if (!url) return;
    const cleanTitle = rawTitle.replace(/\s+/g, " ").trim();
    if (!titles.has(url)) {
      order.push(url);
      titles.set(url, cleanTitle);
    } else if (!titles.get(url) && cleanTitle) {
      titles.set(url, cleanTitle);
    }
  };

  for (const chunk of groundingChunks) {
    if (chunk.uri) add(chunk.uri, chunk.title ?? "", true);
  }
  const untitledCitations: string[] = [];
  for (const entry of citationSources) {
    if (!entry.uri) continue;
    const title = (entry.title ?? "").trim();
    if (title) add(entry.uri, title, true);
    else untitledCitations.push(entry.uri);
  }

  const spans: Array<readonly [number, number]> = [];
  for (const match of reportMarkdown.matchAll(MARKDOWN_LINK_RE)) {
    const url = match[2];
    const title = match[1] ?? "";
    if (!url) continue;
    spans.push([match.index, match.index + match[0].length]);
    add(url, title, true);
  }
  for (const uri of untitledCitations) {
    add(uri, "", true);
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    parts.push(reportMarkdown.slice(cursor, start), " ");
    cursor = end;
  }
  parts.push(reportMarkdown.slice(cursor));
  const bareText = parts.join("");
  for (const match of bareText.matchAll(BARE_URL_RE)) {
    add(match[0], "", false);
  }

  return order.map((url) => {
    const hostname = URL.parse(url)?.hostname ?? url;
    return { url, title: titles.get(url) || hostname };
  });
}

const StreamErrorObjectSchema = z.looseObject({
  code: z.union([z.number(), z.string()]).optional(),
  message: z.string().optional(),
  status: z.string().optional(),
});

function errorMarkerMatches(error: unknown, markers: ReadonlySet<string>): boolean {
  if (typeof error === "string") {
    const head = error.split(":", 1)[0]?.trim().toLowerCase() ?? "";
    return markers.has(head);
  }
  const parsed = StreamErrorObjectSchema.safeParse(error);
  if (!parsed.success) return false;
  for (const value of [parsed.data.code, parsed.data.message, parsed.data.status]) {
    if (typeof value === "string") {
      const head = value.split(":", 1)[0]?.trim().toLowerCase() ?? "";
      if (markers.has(head)) return true;
    }
  }
  return false;
}

function embeddedStreamError(error: unknown, hadPriorChunks: boolean): DeepResearchRouteError {
  let code: number | null = null;
  const parsed = StreamErrorObjectSchema.safeParse(error);
  if (parsed.success) {
    const rawCode = parsed.data.code;
    if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
      code = rawCode;
    } else if (typeof rawCode === "string" && /^\d+$/.test(rawCode)) {
      code = Number(rawCode);
    }
  }
  if (code === 504) {
    return new DeepResearchRouteError("http-504", false);
  }
  const quota = code === 429 || errorMarkerMatches(error, QUOTA_MARKERS);
  const status = quota ? 429 : code !== null && code >= 400 && code <= 599 ? code : 502;
  const routeRetryable = !hadPriorChunks && RETRYABLE_ROUTE_STATUS.has(status);
  return new DeepResearchRouteError(`http-${status}`, routeRetryable);
}

/**
 * Consume Gemini SSE stream from `:streamGenerateContent?alt=sse`.
 * Safely ignores `:` keep-alive SSE comments and handles embedded error JSON payloads.
 */
export async function consumeDeepResearchSse(
  stream: ReadableStream<Uint8Array>,
  model: string,
): Promise<DeepResearchReport> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const answerParts: string[] = [];
  const groundingChunks: { uri?: string | undefined; title?: string | undefined }[] = [];
  const citationSources: { uri?: string | undefined; title?: string | undefined }[] = [];
  const eventLines: string[] = [];
  let finishReason: string | null = null;
  let sseChunks = 0;
  let doneSeen = false;
  let streamBytes = 0;
  let pendingLine = "";
  let skipLeadingLf = false;

  const consumePayload = (rawPayload: string) => {
    const stripped = rawPayload.trim();
    if (!stripped) return;
    if (stripped === "[DONE]") {
      doneSeen = true;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripped);
    } catch (error) {
      throw new DeepResearchRouteError(
        "invalid-model-output",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
    const parsed = SseEventSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new DeepResearchRouteError("invalid-model-output", false, parsed.error.message);
    }
    const event = parsed.data;
    const hadPriorChunks = sseChunks > 0;
    sseChunks++;
    if (event.error !== undefined && event.error !== null) {
      throw embeddedStreamError(event.error, hadPriorChunks);
    }
    if (event.promptFeedback?.blockReason) {
      throw new DeepResearchRouteError(
        "deep-research-blocked",
        false,
        event.promptFeedback.blockReason,
      );
    }
    const cand = event.candidates?.[0];
    if (!cand) return;
    if (cand.finishReason?.trim()) {
      finishReason = cand.finishReason.trim();
      if (BLOCKING_FINISH_REASONS.has(finishReason)) {
        throw new DeepResearchRouteError("deep-research-blocked", false, finishReason);
      }
    }
    for (const chunk of cand.groundingMetadata?.groundingChunks ?? []) {
      if (chunk.web) groundingChunks.push(chunk.web);
    }
    for (const source of cand.citationMetadata?.citationSources ?? []) {
      citationSources.push(source);
    }
    for (const part of cand.content?.parts ?? []) {
      if (!part.text || part.thought === true) continue;
      answerParts.push(part.text);
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      if (eventLines.length > 0) {
        consumePayload(eventLines.join("\n"));
        eventLines.length = 0;
      }
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      eventLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  };

  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      streamBytes += part.value.byteLength;
      if (streamBytes > MAX_SSE_BYTES) {
        throw new DeepResearchRouteError("http-body-too-large", false);
      }
      let text = decoder.decode(part.value, { stream: true });
      if (!text) continue;
      if (skipLeadingLf) {
        skipLeadingLf = false;
        if (text.startsWith("\n")) {
          text = text.slice(1);
          if (!text) continue;
        }
      }
      if (text.endsWith("\r")) skipLeadingLf = true;
      pendingLine += text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      while (pendingLine.includes("\n")) {
        const newline = pendingLine.indexOf("\n");
        const rawLine = pendingLine.slice(0, newline);
        pendingLine = pendingLine.slice(newline + 1);
        processLine(rawLine);
        if (doneSeen) break;
      }
      if (doneSeen) break;
    }
    if (!doneSeen) {
      let tail = decoder.decode();
      if (skipLeadingLf && tail.startsWith("\n")) {
        tail = tail.slice(1);
      }
      if (tail) pendingLine += tail.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      while (pendingLine.includes("\n")) {
        const newline = pendingLine.indexOf("\n");
        const rawLine = pendingLine.slice(0, newline);
        pendingLine = pendingLine.slice(newline + 1);
        processLine(rawLine);
        if (doneSeen) break;
      }
      if (!doneSeen && pendingLine) processLine(pendingLine);
      if (!doneSeen && eventLines.length > 0) consumePayload(eventLines.join("\n"));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (finishReason !== null) {
    if (finishReason !== "STOP") {
      throw new DeepResearchRouteError("model-output-truncated", false, finishReason);
    }
  } else if (!doneSeen) {
    throw new DeepResearchRouteError("model-empty-response", false, "incomplete-sse-stream");
  }
  const reportMarkdown = answerParts.join("").trim();
  if (!reportMarkdown) {
    throw new DeepResearchRouteError("model-empty-response", false);
  }
  return {
    model,
    reportMarkdown,
    citations: extractResearchCitations(reportMarkdown, groundingChunks, citationSources),
  };
}

async function streamDeepResearchOnce(
  model: string,
  promptText: string,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<DeepResearchReport> {
  if (!settings.LLM_API_KEY) throw new WorkerError("model-not-configured");
  if (signal.aborted) {
    throw new WorkerError("http-timeout-or-cancelled", true);
  }
  const endpoint = deepResearchStreamUrl(settings.LLM_BASE_URL, model);
  let requestSignal: AbortSignal | undefined;
  try {
    requestSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(settings.DEEP_RESEARCH_TIMEOUT_MS),
    ]);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${settings.LLM_API_KEY}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
      }),
      signal: requestSignal,
      redirect: "manual",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new WorkerError(`http-${response.status}`, false);
      }
      throw new DeepResearchRouteError(
        `http-${response.status}`,
        RETRYABLE_ROUTE_STATUS.has(response.status),
      );
    }
    if (!response.body) {
      throw new DeepResearchRouteError("empty-http-body", true);
    }
    return await consumeDeepResearchSse(response.body, model);
  } catch (error) {
    const classified = classifyHttpFetchError(error, {
      signals: [signal, requestSignal],
    });
    if (classified?.code === "http-network-or-redirect") {
      throw new DeepResearchRouteError(classified.code, true, classified.detail);
    }
    if (classified) throw classified;
    throw error;
  }
}

async function runDeepResearchReport(
  keyword: string,
  seedSources: readonly SourceInput[],
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<DeepResearchReport> {
  const { text: instructions } = await readPrompt("deep-research.md", bucket);
  const payload = {
    today: `${new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Seoul",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date())} KST`,
    keyword,
    seedArticles: seedSources.map((source) => ({
      title: source.title,
      url: source.url,
      excerpt: source.content.slice(0, 600),
    })),
  };
  const promptText = `${instructions.trim()}\n\n${JSON.stringify(payload)}`;
  const models = settings.DEEP_RESEARCH_MODELS;
  const lastIndex = models.length - 1;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (!model) continue;
    const label = i === 0 ? "deep-research" : `deep-research@${model}`;
    try {
      return await timed(
        label,
        () => streamDeepResearchOnce(model, promptText, settings, signal),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (i < lastIndex && error instanceof DeepResearchRouteError && error.routeRetryable) {
        continue;
      }
      throw error;
    }
  }
  throw new WorkerError("model-not-configured");
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function isRedirectStubUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  return (
    parsed.pathname.startsWith("/grounding-api-redirect/") &&
    (host === "vertexaisearch.cloud.google.com" || isLoopbackHost(host))
  );
}

export function isExcludedResearchUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed) return true;
  if (EXCLUDED_EXT.test(parsed.pathname)) return true;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "vertexaisearch.cloud.google.com") return true;
  for (const excluded of EXCLUDED_HOSTS) {
    if (host === excluded || host.endsWith(`.${excluded}`)) return true;
  }
  return false;
}

export function researchAuthorityTier(url: string): number {
  const host = URL.parse(url)?.hostname.toLowerCase().replace(/\.$/, "") ?? "";
  if (host.endsWith(".go.kr") || host === "applyhome.co.kr" || host.endsWith(".applyhome.co.kr")) {
    return 0;
  }
  if (host.endsWith(".or.kr") || host.endsWith(".re.kr") || host.endsWith(".ac.kr")) {
    return 1;
  }
  return 2;
}

export function rankResearchUrls(
  citations: readonly ResearchCitation[],
): readonly ResearchCitation[] {
  return [...citations].sort((a, b) => researchAuthorityTier(a.url) - researchAuthorityTier(b.url));
}

export async function resolveResearchUrl(
  rawUrl: string,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<string | null> {
  const parsed = URL.parse(rawUrl);
  if (!parsed || !HttpUrlSchema.safeParse(parsed.href).success) return null;
  if (!isRedirectStubUrl(parsed)) return parsed.href;
  const loopbackOrigin = isLoopbackHost(parsed.hostname);
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(settings.HTTP_TIMEOUT_MS)]);
    let response = await fetch(parsed.href, {
      method: "HEAD",
      signal: requestSignal,
      redirect: "manual",
    });
    if (response.status === 405) {
      await response.body?.cancel();
      response = await fetch(parsed.href, {
        method: "GET",
        signal: requestSignal,
        redirect: "manual",
      });
    }
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400) return null;
    const location = response.headers.get("location");
    const target = location ? URL.parse(location, parsed) : null;
    if (!target || !HttpUrlSchema.safeParse(target.href).success) return null;
    if (!loopbackOrigin && isIpLiteral(target.hostname)) return null;
    if (
      isRedirectStubUrl(target) ||
      target.hostname.toLowerCase() === "vertexaisearch.cloud.google.com"
    ) {
      return null;
    }
    return target.href;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return null;
  }
}

export function sanitizeResearchBrief(reportMarkdown: string): string | null {
  const withoutSources = reportMarkdown
    .replace(/\n+(?:\*\*Sources:\*\*|#{1,3}\s*Sources\b)[\s\S]*$/i, "")
    .replace(/\s*\[cite:\s*[^\]]*\]/gi, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/(?:[^\s()]|\([^\s()]*\))+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!withoutSources) return null;
  return withoutSources.slice(0, MAX_BRIEF_CHARS).trim();
}

function redirectProbePriority(citation: ResearchCitation): number {
  const hint = `${citation.title} ${citation.url}`.toLowerCase();
  if (/(?:\.go\.kr|applyhome\.co\.kr)/.test(hint)) return 0;
  if (/(?:\.or\.kr|\.re\.kr|\.ac\.kr)/.test(hint)) return 1;
  const titleHost = citation.title.trim().toLowerCase();
  for (const excluded of EXCLUDED_HOSTS) {
    if (titleHost === excluded || titleHost.endsWith(`.${excluded}`)) return 3;
  }
  return 2;
}

export async function enrichWithDeepResearch(
  keyword: string,
  seedSources: readonly SourceInput[],
  settings: WorkerSettings,
  bucket: R2Bucket,
  signal: AbortSignal,
): Promise<ResearchEnrichment> {
  if (settings.DEEP_RESEARCH_MODELS.length === 0 || !settings.LLM_API_KEY) {
    return { extraSources: [], brief: null };
  }
  const slotBudget = Math.min(
    MAX_RESEARCH_SOURCES,
    Math.max(0, MAX_TOTAL_SOURCES - seedSources.length),
  );
  try {
    const report = await runDeepResearchReport(keyword, seedSources, settings, bucket, signal);
    const brief = sanitizeResearchBrief(report.reportMarkdown);
    if (slotBudget === 0) return { extraSources: [], brief };

    const seedUrls = new Set(seedSources.map((s) => s.url));
    const directCandidates: ResearchCitation[] = [];
    const redirectCandidates: ResearchCitation[] = [];
    for (const citation of report.citations) {
      const parsed = URL.parse(citation.url);
      if (!parsed) continue;
      if (isRedirectStubUrl(parsed)) {
        redirectCandidates.push(citation);
      } else if (!isExcludedResearchUrl(citation.url) && !seedUrls.has(citation.url)) {
        directCandidates.push(citation);
      }
    }

    const orderedRedirects = [...redirectCandidates]
      .sort((a, b) => redirectProbePriority(a) - redirectProbePriority(b))
      .slice(0, MAX_REDIRECT_PROBES);
    const resolvedCandidates = new Map<string, ResearchCitation>();
    for (const candidate of orderedRedirects) {
      signal.throwIfAborted();
      const resolvedUrl = await resolveResearchUrl(candidate.url, settings, signal);
      if (
        !resolvedUrl ||
        isExcludedResearchUrl(resolvedUrl) ||
        seedUrls.has(resolvedUrl) ||
        resolvedCandidates.has(resolvedUrl)
      ) {
        continue;
      }
      resolvedCandidates.set(resolvedUrl, { url: resolvedUrl, title: candidate.title });
    }
    for (const candidate of directCandidates) {
      if (!resolvedCandidates.has(candidate.url)) {
        resolvedCandidates.set(candidate.url, candidate);
      }
    }

    const ranked = rankResearchUrls([...resolvedCandidates.values()]);
    const extraSources: SourceInput[] = [];
    for (const candidate of ranked) {
      if (extraSources.length >= slotBudget) break;
      signal.throwIfAborted();
      try {
        const fetched = await fetchSource(
          { url: candidate.url, title: candidate.title, format: "reference" },
          settings,
          signal,
        );
        extraSources.push(fetched);
      } catch (error) {
        signal.throwIfAborted();
        if (!workerFailure(error)) throw error;
      }
    }
    return { extraSources, brief };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WorkerError && (error.code === "http-401" || error.code === "http-403")) {
      throw error;
    }
    const failure = workerFailure(error);
    if (!failure) throw error;
    record(
      {
        status: "warning",
        code: "deep-research-skipped",
        keyword,
        cause: failure.code,
      },
      signal,
    );
    return { extraSources: [], brief: null };
  }
}

/**
 * Live SSE probe against Deep Research stream endpoint (up to 150s), emitting 5s progress events
 * so an operator can confirm keep-alive streams survive past Cloudflare's 125s zone timeout.
 */
export function probeDeepResearchStream(settings: WorkerSettings): Response {
  const model = settings.DEEP_RESEARCH_MODELS[0] ?? "deep-research-preview-04-2026";
  const endpoint = deepResearchStreamUrl(settings.LLM_BASE_URL, model);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendEvent = (event: string, data: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      if (!settings.LLM_API_KEY) {
        sendEvent("error", { code: "model-not-configured" });
        controller.close();
        return;
      }

      const started = Date.now();
      let commentCount = 0;
      let dataCount = 0;
      let bytes = 0;
      const abortController = new AbortController();
      const hardTimer = setTimeout(() => abortController.abort(), 150_000);
      const tick = setInterval(() => {
        sendEvent("progress", {
          elapsedSec: Math.round((Date.now() - started) / 1000),
          comments: commentCount,
          dataEvents: dataCount,
          bytes,
        });
      }, 5_000);

      try {
        sendEvent("start", { model, host: new URL(endpoint).host });
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${settings.LLM_API_KEY}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: "한국 주택청약 디딤돌대출 최신 공식 기준을 간단히 요약하고 공식 출처 1개를 제시해 주세요.",
                  },
                ],
              },
            ],
          }),
          signal: abortController.signal,
          redirect: "manual",
        });

        if (!response.ok || !response.body) {
          await response.body?.cancel();
          sendEvent("done", {
            ok: false,
            status: response.status,
            elapsedSec: Math.round((Date.now() - started) / 1000),
          });
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let pending = "";
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            pending += decoder.decode(part.value, { stream: true }).replaceAll("\r\n", "\n");
            while (pending.includes("\n")) {
              const idx = pending.indexOf("\n");
              const line = pending.slice(0, idx);
              pending = pending.slice(idx + 1);
              if (line.startsWith(":")) commentCount++;
              else if (line.startsWith("data:")) dataCount++;
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }

        sendEvent("done", {
          ok: true,
          status: response.status,
          elapsedSec: Math.round((Date.now() - started) / 1000),
          comments: commentCount,
          dataEvents: dataCount,
          bytes,
        });
      } catch (error) {
        sendEvent("done", {
          ok: false,
          error: error instanceof Error ? error.name : "probe-failed",
          elapsedSec: Math.round((Date.now() - started) / 1000),
          comments: commentCount,
          dataEvents: dataCount,
          bytes,
        });
      } finally {
        clearInterval(tick);
        clearTimeout(hardTimer);
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
