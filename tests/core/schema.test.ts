import { expect, test } from "bun:test";
import { HttpUrlSchema } from "../../src/core";

// Model output carries URLs; an unparsable one must be a validation issue (retryable model output),
// never a TypeError that the worker can only report as an operational failure.
test.each(["https://exa mple.com/", "https://", "not a url", "http://[::1"])(
  "rejects the unparsable URL %p without throwing",
  (value) => {
    expect(HttpUrlSchema.safeParse(value).success).toBe(false);
  },
);

test("rejects credentials and non-http schemes, accepts plain https", () => {
  expect(HttpUrlSchema.safeParse("https://user:pw@example.com/").success).toBe(false);
  expect(HttpUrlSchema.safeParse("ftp://example.com/").success).toBe(false);
  expect(HttpUrlSchema.safeParse("https://example.com/a?b=c").success).toBe(true);
});
