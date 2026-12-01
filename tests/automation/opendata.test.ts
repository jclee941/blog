import { expect, setSystemTime, test } from "bun:test";
import { competition, cutoffs, schedule, weekOf } from "../../automation/opendata";
import type { Complex } from "../../automation/opendata";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

import { DIDIMDOL, JEONSE, announcement, jeonse, refusal, stocked } from "./opendata-samples";

const BLOCKS = ["housing-schedule", "housing-scores", "loan-didimdol", "loan-jeonse"];

const datasets = (markup: string) =>
  [...markup.matchAll(/href="https:\/\/www\.data\.go\.kr\/data\/(\d+)\/openapi\.do"/g)].map(
    ([, dataset]) => dataset,
  );

test("the four blocks reach WordPress with what the calculators read and outside text escaped", async () => {
  const f = await stocked();
  const result: unknown = JSON.parse(await run({ command: "opendata" }, f.env));
  expect(result).toEqual({ published: BLOCKS, failed: [] });
  expect(Object.keys(f.wp.data)).toEqual(BLOCKS);
  const block = (name: string) => f.wp.data[name] ?? "";
  expect(datasets(block("housing-schedule"))).toEqual(["15098547", "15098905"]);
  expect(datasets(block("housing-scores"))).toEqual(["15098905", "15110812"]);
  expect(datasets(block("loan-didimdol"))).toEqual(["15082028"]);
  expect(datasets(block("loan-jeonse"))).toEqual(["15082033"]);
  expect(block("housing-schedule")).toContain('data-week-start="2026-11-30"');
  expect(block("housing-schedule")).toContain('href="https://www.applyhome.co.kr/notice/1"');
  expect(block("housing-schedule")).toContain("&lt;b&gt;지난주&lt;/b&gt; 단지");
  expect(block("housing-schedule")).not.toContain("<b>지난주");
  expect(block("housing-scores")).toContain(
    '<span data-cutoff="35" data-plan="84㎡A">84㎡A 35점</span>',
  );
  expect(block("housing-scores")).not.toMatch(/<tr[^>]*data-cutoff=/);
  expect(block("loan-didimdol").match(/data-rate=/g)).toHaveLength(12);
  expect(block("loan-didimdol")).toContain('data-rate="2.3" data-years="10"');
  const incomeRows = [
    ...block("loan-didimdol").matchAll(/<th scope="row">(.*?)<\/th>(.*?)<\/tr>/gs),
  ];
  const bands = [
    "2,000만 원 이하",
    "2,000만 원 초과 4,000만 원 이하",
    "4,000만 원 초과 6,000만 원 이하",
  ];
  expect(incomeRows.map(([, label]) => label?.replace(/<br\s*\/?>\s*/g, " "))).toEqual(bands);
  for (const [index, band] of bands.entries()) {
    for (const years of [10, 15, 20, 30]) {
      const rate = (2 + years / 100 + (index + 1) / 5).toFixed(2);
      const button =
        incomeRows[index]?.[2]?.match(
          new RegExp(`<button\\b[^>]*data-years="${years}"[^>]*>[^<]*</button>`),
        )?.[0] ?? "";
      expect(button).toContain(`data-rate="${Number(rate)}"`);
      expect(button).toContain(`>${rate}%</button>`);
      const name = button.match(/aria-label="([^"]+)"/)?.[1];
      expect(name).toContain(`${rate}%`);
      expect(name).toContain(`${years}년`);
      expect(name).toContain(`연 소득 ${band}`);
      expect(button.match(/data-rate-source="([^"]+)"/)?.[1]).toContain(`연 소득 ${band}`);
    }
  }
  expect(block("loan-jeonse")).toContain('data-rate="4.44" data-years="2" data-method="bullet"');
  expect(block("loan-jeonse")).not.toContain("산업은행");
});

test.each([
  ["getAptLttotPblancScore", "15110812"],
  ["getAPTApsPrzwnerStat", "15098905"],
])("when %s is empty the scores block cites only its displayed table", async (empty, dataset) => {
  const f = await stocked();
  f.opendata.tables[empty] = [];

  await run({ command: "opendata" }, f.env);

  expect(datasets(f.wp.data["housing-scores"] ?? "")).toEqual([dataset]);
  expect((f.wp.data["housing-scores"] ?? "").includes('id="housing-regional-scores"')).toBe(
    dataset === "15110812",
  );
});

