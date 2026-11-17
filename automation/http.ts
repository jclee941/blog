import ky, { HTTPError, TimeoutError } from "ky";

export class WorkerError extends Error {
  constructor(
    readonly code: string,
    readonly transient = false,
  ) {
    super(code);
    this.name = "WorkerError";
  }
}
export type RequestPolicy = {
  readonly timeout: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
};
export async function request(url: string, policy: RequestPolicy, init: RequestInit = {}) {
  return new TextDecoder("utf-8", { fatal: true }).decode(await requestBytes(url, policy, init));
}
export async function requestBytes(url: string, policy: RequestPolicy, init: RequestInit = {}) {
  try {
    const signal = AbortSignal.any([policy.signal, AbortSignal.timeout(policy.timeout)]);
    const response = await ky(url, {
      ...init,
      signal,
      timeout: policy.timeout,
      retry: 0,
      redirect: "manual",
    });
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
    if (error instanceof HTTPError) {
      throw new WorkerError(
        `http-${error.response.status}`,
        error.response.status === 429 || error.response.status >= 500,
      );
    }
    if (
      error instanceof TimeoutError ||
      (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
    ) {
      throw new WorkerError("http-timeout-or-cancelled", true);
    }
    if (error instanceof TypeError) throw new WorkerError("http-network-or-redirect", true);
    throw error;
  }
}
