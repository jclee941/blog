import { z } from "zod";
import { HttpUrlSchema } from "./schema";
import { record } from "./runlog";

export class WorkerError extends Error {
  constructor(
    readonly code: string,
    readonly transient = false,
    readonly detail?: string,
  ) {
    super(detail ? `${code} (${detail})` : code);
    this.name = "WorkerError";
  }
}

const NON_NETWORK_ERROR_NAMES: ReadonlySet<string> = new Set([
  "ReferenceError",
  "RangeError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "WorkerError",
  "StorageError",
  "ZodError",
]);

const JS_PROGRAMMING_TYPE_ERROR_RE =
  /cannot (?:read|set|destructure) propert|cannot convert undefined or null to object|is not a function|is not iterable|is not a constructor|(?:undefined|null) is not an object|body (?:has already been|is unusable)/i;

const TRANSIENT_HTTP_NETWORK_ERROR_RE =
  /network connection (?:was )?lost|network (?:error|failure|unreachable|is unreachable|timeout|reset|down)|connection (?:was )?(?:lost|reset|refused|closed|aborted|terminated|timed out|dropped|broken)|broken pipe|socket (?:was )?(?:hang up|closed|reset|timeout|timed out|disconnected|error)|premature close|(?:unexpected|early)\s+(?:eof|end of (?:file|stream|response))|\b(?:econnreset|econnrefused|econnaborted|epipe|etimedout|ehostunreach|enetunreach|enetdown|enetreset|enotfound|eai_again|err_socket_closed|err_stream_premature_close|err_http2_(?:stream|goaway|session)|und_err_(?:connect_timeout|headers_timeout|body_timeout|socket|closed|aborted))\b|\b(?:tls|ssl)\b.*(?:error|fail|reset|lost|closed|eof|handshake|alert|disconnect|abort|timeout)|(?:handshake|peer|remote host|upstream).*(?:reset|closed|disconnected|eof|aborted)|\b(?:rst_stream|goaway)\b|stream (?:was )?(?:reset|closed|aborted|disconnected|terminated|broken)|dns (?:lookup|resolution) fail|getaddrinfo|no route to host|fetch failed/i;

function isNonNetworkLogicError(error: unknown): boolean {
  if (
    error instanceof WorkerError ||
    error instanceof z.ZodError ||
    error instanceof ReferenceError ||
    error instanceof RangeError ||
    error instanceof SyntaxError ||
    error instanceof EvalError ||
    error instanceof URIError
  ) {
    return true;
  }
  if (error instanceof TypeError && JS_PROGRAMMING_TYPE_ERROR_RE.test(error.message)) {
    return true;
  }
  return error instanceof Error && NON_NETWORK_ERROR_NAMES.has(error.name);
}

/**
 * Identify outbound HTTP `fetch()` / response-stream timeout or cancellation errors, including
 * `DOMException`, `Error` with `TimeoutError`/`AbortError` names, and aborted signals.
 */
export function isHttpTimeoutOrCancelledError(
  error: unknown,
  signals?: readonly (AbortSignal | undefined)[],
): boolean {
  if (isNonNetworkLogicError(error)) return false;
  if (
    (error instanceof DOMException || error instanceof Error) &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return true;
  }
  return signals?.some((s) => s?.aborted === true) ?? false;
}

function isTransientHttpNetworkErrorInner(error: unknown, depth: number): boolean {
  if (isNonNetworkLogicError(error)) return false;
  if (error instanceof DOMException) {
    return error.name === "NetworkError";
  }
  if (error instanceof TypeError) {
    return true;
  }
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return false;
  }
  if (error.name === "NetworkError" || error.name === "FetchError") {
    return true;
  }
  if (TRANSIENT_HTTP_NETWORK_ERROR_RE.test(error.message)) {
    return true;
  }
  if (depth < 2 && error.cause !== undefined) {
    return isTransientHttpNetworkErrorInner(error.cause, depth + 1);
  }
  return false;
}

/**
 * Identify transient outbound HTTP `fetch()` / response-stream transport errors.
 * Covers standard Fetch `TypeError` and `workerd` runtime `Error`s (e.g. `Network connection lost.`)
 * while failing closed on programming errors (`ReferenceError`, `RangeError`, `SyntaxError`, etc.)
 * and arbitrary non-network `Error`s.
 */
export function isTransientHttpNetworkError(error: unknown): boolean {
  return isTransientHttpNetworkErrorInner(error, 0);
}

function describeHttpFetchError(error: unknown): string {
  if (error instanceof Error || error instanceof DOMException) {
    const message = error.message.trim();
    if (message) return message;
    if (error instanceof Error && error.cause instanceof Error && error.cause.message.trim()) {
      return error.cause.message.trim();
    }
    return error.name || "network-error";
  }
  return "network-error";
}

export type ClassifyHttpFetchErrorOptions = {
  readonly signals?: readonly (AbortSignal | undefined)[];
  readonly host?: string;
};

/**
 * Classify an error caught at an outbound HTTP `fetch()` or response-stream boundary into a
 * transient `WorkerError`, or return `null` to fail closed and let the caller rethrow.
 */