test("regional score coverage counts distinct published regions for the selected month and residence", async () => {
  const f = await stocked();
  const [row] = f.opendata.tables["getAPTApsPrzwnerStat"] ?? [];
  if (!row) throw new Error("Missing regional score fixture");
  f.opendata.tables["getAPTApsPrzwnerStat"] = [
    row,
    row,
    { ...row, SUBSCRPT_AREA_CODE_NM: "충북" },
    { ...row, SUBSCRPT_AREA_CODE_NM: "서울", RESIDE_SECD_NM: "기타지역" },
    { ...row, SUBSCRPT_AREA_CODE_NM: "강원", STAT_DE: "202609" },
  ];
  await run({ command: "opendata" }, f.env);
  const block = f.wp.data["housing-scores"] ?? "";
  expect(block).toContain('href="#housing-regional-scores">지역별 당첨 가점 (2026년 10월)');
  expect(block).toContain("공개된 2개 지역");
});

test("winning score markup exposes each plan's cutoff without marking the whole complex", async () => {
  const f = await stocked();
  f.opendata.tables["getAptLttotPblancScore"] = [
    ["059.9000A", 61],
    ["059.9000B", 58],
    ["073.9000A", 55],
    ["073.9000T", 44],
    ["084.9000A", 67],
    ["084.9000B", 64],
    ["101.9000", 69],
  ].map(([type, lowest]) => ({
    HOUSE_MANAGE_NO: "2",
    HOUSE_TY: type,
    RESIDE_SENM: "해당지역",
    LWET_SCORE: lowest,
    TOP_SCORE: 74,
  }));

  await run({ command: "opendata" }, f.env);

  const markup = f.wp.data["housing-scores"] ?? "";
  expect(
    [...markup.matchAll(/<span data-cutoff="(\d+)" data-plan="([^"]+)">/g)].map(
      ([, cutoff, plan]) => ({ cutoff, plan }),
    ),
  ).toEqual([
    { cutoff: "61", plan: "59㎡A" },
    { cutoff: "58", plan: "59㎡B" },
    { cutoff: "55", plan: "73㎡A" },
    { cutoff: "44", plan: "73㎡T" },
    { cutoff: "67", plan: "84㎡A" },
    { cutoff: "64", plan: "84㎡B" },
    { cutoff: "69", plan: "101㎡" },
  ]);
  expect(markup).not.toMatch(/<tr[^>]*data-cutoff=/);
});

test("housing search destinations distinguish weeks, results and notices and escape the complex name", async () => {
  const f = await stocked();
  const name = '용인 "봄" & <숲>';
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("1", name, "2026-12-01", "2026-12-07", { PBLANC_NO: "101" }),
    announcement("1", name, "2026-12-01", "2026-12-02", { PBLANC_NO: "102" }),
    announcement("2", name, "2026-11-23", "2026-11-25", { PRZWNER_PRESNATN_DE: "2026-12-01" }),
  ];
  f.opendata.tables["getAPTLttotPblancMdl"] = [
    { HOUSE_MANAGE_NO: "1", PBLANC_NO: "101", HOUSE_TY: "084A", LTTOT_TOP_AMOUNT: "59800" },
    { HOUSE_MANAGE_NO: "1", PBLANC_NO: "102", HOUSE_TY: "059B", LTTOT_TOP_AMOUNT: null },
  ];

  await run({ command: "opendata" }, f.env);

  const targets = (block: string) => {
    const marked: (string | null)[][] = [];
    new HTMLRewriter()
      .on("[data-complex-name]", {
        element(el) {
          marked.push([
            el.tagName,
            el.getAttribute("id"),
            el.getAttribute("data-complex-key"),
            el.getAttribute("data-complex-name"),
          ]);
        },
      })
      .transform(f.wp.data[block] ?? "");
    return marked;
  };
  const escaped = "용인 &quot;봄&quot; &amp; &lt;숲&gt;";
  expect(targets("housing-schedule")).toEqual([
    ["article", "housing-week-2026-11-30-1-101", "1-101", escaped],
    ["details", "housing-price-1-101", "1-101", escaped],
    ["article", "housing-week-2026-11-30-1-102", "1-102", escaped],
    ["article", "housing-week-2026-12-07-1-101", "1-101", escaped],
    ["tr", "housing-winners-2", "2", escaped],
    ["tr", "housing-closed-2", "2", escaped],
  ]);
  expect(targets("housing-scores")).toEqual([["tr", "housing-scores-2", "2", escaped]]);
});

