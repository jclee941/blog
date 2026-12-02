import { expect, spyOn, test } from "bun:test";
import { run } from "../../automation/worker";
import { DIDIMDOL, JEONSE, announcement, didimdol, jeonse, stocked } from "./opendata-samples";

const items = (xml: string) => xml.match(/<item>.*?<\/item>/gs)?.join("") ?? "";
const refresh = (f: Awaited<ReturnType<typeof stocked>>) => run({ command: "opendata" }, f.env);

test("published rates use one completed reporting period and the most recent valid effective tariff", async () => {
  const f = await stocked();
  const older = items(jeonse({ 과거은행: "1.11" }))
    .replace("1116", "1109")
    .replace("1122", "1115");
  const future = items(jeonse({ 미래은행: "1.22" }))
    .replace("1116", "1130")
    .replace("1122", "1206");
  const invalid = items(jeonse({ 오류은행: "1.33" })).replace("1122", "1131");
  f.opendata.documents[JEONSE] = jeonse({ 나은행: "4.44", 가은행: "2.22" }).replace(
    "</items>",
    older + future + invalid + "</items>",
  );
  f.opendata.documents[DIDIMDOL] = didimdol.replace(
    "</body>",
    [
      items(didimdol).replace("20261130", "20261201").replace("2.30", "-"),
      items(didimdol).replace("20261130", "20261131"),
      items(didimdol).replace("20261130", "20261203"),
      "</body>",
    ].join(""),
  );
  await refresh(f);
  const rates = f.wp.data["loan-jeonse"] ?? "";
  expect([...rates.matchAll(/<tr><td>(.*?)<\/td>/g)].map(([, bank]) => bank)).toEqual([
    "가은행",
    "나은행",
  ]);
  expect(rates).toContain('data-rate-source="가은행 · 2026년 11월 16일~22일"');
  expect(f.wp.data["loan-didimdol"]).toContain(
    'data-rate-source="디딤돌 · 적용일 2026년 11월 30일 · 연 소득 2,000만 원 이하"',
  );
});

test.each([
  { issue: "empty next page", size: 500, counts: [501, 501] },
  { issue: "changing match count", size: 501, counts: [502, 501] },
  { issue: "service page cap", size: 5001, counts: [] },
])(
  "a truncated announcement list keeps both previously published housing blocks ($issue)",
  async ({ size, counts }) => {
    const f = await stocked();
    await refresh(f);
    const before = { ...f.wp.data };
    const op = "getAPTLttotPblancDetail";
    f.opendata.tables[op] = Array.from({ length: size }, (_, i) =>
      announcement(String(i), "earlier listing", "2026-11-01", "2026-11-01"),
    );
    f.opendata.matchCounts[op] = counts;
    expect(JSON.parse(await refresh(f))).toMatchObject({
      published: ["loan-didimdol", "loan-jeonse"],
      failed: [
        { block: "housing-schedule", code: "opendata-incomplete" },
        { block: "housing-scores", code: "opendata-incomplete" },
      ],
    });
    expect(f.wp.data).toEqual(before);
  },
);

