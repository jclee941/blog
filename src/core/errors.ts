export type StorageErrorCode =
  | "busy"
  | "lease-lost"
  | "conflict"
  | "missing"
  | "invalid-transition"
  | "provenance"
  | "unsafe-content"
  | "corrupt-release";

export class StorageError extends Error {
  readonly name = "StorageError";
  constructor(
    readonly code: StorageErrorCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}
