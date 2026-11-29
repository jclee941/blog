import ky, { TimeoutError } from "ky";
import { isIP } from "node:net";
import { HttpUrlSchema } from "../src/core";
import { record } from "./runlog";

export class WorkerError extends Error {
  constructor(
    readonly code: string,
    readonly transient = false,
    // Where it failed, for the operator log line; never part of the code.
    readonly detail?: string,
  ) {
    super(detail ? `${code} (${detail})` : code);
    this.name = "WorkerError";
  }
}
/** One stderr line per model or image request, so a slow run shows where its time went. */
export async function timed<T>(call: string, work: () => Promise<T>): Promise<T> {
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
    record({ status: "timing", call, outcome, ms });
  }
}
type RequestPolicy = {
  readonly timeout: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly redirects?: "same-domain";
};
export async function request(url: string, policy: RequestPolicy, init: RequestInit = {}) {
  const bytes = await requestBytes(url, policy, init);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    // A body that is not UTF-8 (for example an EUC-KR news page) is bad external data for this
    // request only; as a WorkerError it stays inside the per-candidate failure boundary.
    if (error instanceof TypeError) throw new WorkerError("invalid-external-data");
    throw error;
  }
}
export async function requestBytes(url: string, policy: RequestPolicy, init: RequestInit = {}) {
  let host = "";
  try {
    const signal = AbortSignal.any([policy.signal, AbortSignal.timeout(policy.timeout)]);
    const original = new URL(url);
    let current = original;
    let response: Response;
    for (let hops = 0; ; hops++) {
      host = current.host;
      response = await ky(current.href, {
        ...init,
        signal,
        timeout: policy.timeout,
        retry: 0,
        redirect: "manual",
        throwHttpErrors: false,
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
    const reader = response.body?.getReader();
    if (!reader) throw new WorkerError("empty-http-body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > policy.maxBytes) throw new WorkerError("http-body-too-large");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (
      error instanceof TimeoutError ||
      (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
    ) {
      throw new WorkerError("http-timeout-or-cancelled", true);
    }
    if (error instanceof TypeError) {
      throw new WorkerError("http-network-or-redirect", true, `${host}: ${error.message}`);
    }
    throw error;
  }
}

function redirectTarget(original: URL, current: URL, location: string | null): URL {
  const target = location ? URL.parse(location, current) : null;
  // A redirect that keeps the original host never reaches a new destination; anything else must
  // stay on the original registrable domain and name a host, not an IP literal.
  const sameHost = target?.hostname === original.hostname;
  if (
    !target ||
    !HttpUrlSchema.safeParse(target.href).success ||
    (!sameHost &&
      (isIP(target.hostname.startsWith("[") ? target.hostname.slice(1, -1) : target.hostname) ||
        registrableDomain(target.hostname) !== registrableDomain(original.hostname)))
  )
    throw new WorkerError("http-redirect-refused");
  return target;
}

// Approximate the public suffix list: last two labels, or three for common category.cc suffixes
// such as co.kr/or.kr/go.kr, co.uk and com.au. This is not a DNS/private-address filter.
function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const labels = /\.(?:co|or|go|ac|ne|re|pe|com|net|org|gov|edu)\.[a-z]{2}$/.test(host) ? 3 : 2;
  return host.split(".").slice(-labels).join(".");
}