test("malformed model rows produce safe structured counts while available and missing plan prices remain distinguishable", async () => {
  const f = await stocked();
  const warnings = spyOn(console, "warn");
  try {
    f.opendata.tables["getAPTLttotPblancMdl"] = [
      { HOUSE_MANAGE_NO: "1", HOUSE_TY: "084.9409A", LTTOT_TOP_AMOUNT: "59800" },
      { HOUSE_MANAGE_NO: "1", HOUSE_TY: "084.9599A", LTTOT_TOP_AMOUNT: "59800" },
      { HOUSE_MANAGE_NO: "1", HOUSE_TY: "059.8728", LTTOT_TOP_AMOUNT: "32000" },
      { HOUSE_MANAGE_NO: "1", HOUSE_TY: "049.1234", LTTOT_TOP_AMOUNT: "-" },
      { HOUSE_MANAGE_NO: "1", HOUSE_TY: { invalid: "private row" } },
    ];
    await refresh(f);
    const block = f.wp.data["housing-schedule"] ?? "";
    const detail = block.match(/<details\b[^>]*>.*?<\/details>/s)?.[0] ?? "";
    expect(detail).toContain('href="/loan-calculator/#plan-price=59800" data-plan-price="59800"');
    expect(detail).toContain("59㎡");
    expect(detail).toContain("미공개");
    const names: (string | null)[] = [];
    new HTMLRewriter()
      .on("a[data-plan-price]", {
        element(link) {
          names.push(link.getAttribute("aria-label"));
        },
      })
      .transform(detail);
    expect(names).toEqual([
      expect.stringContaining("이번 주 단지 84㎡A (084.9409A) 5억 9,800만 원"),
      expect.stringContaining("이번 주 단지 84㎡A (084.9599A) 5억 9,800만 원"),
      expect.stringContaining("이번 주 단지 59㎡ 3억 2,000만 원"),
    ]);
    const logs = warnings.mock.calls.map(([message]) => JSON.parse(String(message)));
    expect(logs).toContainEqual({
      status: "warning",
      code: "opendata-invalid-rows",
      operation: "getAPTLttotPblancMdl",
      received: 5,
      used: 4,
      rejected: 1,
    });
    expect(JSON.stringify(logs)).not.toContain("private row");
  } finally {
    warnings.mockRestore();
  }
});

test("the winning score table names the sample limit and lists only the latest scored complexes", async () => {
  const f = await stocked();
  const entries = Array.from({ length: 16 }, (_, i) =>
    announcement(String(i), `공급단지-${i}번`, "2026-10-01", "2026-10-02", {
      PRZWNER_PRESNATN_DE: `2026-11-${String(10 + i)}`,
    }),
  );
  f.opendata.tables["getAPTLttotPblancDetail"] = entries;
  f.opendata.tables["getAptLttotPblancScore"] = entries.map(({ HOUSE_MANAGE_NO }) => ({
    HOUSE_MANAGE_NO,
    HOUSE_TY: "084A",
    RESIDE_SENM: "해당지역",
    LWET_SCORE: 50,
    TOP_SCORE: 60,
  }));
  await refresh(f);
  const scores = f.wp.data["housing-scores"] ?? "";
  expect(scores).toContain("최근 15개 단지");
  expect(scores).not.toContain("공급단지-0번");
  expect(scores).toContain("공급단지-15번");
});

test("unreadable regional competition rows preserve the table instead of understating demand", async () => {
  const f = await stocked();
  await refresh(f);
  const before = f.wp.data["housing-schedule"];
  f.opendata.tables["getAPTLttotPblancCmpet"] = [
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: "084A",
      SUBSCRPT_RANK_CODE: 1,
      SUPLY_HSHLDCO: 10,
      REQ_CNT: 2,
    },
    { HOUSE_MANAGE_NO: "2", HOUSE_TY: {}, SUBSCRPT_RANK_CODE: 1, REQ_CNT: 37 },
  ];
  expect(JSON.parse(await refresh(f))).toMatchObject({
    failed: [{ block: "housing-schedule", code: "opendata-invalid-rows" }],
  });
  expect(f.wp.data["housing-schedule"]).toBe(before);
  expect(before).toContain("700건");
});

test("future-only finance data keeps both previously published tariffs intact", async () => {
  const f = await stocked();
  await refresh(f);
  const before = { ...f.wp.data };
  f.opendata.documents[DIDIMDOL] = didimdol.replace("20261130", "20261203");
  f.opendata.documents[JEONSE] = jeonse({ 미래은행: "1.23" })
    .replace("20261116", "20261207")
    .replace("20261122", "20261213");
  expect(JSON.parse(await refresh(f))).toMatchObject({
    failed: [
      { block: "loan-didimdol", code: "opendata-empty" },
      { block: "loan-jeonse", code: "opendata-empty" },
    ],
  });
  expect(f.wp.data).toEqual(before);
});

