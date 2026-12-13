import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { publishOpenData } from "../../automation/opendata";
import { announcement, stocked } from "./opendata-samples";

// The worker builds the four [blog_data] HTML blocks that blog-opendata.php and blog-calculator.php
// annotate and wire with inline JS. Checking rendered output against the PHP/JS consumers ensures
// attribute names, fragment grammar and selectors cannot drift silently across the two languages.
const opendataPhp = readFileSync(
  new URL("../../deploy/k3s/wordpress/blog-opendata.php", import.meta.url),
  "utf8",
);
const calculatorPhp = readFileSync(
  new URL("../../deploy/k3s/wordpress/blog-calculator.php", import.meta.url),
  "utf8",
);

function supplyRegions(): ReadonlySet<string> {
  const block = /const BLOG_SUPPLY_REGIONS = \[([\s\S]*?)\n\];/.exec(opendataPhp)?.[1] ?? "";
  const keys = [...block.matchAll(/^\s*'([^']+)'\s*=>/gm)].map((m) => m[1] ?? "");
  if (keys.length === 0) throw new Error("BLOG_SUPPLY_REGIONS not found in blog-opendata.php");
  return new Set(keys);
}

function fragmentRegex(): RegExp {
  const part = /\$part = '([^']+)';/.exec(opendataPhp)?.[1];
  if (!part) throw new Error("$part fragment regex not found in blog-opendata.php");
  return new RegExp(`^${part}-${part}$`);
}

function countMatches(html: string, selector: string): number {
  let count = 0;
  new HTMLRewriter()
    .on(selector, {
      element() {
        count++;
      },
    })
    .transform(html);
  return count;
}

function collectAttributes(html: string, selector: string, attribute: string): string[] {
  const values: string[] = [];
  new HTMLRewriter()
    .on(selector, {
      element(el) {
        const value = el.getAttribute(attribute);
        if (value !== null) values.push(value);
      },
    })
    .transform(html);
  return values;
}