test.each(["winners", "competition", "both", "neither"])(
  "supply areas and jump destinations match all displayed schedule sections (results: %s)",
  async (results) => {
    const winners = results === "winners" || results === "both";
    const closed = results === "competition" || results === "both";
    const f = await stocked();
    f.opendata.tables["getAPTLttotPblancDetail"] = [
      announcement("1", "이번 주 단지", "2026-12-02", "2026-12-04"),
      ...(results !== "neither"
        ? [
            announcement("2", "다음 주 단지", "2026-12-07", "2026-12-09", {
              SUBSCRPT_AREA_CODE_NM: "부산",
              HSSPLY_ADRES: "부산광역시 동래구",
            }),
          ]
        : []),
      announcement("3", "지난 분양 단지", "2026-11-10", closed ? "2026-11-25" : "2026-11-11", {
        SUBSCRPT_AREA_CODE_NM: "제주",
        HSSPLY_ADRES: "제주특별자치도 제주시",
        PRZWNER_PRESNATN_DE: winners ? "2026-12-03" : null,
      }),
    ];
    await run({ command: "opendata" }, f.env);

    const markup = f.wp.data["housing-schedule"] ?? "";
    const attributes = (selector: string, name: string) => {
      const values: (string | null)[] = [];
      new HTMLRewriter()
        .on(selector, {
          element(el) {
            values.push(el.getAttribute(name));
          },
        })
        .transform(markup);
      return values;
    };
    expect(attributes("[data-schedule-week]", "data-schedule-week")).toEqual(["this", "next"]);
    expect(attributes('[data-schedule-week="this"] article', "data-supply-region")).toEqual([
      "경기",
    ]);
    expect(attributes('[data-schedule-week="next"] article', "data-supply-region")).toEqual(
      results === "neither" ? [] : ["부산"],
    );
    expect(attributes('[data-schedule-results="winners"] tbody tr', "data-supply-region")).toEqual(
      winners ? ["제주"] : [],
    );
    expect(attributes('[data-schedule-results="closed"] tbody tr', "data-supply-region")).toEqual(
      closed ? ["제주"] : [],
    );
    const sections = [
      "housing-this-week",
      "housing-next-week",
      ...(winners ? ["housing-winners"] : []),
      ...(closed ? ["housing-competition"] : []),
    ];
    expect(attributes("h2", "id")).toEqual(sections);
    expect(attributes("nav[aria-label] a", "href")).toEqual(sections.map((id) => `#${id}`));
  },
);

test("winning plan labels cannot inject HTML or attributes", async () => {
  const f = await stocked();
  f.opendata.tables["getAptLttotPblancScore"] = [
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: '73"<img src=x onerror=alert(1)>&',
      RESIDE_SENM: "해당지역",
      LWET_SCORE: 44,
      TOP_SCORE: 60,
    },
  ];

  await run({ command: "opendata" }, f.env);

  expect(f.wp.data["housing-scores"]).toContain(
    '<span data-cutoff="44" data-plan="73&quot;&lt;img src=x onerror=alert(1)&gt;&amp;">73&quot;&lt;img src=x onerror=alert(1)&gt;&amp; 44점</span>',
  );
});

test("a source that refuses keeps its block out while the others are stored", async () => {
  const f = await stocked();
  f.opendata.documents[JEONSE] = refusal("30");
  const result: unknown = JSON.parse(await run({ command: "opendata" }, f.env));
  expect(result).toEqual({
    published: BLOCKS.slice(0, 3),
    failed: [{ block: "loan-jeonse", code: "data-go-kr-refused-30" }],
  });
  expect(Object.keys(f.wp.data)).toEqual(BLOCKS.slice(0, 3));
  // Only a provider outage is worth asking again.
  expect(f.opendata.requests[JEONSE]).toBe(1);
});

test("a provider outage is asked again and gives up after three requests", async () => {
  const f = await stocked();
  f.opendata.documents[JEONSE] = [refusal("04"), refusal("04"), jeonse({ 광주은행: "4.44" })];
  f.opendata.documents[DIDIMDOL] = refusal("04");
  const result: unknown = JSON.parse(await run({ command: "opendata" }, f.env));
  expect(result).toEqual({
    published: ["housing-schedule", "housing-scores", "loan-jeonse"],
    failed: [{ block: "loan-didimdol", code: "data-go-kr-refused-04" }],
  });
  expect(f.opendata.requests).toEqual({ [DIDIMDOL]: 3, [JEONSE]: 3 });
});

