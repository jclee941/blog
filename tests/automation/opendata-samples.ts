import { onTestFinished, setSystemTime } from "bun:test";
import { fixture } from "./fixture";

export const DIDIMDOL = "/B551408/didimdol-loan-rate/didimdol-info";
export const JEONSE = "/B551408/rent-loan-rate-info/rate-list";
/** The gateway's 200 answer for a refused request: 04 the provider did not answer, 30 unknown key. */
export const refusal = (reason: string) =>
  `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>${reason}</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;

export const announcement = (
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
export const didimdol = `<response><header><resultCode>00</resultCode></header><body><item><applyDy>20261130</applyDy>${[
  10, 15, 20, 30,
]
  .flatMap((years) =>
    [2000, 4000, 6000].map(
      (income) =>
        `<interest_${years}y_${income}>${(2 + years / 100 + income / 10000).toFixed(2)}</interest_${years}y_${income}>`,
    ),
  )
  .join("")}</item></body></response>`;
export const jeonse = (rates: Readonly<Record<string, string>>) =>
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
export async function stocked() {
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
