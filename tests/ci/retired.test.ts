import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { root, shSync } from "./sh";

// Retired identifiers that must never return in comments, docs, manifests, or code.
const RETIRED: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "registry.jclee.me", pattern: /\bregistry\.jclee\.me\b/ },
  { label: "NewsArticle", pattern: /\bNewsArticle\b/ },
  { label: "BlogPosting", pattern: /\bBlogPosting\b/ },
  { label: "TELEGRAM_", pattern: /\bTELEGRAM_[A-Z0-9_]*\b/ },
  { label: "PROMPT_VERSIONS", pattern: /\bPROMPT_VERSIONS\b/ },
  { label: "blog-ci-registry-auth", pattern: /\bblog-ci-registry-auth\b/ },
  { label: "blog-ci", pattern: /\bblog-ci\b/ },
  { label: "blog-infra", pattern: /\bblog-infra\b/ },
];

test("retired symbols and migration namespaces stay absent from all tracked files", () => {
  const result = shSync(["git", "ls-files"]);
  expect(result.code, result.err).toBe(0);
  const files = result.out
    .trim()
    .split("\n")
    .filter(Boolean)
    .filter((file) => file !== "tests/ci/retired.test.ts" && existsSync(join(root, file)));

  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const { label, pattern } of RETIRED) {
      expect(text, `${file} still contains retired identifier ${label}`).not.toMatch(pattern);
    }
  }
});