test("no block at all is a retryable failure", async () => {
  const f = await fixture();
  f.opendata.documents[DIDIMDOL] = 503;
  f.opendata.documents[JEONSE] = 503;
  const error = await run({ command: "opendata" }, f.env).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "opendata-unavailable", transient: true });
  expect(f.wp.data).toEqual({});
});

test("without the service key the command is not configured", async () => {
  const f = await stocked();
  const error = await run(
    { command: "opendata" },
    { ...f.env, DATA_GO_KR_SERVICE_KEY: undefined },
  ).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: "opendata-not-configured" });
  expect(f.wp.data).toEqual({});
});

test("announcements beyond the gateway's first page are read", async () => {
  const f = await stocked();
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    ...Array.from({ length: 500 }, (_, index) =>
      announcement(`old-${index}`, `지난 단지 ${index}`, "2026-10-20", "2026-10-22"),
    ),
    announcement("501", "둘째 쪽 단지", "2026-12-01", "2026-12-03"),
  ];
  await run({ command: "opendata" }, f.env);
  expect(f.wp.data["housing-schedule"]).toContain("둘째 쪽 단지");
});

test.each([
  ["2026-11-30T14:59:59Z", "2026-11-30", "upcoming", "접수 예정"],
  ["2026-11-30T15:00:00Z", "2026-12-01", "active", "특별공급 접수일"],
  ["2026-12-01T15:00:00Z", "2026-12-02", "active", "특별공급 접수일"],
  ["2026-12-02T15:00:00Z", "2026-12-03", "gap", "접수일 아님"],
  ["2026-12-03T15:00:00Z", "2026-12-04", "active", "1순위 해당지역 접수일"],
  ["2026-12-04T15:00:00Z", "2026-12-05", "active", "1순위 경기지역 접수일"],
  ["2026-12-05T15:00:00Z", "2026-12-06", "active", "1순위 기타지역 접수일"],
  ["2026-12-06T15:00:00Z", "2026-12-07", "active", "2순위 해당지역 접수일"],
  ["2026-12-07T15:00:00Z", "2026-12-08", "active", "2순위 경기지역 접수일"],
  ["2026-12-08T15:00:00Z", "2026-12-09", "active", "2순위 기타지역 접수일"],
  ["2026-12-09T15:00:00Z", "2026-12-10", "ended", "접수 종료"],
])(
  "housing cards classify actual regional reception days at %s",
  async (instant, day, state, label) => {
    const f = await stocked();
    setSystemTime(new Date(instant));
    f.opendata.tables["getAPTLttotPblancDetail"] = [
      announcement("1", "지역별 접수 단지", "2026-12-01", "2026-12-09", {
        SPSPLY_RCEPT_BGNDE: "2026-12-01",
        SPSPLY_RCEPT_ENDDE: "2026-12-02",
        GNRL_RNK1_CRSPAREA_RCPTDE: "2026-12-04",
        GNRL_RNK1_ETC_GG_RCPTDE: "2026-12-05",
        GNRL_RNK1_ETC_AREA_RCPTDE: "2026-12-06",
        GNRL_RNK2_CRSPAREA_RCPTDE: "2026-12-07",
        GNRL_RNK2_ETC_GG_RCPTDE: "2026-12-08",
        GNRL_RNK2_ETC_AREA_RCPTDE: "2026-12-09",
      }),
    ];

    await run({ command: "opendata" }, f.env);

    const statuses = [
      ...(f.wp.data["housing-schedule"] ?? "").matchAll(
        /<p class="bm-apt__status[^>]*>(.*?)<\/p>/g,
      ),
    ];
    expect(statuses.length).toBeGreaterThan(0);
    for (const status of statuses) {
      expect(status[0]).toContain(`bm-apt__status--${state}`);
      expect(status[1]).toContain(`${day} (KST) 기준`);
      expect(status[1]).toContain(label);
    }
  },
);