test("a damaged announcement cannot silently lower the weekly housing count", async () => {
  const f = await stocked();
  await refresh(f);
  const before = { ...f.wp.data };
  const op = "getAPTLttotPblancDetail";
  f.opendata.tables[op] = [
    announcement("1", "이름이 있는 단지", "2026-12-01", "2026-12-03"),
    announcement("2", "", "2026-12-01", "2026-12-03"),
  ];
  expect(JSON.parse(await refresh(f))).toMatchObject({
    failed: [
      { block: "housing-schedule", code: "opendata-invalid-rows" },
      { block: "housing-scores", code: "opendata-invalid-rows" },
    ],
  });
  expect(f.wp.data).toEqual(before);
});

test("an unknown household count and a missing highest score stay unknown while complete figures remain usable", async () => {
  const f = await stocked();
  const op = "getAPTLttotPblancDetail";
  f.opendata.tables[op] = [
    ...(f.opendata.tables[op] ?? []),
    announcement("3", "세대수 미공개 단지", "2026-12-01", "2026-12-03", {
      TOT_SUPLY_HSHLDCO: null,
    }),
  ];
  f.opendata.tables["getAptLttotPblancScore"] = [
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: "084A",
      RESIDE_SENM: "해당지역",
      LWET_SCORE: 35,
      TOP_SCORE: null,
    },
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: "084B",
      RESIDE_SENM: "해당지역",
      LWET_SCORE: 38,
      TOP_SCORE: 64,
    },
  ];
  await refresh(f);
  const schedule = f.wp.data["housing-schedule"] ?? "";
  expect(schedule).toContain("2개 단지에서 청약을 받습니다. 총 공급 세대수는 미집계");
  expect(schedule).not.toContain("100세대의 청약");
  const scores = f.wp.data["housing-scores"] ?? "";
  expect(scores).toContain('data-cutoff="35"');
  expect(scores).toContain('data-cutoff="38"');
  expect(scores).toContain("<td>미집계</td>");
  expect(scores).not.toContain("<td>64점</td>");
});

test("notices sharing a management number publish separate competition rates and winning scores", async () => {
  const f = await stocked();
  const notices = [
    { notice: "101", requests: 10, lowest: 35 },
    { notice: "102", requests: 50, lowest: 65 },
  ];
  f.opendata.tables["getAPTLttotPblancDetail"] = notices.map(({ notice }) =>
    announcement("2", "단지", "2026-11-23", "2026-11-25", {
      PBLANC_NO: notice,
      PRZWNER_PRESNATN_DE: "2026-11-27",
    }),
  );
  f.opendata.tables["getAPTLttotPblancCmpet"] = notices.map(({ notice, requests }) => ({
    HOUSE_MANAGE_NO: "2",
    PBLANC_NO: notice,
    HOUSE_TY: "084A",
    SUBSCRPT_RANK_CODE: 1,
    SUPLY_HSHLDCO: 10,
    REQ_CNT: requests,
  }));
  f.opendata.tables["getAptLttotPblancScore"] = notices.map(({ notice, lowest }) => ({
    HOUSE_MANAGE_NO: "2",
    PBLANC_NO: notice,
    HOUSE_TY: "084A",
    RESIDE_SENM: "해당지역",
    LWET_SCORE: lowest,
    TOP_SCORE: lowest + 5,
  }));

  await refresh(f);

  const row = (block: string, id: string) =>
    f.wp.data[block]?.match(new RegExp(`<tr id="${id}"[^>]*>(.*?)</tr>`))?.[1];
  expect(row("housing-schedule", "housing-closed-2-101")).toContain("1.00 대 1");
  expect(row("housing-schedule", "housing-closed-2-102")).toContain("5.00 대 1");
  expect(row("housing-scores", "housing-scores-2-101")).toContain('data-cutoff="35"');
  expect(row("housing-scores", "housing-scores-2-102")).toContain('data-cutoff="65"');
});
