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
  let host = "";
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.any([policy.signal, AbortSignal.timeout(policy.timeout)]);
    const original = new URL(url);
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
    if (
      ((error instanceof DOMException || error instanceof Error) &&
        (error.name === "TimeoutError" || error.name === "AbortError")) ||
      (!(error instanceof WorkerError) && (policy.signal.aborted || signal?.aborted === true))
    ) {
      throw new WorkerError("http-timeout-or-cancelled", true);
    }
    if (error instanceof TypeError) {
      throw new WorkerError("http-network-or-redirect", true, `${host}: ${error.message}`);
    }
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