export function classifyHttpFetchError(
  error: unknown,
  options: ClassifyHttpFetchErrorOptions = {},
): WorkerError | null {
  if (isHttpTimeoutOrCancelledError(error, options.signals)) {
    return new WorkerError("http-timeout-or-cancelled", true);
  }
  if (isTransientHttpNetworkError(error)) {
    const detail = describeHttpFetchError(error);
    return new WorkerError(
      "http-network-or-redirect",
      true,
      options.host ? `${options.host}: ${detail}` : detail,
    );
  }
  return null;
}

export async function timed<T>(
  call: string,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const start = performance.now();
  let outcome = "ok";
  try {
    return await work();
  } catch (error) {
    outcome =
      error instanceof WorkerError ? error.code : error instanceof Error ? error.name : "error";
    throw error;
  } finally {
    const ms = Math.round(performance.now() - start);
    record({ status: "timing", call, outcome, ms }, signal);
  }
}

const NONE: ReadonlySet<string> = new Set();

export function workerFailure(
  error: unknown,
  invalid = "invalid-external-data",
): WorkerError | null {
  if (error instanceof WorkerError) return error;
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return new WorkerError(invalid, false, `${error.name}: ${error.message}`);
  }
  return null;
}

export function localFailure(
  error: unknown,
  signal: AbortSignal,
  shared: ReadonlySet<string> = NONE,
): WorkerError {
  signal.throwIfAborted();
  const failure = workerFailure(error);
  if (!failure || shared.has(failure.code)) throw error;
  return failure;
}

export type RequestPolicy = {
  readonly timeout: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly redirects?: "same-domain";
};

function detectCharset(contentType: string | null): string {
  if (!contentType) return "utf-8";
  const match = /charset\s*=\s*["']?([a-z0-9._-]+)["']?/i.exec(contentType);
  const raw = match?.[1]?.toLowerCase() ?? "utf-8";
  if (raw === "euc-kr" || raw === "ks_c_5601-1987" || raw === "ksc5601" || raw === "cp949") {
    return "euc-kr";
  }
  return "utf-8";
}

export async function request(
  url: string,
  policy: RequestPolicy,
  init: RequestInit = {},
): Promise<string> {
  const { bytes, contentType } = await requestBytesWithMeta(url, policy, init);
  const charset = detectCharset(contentType);
  try {
    return new TextDecoder(charset, { fatal: charset === "utf-8" }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new WorkerError("invalid-external-data");
    }
    throw error;
  }
}

export async function requestBytes(
  url: string,
  policy: RequestPolicy,
  init: RequestInit = {},
): Promise<Uint8Array> {
  const { bytes } = await requestBytesWithMeta(url, policy, init);
  return bytes;
}

async function requestBytesWithMeta(
  url: string,
  policy: RequestPolicy,
  init: RequestInit = {},
): Promise<{ readonly bytes: Uint8Array; readonly contentType: string | null }> {
  if (policy.signal.aborted) {
    throw new WorkerError("http-timeout-or-cancelled", true);
  }
  const original = new URL(url);
  let host = original.host;
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.any([policy.signal, AbortSignal.timeout(policy.timeout)]);
    let current = original;
    let response: Response;
    for (let hops = 0; ; hops++) {
      host = current.host;
      response = await fetch(current.href, {
        ...init,
        signal,
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400 && policy.redirects === "same-domain") {
        await response.body?.cancel();
        if (hops === 3) throw new WorkerError("http-redirect-limit");
        current = redirectTarget(original, current, response.headers.get("location"));
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new WorkerError(
          `http-${response.status}`,
          response.status === 429 || response.status >= 500,
        );
      }
      break;
    }
    const contentType = response.headers.get("content-type");
    const reader = response.body?.getReader();
    if (!reader) throw new WorkerError("empty-http-body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > policy.maxBytes) throw new WorkerError("http-body-too-large");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    return { bytes: concatBytes(chunks, size), contentType };
  } catch (error) {
    const classified = classifyHttpFetchError(error, {
      signals: [policy.signal, signal],
      host,
    });
    if (classified) throw classified;
    throw error;
  }
}

export function concatBytes(chunks: readonly Uint8Array[], totalLength?: number): Uint8Array {
  const length = totalLength ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function isIpLiteral(hostname: string): boolean {
  const clean =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (!clean) return false;
  // IPv4 dotted decimal
  const ipv4Parts = clean.split(".");
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    return true;
  }
  // IPv6 (contains colon and valid hex/colon/dot characters)
  if (clean.includes(":") && /^[0-9a-f:.]+$/i.test(clean)) {
    return true;
  }
  // Numeric/hex IPv4 shorthand (e.g., 2130706433 or 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(clean)) {
    return true;
  }
  return false;
}

export function redirectTarget(original: URL, current: URL, location: string | null): URL {
  const target = location ? URL.parse(location, current) : null;
  const sameHost = target?.hostname === original.hostname;
  if (
    !target ||
    !HttpUrlSchema.safeParse(target.href).success ||
    (!sameHost &&
      (isIpLiteral(target.hostname) ||
        registrableDomain(target.hostname) !== registrableDomain(original.hostname)))
  ) {
    throw new WorkerError("http-redirect-refused");
  }
  return target;
}

export function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const labels = /\.(?:co|or|go|ac|ne|re|pe|com|net|org|gov|edu)\.[a-z]{2}$/.test(host) ? 3 : 2;
  return host.split(".").slice(-labels).join(".");
}