test("housing cards put today's actual phases first and keep incomplete dates uncertain", async () => {
  const f = await stocked();
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("ended", "접수 끝난 단지", "2026-11-30", "2026-12-01"),
    announcement("gap", "사이 날짜 단지", "2026-12-01", "2026-12-04", {
      GNRL_RNK2_CRSPAREA_RCPTDE: "2026-12-04",
    }),
    announcement("unknown", "날짜 미제공 단지", "2026-12-01", "2026-12-04", {
      GNRL_RNK1_CRSPAREA_RCPTDE: null,
    }),
    announcement("active", "오늘 접수 단지", "2026-12-02", "2026-12-04", {
      GNRL_RNK1_ETC_AREA_RCPTDE: "2026-12-02",
    }),
    announcement("upcoming", "접수 예정 단지", "2026-12-04", "2026-12-05"),
  ];

  await run({ command: "opendata" }, f.env);

  const block = f.wp.data["housing-schedule"] ?? "";
  const cards = [...block.matchAll(/<article class="bm-apt"[^>]*>(.*?)<\/article>/g)].map(
    (match) => match[1] ?? "",
  );
  expect(cards).toHaveLength(5);
  expect(cards[0]).toContain("오늘 접수 단지");
  expect(cards[0]).toContain("1순위 해당지역·기타지역 접수일");
  expect(cards.find((card) => card.includes("날짜 미제공 단지"))).toContain(
    "bm-apt__status--unknown",
  );
  expect(cards.find((card) => card.includes("사이 날짜 단지"))).toContain("bm-apt__status--gap");
});

test("winner table exports each published result date even after the reception card disappears", async () => {
  const f = await stocked();
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("1", "접수 종료 단지", "2026-11-23", "2026-11-24", {
      PBLANC_NO: "42",
      PRZWNER_PRESNATN_DE: "2026-12-01",
      CNTRCT_CNCLS_BGNDE: "2026-12-31",
      CNTRCT_CNCLS_ENDDE: "2027-01-02",
    }),
    announcement("2", "계약일 미정 단지", "2026-11-23", "2026-11-24", {
      PRZWNER_PRESNATN_DE: "2026-12-02",
      CNTRCT_CNCLS_BGNDE: "2026-12-31",
    }),
  ];

  await run({ command: "opendata" }, f.env);

  const events: (string | null)[][] = [];
  new HTMLRewriter()
    .on('tr[data-as-of="2026-12-02"] [data-event-key]', {
      element(el) {
        events.push(
          ["data-event-key", "data-start", "data-end"].map((name) => el.getAttribute(name)),
        );
      },
    })
    .transform(f.wp.data["housing-schedule"] ?? "");
  expect(events).toEqual([
    ["winner", "2026-12-01", "2026-12-01"],
    ["contract", "2026-12-31", "2027-01-02"],
    ["winner", "2026-12-02", "2026-12-02"],
  ]);
});

test("calendar rows combine only equal regional ranges within a rank, across both weekly copies", async () => {
  const f = await stocked();
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("1", "두 주 접수 단지", "2026-12-01", "2026-12-07", {
      SPSPLY_RCEPT_BGNDE: "2026-11-30",
      GNRL_RNK1_CRSPAREA_ENDDE: "2026-12-02",
      GNRL_RNK1_ETC_GG_RCPTDE: "2026-12-01",
      GNRL_RNK1_ETC_GG_ENDDE: "2026-12-03",
      GNRL_RNK1_ETC_AREA_RCPTDE: "2026-12-01",
      GNRL_RNK1_ETC_AREA_ENDDE: "2026-12-02",
      GNRL_RNK2_CRSPAREA_RCPTDE: "2026-12-01",
      GNRL_RNK2_CRSPAREA_ENDDE: "2026-12-02",
      PRZWNER_PRESNATN_DE: "2026-12-10",
      CNTRCT_CNCLS_BGNDE: "2026-12-28",
      CNTRCT_CNCLS_ENDDE: "2027-01-02",
      MVN_PREARNGE_YM: "202801",
    }),
    announcement("2", "세부 날짜 미제공 단지", "2026-12-07", "2026-12-08", {
      GNRL_RNK1_CRSPAREA_RCPTDE: "2026-12-32",
      PRZWNER_PRESNATN_DE: "2027-02-29",
      CNTRCT_CNCLS_BGNDE: "2026-12-22",
      CNTRCT_CNCLS_ENDDE: "2026-12-20",
    }),
  ];

  await run({ command: "opendata" }, f.env);

  const markup = f.wp.data["housing-schedule"] ?? "";
  const events = (card: string) => {
    const rows: (string | null)[][] = [];
    new HTMLRewriter()
      .on(`article[data-complex-key="${card}"][data-as-of="2026-12-02"] dl > div[data-event-key]`, {
        element(el) {
          rows.push(
            ["data-event-key", "data-start", "data-end"].map((name) => el.getAttribute(name)),
          );
        },
      })
      .transform(markup);
    return rows;
  };
  const rows = [
    ["special", "2026-11-30", "2026-11-30"],
    ["rank1-local-other", "2026-12-01", "2026-12-02"],
    ["rank1-gyeonggi", "2026-12-01", "2026-12-03"],
    ["rank2-local", "2026-12-01", "2026-12-02"],
    ["winner", "2026-12-10", "2026-12-10"],
    ["contract", "2026-12-28", "2027-01-02"],
  ];
  expect(events("1")).toEqual([...rows, ...rows]);
  expect(events("2")).toEqual([["reception", "2026-12-07", "2026-12-08"]]);
  expect(markup).toContain("<dt>1순위 해당지역·기타지역</dt>");
});

