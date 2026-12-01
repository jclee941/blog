import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { competition, cutoffs, schedule, weekOf } from "../../automation/opendata";
import type { Complex } from "../../automation/opendata";
import { run } from "../../automation/worker";
import { fixture } from "./fixture";

const DIDIMDOL = "/B551408/didimdol-loan-rate/didimdol-info";
const JEONSE = "/B551408/rent-loan-rate-info/rate-list";
const BLOCKS = ["housing-schedule", "housing-scores", "loan-didimdol", "loan-jeonse"];
/** The gateway's 200 answer for a refused request: 04 the provider did not answer, 30 unknown key. */
const refusal = (reason: string) =>
  `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>${reason}</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;

const announcement = (
  id: string,
  name: string,
  from: string,
  to: string,
  extra: Record<string, unknown> = {},
) => ({
  HOUSE_MANAGE_NO: id,
  HOUSE_NM: name,
  HOUSE_DTL_SECD_NM: "민영",
  SUBSCRPT_AREA_CODE_NM: "경기",
  HSSPLY_ADRES: "경기도 용인시 처인구 원삼면",
  TOT_SUPLY_HSHLDCO: 100,
  RCRIT_PBLANC_DE: "2026-11-20",
  RCEPT_BGNDE: from,
  RCEPT_ENDDE: to,
  GNRL_RNK1_CRSPAREA_RCPTDE: from,
  PBLANC_URL: `https://www.applyhome.co.kr/notice/${id}`,
  ...extra,
});
// The rate of a term and an income ceiling is 2 + years / 100 + income / 10000: 2.3 for 10 years, 2000.
const didimdol = `<response><header><resultCode>00</resultCode></header><body><item><applyDy>20261130</applyDy>${[
  10, 15, 20, 30,
]
  .flatMap((years) =>
    [2000, 4000, 6000].map(
      (income) =>
        `<interest_${years}y_${income}>${(2 + years / 100 + income / 10000).toFixed(2)}</interest_${years}y_${income}>`,
    ),
  )
  .join("")}</item></body></response>`;
const jeonse = (rates: Readonly<Record<string, string>>) =>
  `<response><header><resultCode>00</resultCode></header><body><items>${Object.entries(rates)
    .map(
      ([bank, rate]) =>
        `<item><bssYmdStart>20261116</bssYmdStart><bssYmdEnd>20261122</bssYmdEnd><organId>${bank}</organId><interest4_1>${rate}</interest4_1></item>`,
    )
    .join("")}</items></body></response>`;

/**
 * Noon of Wednesday 2026-12-02 in Korea with one complex receiving this week and one that closed
 * last week, announced its winners and has a competition rate and a winning score.
 */
async function stocked() {
  const f = await fixture();
  onTestFinished(() => setSystemTime());
  setSystemTime(new Date("2026-12-02T03:00:00Z"));
  f.opendata.tables["getAPTLttotPblancDetail"] = [
    announcement("1", "이번 주 단지", "2026-12-01", "2026-12-03"),
    announcement("2", "<b>지난주</b> 단지", "2026-11-23", "2026-11-25", {
      PRZWNER_PRESNATN_DE: "2026-11-27",
    }),
  ];
  f.opendata.tables["getAPTLttotPblancMdl"] = [
    { HOUSE_MANAGE_NO: "1", HOUSE_TY: "084.9409A", LTTOT_TOP_AMOUNT: "59800" },
  ];
  f.opendata.tables["getAPTLttotPblancCmpet"] = [
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: "084.9409A",
      SUBSCRPT_RANK_CODE: 1,
      SUPLY_HSHLDCO: 50,
      REQ_CNT: "700",
    },
  ];
  f.opendata.tables["getAptLttotPblancScore"] = [
    {
      HOUSE_MANAGE_NO: "2",
      HOUSE_TY: "084.9409A",
      RESIDE_SENM: "해당지역",
      LWET_SCORE: "35",
      TOP_SCORE: "60",
    },
  ];
  f.opendata.tables["getAPTApsPrzwnerStat"] = [
    {
      STAT_DE: "202610",
      SUBSCRPT_AREA_CODE_NM: "경기",
      RESIDE_SECD_NM: "해당지역",
      LWET_SCORE: 20,
      MED_SCORE: 60,
      AVRG_SCORE: 55.67,
      TOP_SCORE: 75,
    },
  ];
  f.opendata.documents[DIDIMDOL] = didimdol;
  f.opendata.documents[JEONSE] = jeonse({ 광주은행: "4.44", 산업은행: "0" });
  return f;
}

test("the four blocks reach WordPress with what the calculators read and outside text escaped", async () => {
  const f = await stocked();
  const result: unknown = JSON.parse(await run({ command: "opendata" }, f.env));
  expect(result).toEqual({ published: BLOCKS, failed: [] });
  expect(Object.keys(f.wp.data)).toEqual(BLOCKS);
  const block = (name: string) => f.wp.data[name] ?? "";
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
  expect(block("loan-jeonse")).toContain('data-rate="4.44" data-years="2" data-method="bullet"');
  expect(block("loan-jeonse")).not.toContain("산업은행");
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
    ["article", "housing-week-2026-11-30-1-102", "1-102", escaped],
    ["article", "housing-week-2026-12-07-1-101", "1-101", escaped],
    ["tr", "housing-winners-2", "2", escaped],
    ["tr", "housing-closed-2", "2", escaped],
  ]);
  expect(targets("housing-scores")).toEqual([["tr", "housing-scores-2", "2", escaped]]);
});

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
  expect(cards[0]).toContain("1순위 해당지역 · 1순위 기타지역 접수일");
  expect(cards.find((card) => card.includes("날짜 미제공 단지"))).toContain(
    "bm-apt__status--unknown",
  );
  expect(cards.find((card) => card.includes("사이 날짜 단지"))).toContain("bm-apt__status--gap");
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
    key: name,
    name,
    region: "경기 용인시",
    kind: "민영",
    households: 100,
    reception: { from, to },
    phases: [{ label: "1순위 해당지역", from, to: from }],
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

test("competition counts first-priority applications per home of the general supply", () => {
  const row = (type: string, rank: number, supply: number, applications: number | null) => ({
    type,
    rank,
    supply,
    applications,
  });
  expect(
    competition([
      row("084.9409A", 1, 51, 707),
      row("084.9409A", 1, 51, null),
      row("084.9409A", 2, 51, 9),
      row("084.9708B", 1, 25, 186),
    ]),
  ).toEqual({
    supply: 76,
    applications: 893,
    rate: 893 / 76,
    top: { type: "084.9409A", rate: 707 / 51 },
  });
  expect(competition([row("084.9409A", 2, 51, 9)])).toBeNull();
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
