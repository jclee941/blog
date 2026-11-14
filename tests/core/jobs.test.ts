import { expect, test } from "bun:test";
import { BlogStore } from "../../src/core";
import { fixture } from "./fixtures";

test("one global lease excludes different job kinds and separate SQLite connections", () => {
  const { root, clock, store } = fixture();
  store.acquire("daily");
  using other = new BlogStore({ root, now: () => clock.now });

  expect(() => other.acquire("backup")).toThrow("global writer lease");
});

test("expired owners cannot mutate or release the replacement owner's lease", () => {
  const { store, clock } = fixture();
  const stale = store.acquire("old", 10);
  clock.now += 11;
  const current = store.acquire("new");

  expect(() => store.jobs.claim(stale, { key: "stale", kind: "daily" })).toThrow("lease-lost");
  store.release(stale);
  const job = store.jobs.claim(current, { key: "fresh", kind: "backup" });
  expect(job.status).toBe("running");
});

test("heartbeat extends the exclusion window", () => {
  const { store, clock } = fixture();
  const lease = store.acquire("worker", 10);
  clock.now += 9;
  store.heartbeat(lease, 100);
  clock.now += 2;

  expect(() => store.acquire("competitor")).toThrow("busy");
});

test("completed job keys are idempotent across lease holders", () => {
  const { store } = fixture();
  const lease = store.acquire("first");
  store.jobs.claim(lease, { key: "daily:2026-11-14", kind: "daily" });
  store.jobs.finish(lease, "daily:2026-11-14", { status: "succeeded", result: "release:one" });
  store.release(lease);
  const next = store.acquire("second");

  const repeated = store.jobs.claim(next, { key: "daily:2026-11-14", kind: "daily" });

  expect(repeated.status).toBe("succeeded");
  expect(repeated.attempt).toBe(1);
  expect(repeated.result).toBe("release:one");
});

test.each(["retryable", "failed"] as const)(
  "only classified transient failures can retry: %s",
  (status) => {
    const { store } = fixture();
    const lease = store.acquire("worker");
    store.jobs.claim(lease, { key: "job", kind: "daily" });
    store.jobs.finish(lease, "job", { status, error: "classified failure" });

    switch (status) {
      case "retryable":
        expect(store.jobs.claim(lease, { key: "job", kind: "daily" }).attempt).toBe(2);
        break;
      case "failed":
        expect(() => store.jobs.claim(lease, { key: "job", kind: "daily" })).toThrow(
          "Permanent failure",
        );
        break;
      default:
        status satisfies never;
    }
  },
);

test("interrupted running jobs recover and resume with the same durable identity", () => {
  const { store, root, clock } = fixture();
  const lease = store.acquire("crashed", 10);
  store.jobs.claim(lease, { key: "interrupted", kind: "daily" });
  clock.now += 11;
  using reopened = new BlogStore({ root, now: () => clock.now });
  const replacement = reopened.acquire("recovery");

  const job = reopened.jobs.claim(replacement, { key: "interrupted", kind: "daily" });

  expect(job.status).toBe("running");
  expect(job.attempt).toBe(2);
  expect(() =>
    store.jobs.finish(lease, "interrupted", { status: "succeeded", result: "stale" }),
  ).toThrow("lease-lost");
});

test("running jobs and mismatched job kinds cannot be claimed again", () => {
  const { store } = fixture();
  const lease = store.acquire("worker");
  store.jobs.claim(lease, { key: "same", kind: "daily" });

  expect(() => store.jobs.claim(lease, { key: "same", kind: "daily" })).toThrow("already running");
  expect(() => store.jobs.claim(lease, { key: "same", kind: "backup" })).toThrow("another kind");
});

test("a terminal job cannot be completed twice", () => {
  const { store } = fixture();
  const lease = store.acquire("worker");
  store.jobs.claim(lease, { key: "done", kind: "daily" });
  store.jobs.finish(lease, "done", { status: "succeeded", result: "ok" });

  expect(() => store.jobs.finish(lease, "done", { status: "failed", error: "late" })).toThrow(
    "owning running job",
  );
  expect(store.jobs.get("done")?.status).toBe("succeeded");
});