test.each([
  ["GNRL_RNK1_CRSPAREA", "1순위 해당지역"],
  ["GNRL_RNK1_ETC_GG", "1순위 경기지역"],
  ["GNRL_RNK1_ETC_AREA", "1순위 기타지역"],
  ["GNRL_RNK2_CRSPAREA", "2순위 해당지역"],
  ["GNRL_RNK2_ETC_GG", "2순위 경기지역"],
  ["GNRL_RNK2_ETC_AREA", "2순위 기타지역"],
])("housing cards include the end of each regional reception range: %s", async (field, label) => {
  const f = await stocked();
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("1", "여러 날 접수 단지", "2026-12-01", "2026-12-02", {
      GNRL_RNK1_CRSPAREA_RCPTDE: null,
      [`${field}_RCPTDE`]: "2026-12-01",
      [`${field}_ENDDE`]: "2026-12-02",
    }),
  ];

  await run({ command: "opendata" }, f.env);

  const block = f.wp.data["housing-schedule"] ?? "";
  expect(block).toContain("bm-apt__status--active");
  expect(block).toContain(`${label} 접수일`);
  expect(block).toContain(`<dt>${label}</dt><dd>12월 1일(화)~2일(수)</dd>`);
});

test("a failed refresh after Korean midnight keeps the visible status anchored to its original date", async () => {
  const f = await stocked();
  setSystemTime(new Date("2026-12-01T14:59:59Z"));
  await run({ command: "opendata" }, f.env);
  const before = f.wp.data["housing-schedule"];
  f.opendata.tables["getAPTLttotPblancDetail"] = [{ RCRIT_PBLANC_DE: "2026-11-20" }];
  setSystemTime(new Date("2026-12-01T15:00:00Z"));

  const result: unknown = JSON.parse(await run({ command: "opendata" }, f.env));

  expect(result).toMatchObject({ published: ["loan-didimdol", "loan-jeonse"] });
  expect(f.wp.data["housing-schedule"]).toBe(before);
  expect(f.wp.data["housing-schedule"]).toContain("2026-12-01 (KST) 기준 · 1순위 해당지역 접수일");
});

