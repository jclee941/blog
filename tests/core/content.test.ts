import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArticleIdSchema, ArticleSchema, BlogStore, StorageError } from "../../src/core";
import { article, fixture, sourceInput } from "./fixtures";

test("source identity deduplicates repeated collection and survives reopening", () => {
  const { root, clock, store } = fixture();
  const lease = store.acquire("collector");
  const first = store.content.saveSource(lease, sourceInput);

  const second = store.content.saveSource(lease, {
    ...sourceInput,
    fetchedAt: "2026-11-14T11:00:00Z",
  });

  using reopened = new BlogStore({ root, now: () => clock.now });
  expect(second).toEqual(first);
  expect(reopened.content.listSources()).toEqual([first]);
});

test("changed source content creates a new immutable source identity", () => {
  const { store } = fixture();
  const lease = store.acquire("collector");
  const first = store.content.saveSource(lease, sourceInput);

  const second = store.content.saveSource(lease, {
    ...sourceInput,
    content: "Different documented behavior.",
  });

  expect(second.id).not.toBe(first.id);
  expect(store.content.getSource(first.id)?.content).toBe(sourceInput.content);
  expect(store.content.listSources()).toHaveLength(2);
});

test("drafts remain private until explicitly approved and repeated approval is idempotent", () => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const draft = article(store.content.saveSource(lease, sourceInput));
  store.content.saveDraft(lease, draft);
  expect(store.content.listApproved()).toEqual([]);

  store.content.approve(lease, draft);
  store.content.approve(lease, draft);

  expect(store.content.listApproved()).toEqual([draft]);
  expect(store.content.getDraft(draft.id)).toEqual(draft);
});

test.each([
  ["unsupported quote", { evidence: [{ sourceId: "a".repeat(64), quote: "invented" }] }],
  ["unsafe HTML", { markdown: '<script>alert("x")</script>' }],
  ["unsafe scheme", { markdown: "[link](javascript:alert)" }],
  [
    "future publication",
    { publishedAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" },
  ],
] as const)("approval blocks %s without changing the approved catalog", (_reason, change) => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const draft = article(store.content.saveSource(lease, sourceInput));

  expect(() => store.content.approve(lease, { ...draft, ...change })).toThrow(StorageError);
  expect(store.content.listApproved()).toEqual([]);
});

test("approval verifies actual quoted text in the cited stored snapshot", () => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const source = store.content.saveSource(lease, sourceInput);
  const draft = article(source);

  expect(() =>
    store.content.approve(lease, {
      ...draft,
      evidence: [{ sourceId: source.id, quote: "not in the source" }],
    }),
  ).toThrow("Evidence must quote");
});

test.each(["duplicate citation", "uncited evidence"] as const)(
  "approval rejects %s even when every snapshot and quote exists",
  (change) => {
    const { store } = fixture();
    const lease = store.acquire("editor");
    const source = store.content.saveSource(lease, sourceInput);
    const other = store.content.saveSource(lease, {
      ...sourceInput,
      url: "https://example.com/another-release",
    });
    const draft = article(source);
    const input =
      change === "duplicate citation"
        ? { ...draft, sources: [...draft.sources, ...draft.sources] }
        : {
            ...draft,
            evidence: [{ sourceId: other.id, quote: "runs one task at a time" }],
          };

    expect(() => store.content.approve(lease, input)).toThrow(
      change === "duplicate citation"
        ? "Citation does not match a unique stored source"
        : "Evidence must quote a cited snapshot verbatim",
    );
    expect(store.content.listApproved()).toEqual([]);
  },
);

test("approval refuses snapshot corruption even when metadata still matches", () => {
  const { root, store } = fixture();
  const lease = store.acquire("editor");
  const source = store.content.saveSource(lease, sourceInput);
  writeFileSync(
    join(root, "sources", `${source.id}.json`),
    JSON.stringify({ ...source, content: "tampered" }),
  );

  expect(() => store.content.approve(lease, article(source))).toThrow("integrity failed");
});

test.each([
  ["URL", { slug: "changed-url" }],
  ["publication date", { publishedAt: "2026-11-14T10:00:00Z" }],
] as const)("updates preserve the original %s", (_reason, change) => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const original = article(store.content.saveSource(lease, sourceInput));
  store.content.approve(lease, original);

  expect(() => store.content.approve(lease, { ...original, ...change })).toThrow("preserve");
  expect(store.content.getArticle(original.id)).toEqual(original);
});

test("an approved update changes the body while retaining article identity", () => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const original = article(store.content.saveSource(lease, sourceInput));
  store.content.approve(lease, original);
  const updated = ArticleSchema.parse({
    ...original,
    markdown: `${original.markdown}\n\nAn editorial clarification.`,
    updatedAt: "2026-11-14T11:30:00Z",
  });

  store.content.approve(lease, updated);

  expect(store.content.listApproved()).toEqual([updated]);
});

test("a different article cannot reuse an approved body", () => {
  const { store } = fixture();
  const lease = store.acquire("editor");
  const original = article(store.content.saveSource(lease, sourceInput));
  store.content.approve(lease, original);

  expect(() =>
    store.content.approve(lease, {
      ...original,
      id: ArticleIdSchema.parse("duplicate"),
      slug: "duplicate",
    }),
  ).toThrow("Duplicate");
});

test("integration state is explicit and re-ingested report dimensions replace one record", () => {
  const { store } = fixture();
  const lease = store.acquire("reports");
  const integration = {
    provider: "adsense",
    status: "not-configured",
    checkedAt: sourceInput.fetchedAt,
    detail: "Consent required",
  } as const;
  store.content.saveIntegration(lease, integration);
  const report = {
    provider: "search-console",
    periodStart: "2026-11-12",
    periodEnd: "2026-11-13",
    fetchedAt: sourceInput.fetchedAt,
    dimensions: { page: "https://example.com/", country: "kor" },
    metrics: { clicks: 2, impressions: 10 },
  };
  store.content.saveReport(lease, report);

  store.content.saveReport(lease, {
    ...report,
    dimensions: { country: "kor", page: "https://example.com/" },
    metrics: { clicks: 3, impressions: 11 },
  });

  expect(store.content.listIntegrations()).toEqual([integration]);
  expect(store.content.listReports()).toHaveLength(1);
  expect(store.content.listReports()[0]?.metrics).toEqual({ clicks: 3, impressions: 11 });
});