test("rendered opendata blocks satisfy blog-opendata.php regions, fragment grammar and DOM selectors", async () => {
  const f = await stocked();
  const noticeByManageNo: Readonly<Record<string, string>> = { "1": "101", "2": "102" };
  const withNotice = (table: string) =>
    (f.opendata.tables[table] ?? []).map((row) => {
      const manageNo = row["HOUSE_MANAGE_NO"];
      const notice = typeof manageNo === "string" ? noticeByManageNo[manageNo] : undefined;
      return notice ? { ...row, PBLANC_NO: notice } : row;
    });
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    ...withNotice("getAPTLttotPblancDetail"),
    announcement("3", "다음 주 단지", "2026-12-08", "2026-12-10", { PBLANC_NO: "103" }),
    announcement("4", "이번 주 발표 단지", "2026-11-16", "2026-11-18", {
      PBLANC_NO: "A-04",
      PRZWNER_PRESNATN_DE: "2026-12-03",
    }),
  ];
  f.opendata.tables["getAPTLttotPblancMdl"] = [
    ...withNotice("getAPTLttotPblancMdl"),
    { HOUSE_MANAGE_NO: "3", PBLANC_NO: "103", HOUSE_TY: "084.9409A", LTTOT_TOP_AMOUNT: "61200" },
  ];
  f.opendata.tables["getAPTLttotPblancCmpet"] = withNotice("getAPTLttotPblancCmpet");
  f.opendata.tables["getAptLttotPblancScore"] = withNotice("getAptLttotPblancScore");
  await publishOpenData(f.env, AbortSignal.timeout(10_000));

  const schedule = f.wp.data["housing-schedule"] ?? "";
  const scores = f.wp.data["housing-scores"] ?? "";
  const didimdol = f.wp.data["loan-didimdol"] ?? "";
  const jeonse = f.wp.data["loan-jeonse"] ?? "";
  expect([schedule, scores, didimdol, jeonse].every((block) => block.length > 0)).toBe(true);

  const regions = supplyRegions();
  const emittedRegions = collectAttributes(schedule, "[data-supply-region]", "data-supply-region");
  expect(emittedRegions.length).toBeGreaterThan(0);
  for (const region of emittedRegions) {
    expect(regions.has(region), `unknown supply region ${region}`).toBe(true);
  }

  const fragmentKey = fragmentRegex();
  const allHtml = `${schedule}\n${scores}\n${didimdol}\n${jeonse}`;
  const complexIds = collectAttributes(allHtml, "[id]", "id").flatMap((id) => {
    const match = /^housing-(?:week-\d{4}-\d{2}-\d{2}|winners|closed|scores|price)-(.+)$/.exec(id);
    return match?.[1] !== undefined ? [match[1]] : [];
  });
  expect(complexIds.length).toBeGreaterThan(0);
  for (const key of complexIds) {
    expect(fragmentKey.test(key), `fragment key ${key}`).toBe(true);
  }

  // Every literal querySelector/querySelectorAll in blog-opendata.php is either a worker-block
  // selector verified against rendered output below, a <template> internal selector, or the
  // legacy pre-wrapper fallback. Any newly added selector fails until classified here.
  const templateSelectors = new Set([
    "select",
    '[role="status"]',
    "label span",
    "summary",
    "fieldset",
    "button",
  ]);
  const legacySelectors = new Set(["#housing-winners + table, #housing-competition + table"]);
  const blockSelectors = new Set([
    ".bm-schedule-nav",
    '[data-schedule-week="this"] .bm-apt',
    '[data-schedule-week="next"] .bm-apt',
    '[data-schedule-results="winners"] tbody tr',
    '[data-schedule-results="closed"] tbody tr',
    "h3 a[href], td:first-child > a[href]",
    "[data-complex-key][data-complex-name][data-as-of]",
    "[data-event-key][data-start][data-end]",
    "[data-event-key] dt",
    "[data-event-key] dd",
    "tr[data-complex-key] td:first-child",
  ]);
  const opendataLiterals = [
    ...opendataPhp.matchAll(/\.querySelector(?:All)?\(\s*'([^']+)'\s*\)/g),
  ].map((m) => m[1] ?? "");
  const scheduleSectionPairs = [
    '[data-schedule-week="this"]',
    '[data-schedule-week="next"]',
    '[data-schedule-results="winners"]',
    '[data-schedule-results="closed"]',
  ];
  for (const literal of [...opendataLiterals, ...scheduleSectionPairs]) {
    if (templateSelectors.has(literal) || legacySelectors.has(literal)) continue;
    const target =
      literal === "dt" || literal === "dd"
        ? `[data-event-key] ${literal}`
        : literal === "td:first-child"
          ? "tr[data-complex-key] td:first-child"
          : literal;
    if (scheduleSectionPairs.includes(literal)) {
      expect(countMatches(schedule, literal), literal).toBeGreaterThan(0);
      continue;
    }
    expect(blockSelectors.has(target), `unclassified opendata selector: ${literal}`).toBe(true);
    expect(countMatches(schedule, target), target).toBeGreaterThan(0);
  }

  // Cross-block selectors from blog-opendata.php (notice links) and blog-calculator.php.
  expect(countMatches(schedule, '[id^="housing-closed-"]')).toBeGreaterThan(0);
  expect(countMatches(scores, '[id^="housing-scores-"]')).toBeGreaterThan(0);
  expect(calculatorPhp).toContain("table.bm-cutoffs");
  expect(calculatorPhp).toContain("span[data-cutoff][data-plan]");
  expect(calculatorPhp).toContain("button[data-rate]");
  expect(countMatches(scores, "table.bm-cutoffs")).toBeGreaterThan(0);
  expect(countMatches(scores, "table.bm-cutoffs tbody tr")).toBeGreaterThan(0);
  expect(countMatches(scores, "span[data-cutoff][data-plan]")).toBeGreaterThan(0);
  expect(countMatches(didimdol, "button[data-rate]")).toBeGreaterThan(0);
  expect(countMatches(jeonse, "button[data-rate]")).toBeGreaterThan(0);
});