test("a week runs from Monday to Sunday", () => {
  expect(weekOf("2026-12-02")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
  expect(weekOf("2026-12-06")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
  expect(weekOf("2026-11-30", 1)).toEqual({ from: "2026-12-07", to: "2026-12-13" });
});

test("the schedule sorts complexes into this week, next week, this week's results and recent closings", () => {
  const complex = (
    name: string,
    from: string,
    to: string,
    winners: string | null = null,
  ): Complex => ({
    id: name,
    notice: "",
    key: name,
    name,
    supplyRegion: "경기",
    region: "경기 용인시",
    kind: "민영",
    households: 100,
    reception: { from, to },
    phases: [{ key: "rank1-local", label: "1순위 해당지역", from, to: from }],
    winners,
    contract: null,
    moveIn: null,
    priceCap: false,
    url: null,
  });
  const view = schedule(
    [
      complex("다음 주", "2026-12-07", "2026-12-09"),
      complex("이번 주 늦게", "2026-12-03", "2026-12-04"),
      complex("지난주에 시작", "2026-11-27", "2026-11-30"),
      complex("지난주 마감", "2026-11-23", "2026-11-25", "2026-12-01"),
      complex("오래전 마감", "2026-11-10", "2026-11-12", "2026-11-20"),
    ],
    "2026-12-02",
  );
  const names = (complexes: readonly Complex[]) => complexes.map(({ name }) => name);
  expect({
    thisWeek: names(view.thisWeek.complexes),
    nextWeek: names(view.nextWeek.complexes),
    winners: names(view.winners),
    closed: names(view.closed),
  }).toEqual({
    thisWeek: ["지난주에 시작", "이번 주 늦게"],
    nextWeek: ["다음 주"],
    winners: ["지난주 마감"],
    closed: ["지난주에 시작", "지난주 마감"],
  });
});

test("competition sums regional applications but counts each plan's general supply once", () => {
  const row = (type: string, rank: number, supply: number | null, applications: number) => ({
    type,
    rank,
    supply,
    applications,
  });
  expect(
    competition([
      row("084.9409A", 1, 51, 707),
      row("084.9409A", 1, null, 3),
      row("084.9409A", 2, 51, 9),
      row("084.9708B", 1, 25, 186),
      row("059.9000", 1, 0, 0),
    ]),
  ).toEqual({
    supply: 76,
    applications: 896,
    rate: 896 / 76,
    top: { type: "084.9409A", rate: 710 / 51 },
  });
  expect(competition([row("084.9409A", 2, 51, 9)])).toBeNull();
});

test("closed complexes show only complete competition figures from first-priority rows", async () => {
  const f = await stocked();
  const row = (id: string, type: string, supply: number | null, applications?: number | null) => ({
    HOUSE_MANAGE_NO: id,
    HOUSE_TY: type,
    SUBSCRPT_RANK_CODE: 1,
    SUPLY_HSHLDCO: supply,
    REQ_CNT: applications,
  });
  const cases = [
    { id: "1", cells: ["10세대", "미집계", "미집계", "미집계"] },
    { id: "2", cells: ["15세대", "미집계", "미집계", "미집계"] },
    { id: "3", cells: ["10세대", "0건", "0.00 대 1", "0.00 대 1<small>84㎡A</small>"] },
    { id: "4", cells: ["미집계", "3건", "미집계", "미집계"] },
    { id: "5", cells: ["미집계", "미집계", "미집계", "미집계"] },
    { id: "6", cells: ["미집계", "미집계", "미집계", "미집계"] },
  ];
  f.opendata.tables["getAPTLttotPblancDetail"] = cases.map(({ id }) =>
    announcement(id, `단지 ${id}`, "2026-11-23", "2026-11-25"),
  );
  f.opendata.tables["getAPTLttotPblancCmpet"] = [
    row("1", "084A", 10),
    row("2", "084A", 10, 3),
    row("2", "084A", 10, null),
    row("2", "059B", 5, 2),
    row("3", "084A", 10, 0),
    row("4", "084A", 10, 1),
    row("4", "059B", null, 2),
    { ...row("5", "084A", 10, 0), SUBSCRPT_RANK_CODE: 2 },
  ];

  await run({ command: "opendata" }, f.env);

  for (const { id, cells } of cases) {
    const markup =
      f.wp.data["housing-schedule"]?.split(`id="housing-closed-${id}"`)[1]?.split("</tr>")[0] ?? "";
    const actual = [...markup.matchAll(/<td>(.*?)<\/td>/g)].slice(1).map(([, cell]) => cell);
    expect(actual).toEqual(cells);
  }
});

test("winning scores keep the plans with a score among applicants living in the supply area", () => {
  const row = (type: string, residence: string, lowest: number | null, highest: number | null) => ({
    type,
    residence,
    lowest,
    highest,
  });
  expect(
    cutoffs([
      row("084.9100", "해당지역", 69, 74),
      row("084.9100", "해당지역", 70, 73),
      row("084.8200", "해당지역", 67, 70),
      row("059.9000A", "해당지역", 47, 53),
      row("059.9000A", "기타지역", 30, 40),
      row("074.0000B", "해당지역", null, null),
      row("101.0000", "해당지역", 0, 0),
    ]),
  ).toEqual({
    lowest: 47,
    highest: 74,
    plans: [
      { plan: "84㎡ (084.9100)", lowest: 69 },
      { plan: "84㎡ (084.8200)", lowest: 67 },
      { plan: "59㎡A", lowest: 47 },
    ],
  });
  expect(cutoffs([row("084.9100", "기타지역", 60, 70)])).toBeNull();
});
