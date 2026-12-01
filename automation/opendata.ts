import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Settings } from "./config";
import { kstDay } from "./digest";
import { request, WorkerError } from "./http";
import { record } from "./runlog";
import { many } from "./rss";
import { connect } from "./wordpress";
import { reportOpenDataOutcomes } from "./opendata-alerts";

const DAY_MS = 86_400_000;
// An announcement this recent still has its reception, its result or its contract ahead.
const ANNOUNCED_WITHIN_DAYS = 60;
// How long a closed reception keeps its competition rate on the schedule.
const CLOSED_WITHIN_DAYS = 14;
// Winning scores stay comparable for about a month; the newest complexes with scores are shown.
const SCORED_WITHIN_DAYS = 30;
const MAX_SCORED = 15;
// Regional statistics are monthly and published late: the newest month within this window is shown.
const REGIONAL_WITHIN_DAYS = 120;
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
// The gateway's refusal 04 ("HTTP error"): the provider behind it did not answer. Measured
// 2026-11-30 on the jeonse rate service: 5 of 51 identical requests, never two in a row, and the
// first scheduled-style run in the cluster lost that block to one. The same request is sent again.
const PROVIDER_OUTAGE = "04";
const DOCUMENT_ATTEMPTS = 3;
const MAX_BYTES = 3_000_000;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;
const LOAN_TERMS = [10, 15, 20, 30] as const;
const LOAN_INCOMES = [2000, 4000, 6000] as const;
// 청약홈 (한국부동산원) is served by api.odcloud.kr, 한국주택금융공사 by apis.data.go.kr.
const APPLYHOME = {
  announcements: "/ApplyhomeInfoDetailSvc/v1/getAPTLttotPblancDetail",
  models: "/ApplyhomeInfoDetailSvc/v1/getAPTLttotPblancMdl",
  competition: "/ApplyhomeInfoCmpetRtSvc/v1/getAPTLttotPblancCmpet",
  scores: "/ApplyhomeInfoCmpetRtSvc/v1/getAptLttotPblancScore",
  regionalScores: "/ApplyhomeStatSvc/v1/getAPTApsPrzwnerStat",
} as const;
const HOUSING_FINANCE = {
  didimdol: "/B551408/didimdol-loan-rate/didimdol-info",
  jeonse: "/B551408/rent-loan-rate-info/rate-list",
} as const;

/** A calendar day as YYYY-MM-DD; such days compare and sort as text. */
type Day = string;
type Span = { readonly from: Day; readonly to: Day };
type Context = { readonly env: Settings; readonly signal: AbortSignal; readonly key: string };

const calendarDay = z.iso.date();
const dayOrNull = z
  .string()
  .nullish()
  .transform((value) => (value && calendarDay.safeParse(value).success ? value : null));
/** "20261130" as "2026-11-30". */
const compactDay = z
  .string()
  .regex(/^\d{8}$/)
  .transform((value) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`)
  .pipe(calendarDay);
// The gateways write a number as a number, as digits in a string and as "-" for no value.
const numberOrNull = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((value) => {
    const text = String(value ?? "")
      .replaceAll(",", "")
      .trim();
    const parsed = text === "" ? Number.NaN : Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  });
const span = (from: Day | null, to: Day | null): Span | null =>
  from && to && from <= to ? { from, to } : null;
// A published phase start is a known reception day even when no usable end is supplied.
const phaseSpan = (from: Day | null, to: Day | null): Span | null =>
  from ? (span(from, to) ?? { from, to: from }) : null;
const fragmentPart = (id: string) =>
  /^\d+$/.test(id) ? id : `x${Buffer.from(id).toString("hex")}`;

type ScheduleEvent = Span & { readonly key: string; readonly label: string };
const regions = [
  ["CRSPAREA", "local", "해당지역"],
  ["ETC_GG", "gyeonggi", "경기지역"],
  ["ETC_AREA", "other", "기타지역"],
] as const;
type RegionalDate = `GNRL_RNK${1 | 2}_${(typeof regions)[number][0]}_${"RCPTDE" | "ENDDE"}`;

function regionalPhases(row: Record<RegionalDate, Day | null>, rank: 1 | 2): ScheduleEvent[] {
  const groups = new Map<string, Span & { keys: string[]; labels: string[] }>();
  for (const [field, key, label] of regions) {
    const period = phaseSpan(
      row[`GNRL_RNK${rank}_${field}_RCPTDE`],
      row[`GNRL_RNK${rank}_${field}_ENDDE`],
    );
    if (!period) continue;
    const dates = `${period.from}/${period.to}`;
    const group = groups.get(dates);
    if (group) {
      group.keys.push(key);
      group.labels.push(label);
    } else {
      groups.set(dates, { ...period, keys: [key], labels: [label] });
    }
  }
  return [...groups.values()].map(({ from, to, keys, labels }) => ({
    from,
    to,
    key: `rank${rank}-${keys.join("-")}`,
    label: `${rank}순위 ${labels.join("·")}`,
  }));
}

/** One apartment sale announcement; null when it names no reception days. */
const AnnouncementSchema = z
  .object({
    HOUSE_MANAGE_NO: z.string().min(1),
    PBLANC_NO: z.union([z.string().trim(), z.number()]).nullish(),
    HOUSE_NM: z.string().trim().min(1),
    HOUSE_DTL_SECD_NM: z.string().nullish(),
    SUBSCRPT_AREA_CODE_NM: z.string().trim().min(1),
    HSSPLY_ADRES: z.string().nullish(),
    TOT_SUPLY_HSHLDCO: numberOrNull,
    RCEPT_BGNDE: dayOrNull,
    RCEPT_ENDDE: dayOrNull,
    SPSPLY_RCEPT_BGNDE: dayOrNull,
    SPSPLY_RCEPT_ENDDE: dayOrNull,
    GNRL_RNK1_CRSPAREA_RCPTDE: dayOrNull,
    GNRL_RNK1_CRSPAREA_ENDDE: dayOrNull,
    GNRL_RNK1_ETC_GG_RCPTDE: dayOrNull,
    GNRL_RNK1_ETC_GG_ENDDE: dayOrNull,
    GNRL_RNK1_ETC_AREA_RCPTDE: dayOrNull,
    GNRL_RNK1_ETC_AREA_ENDDE: dayOrNull,
    GNRL_RNK2_CRSPAREA_RCPTDE: dayOrNull,
    GNRL_RNK2_CRSPAREA_ENDDE: dayOrNull,
    GNRL_RNK2_ETC_GG_RCPTDE: dayOrNull,
    GNRL_RNK2_ETC_GG_ENDDE: dayOrNull,
    GNRL_RNK2_ETC_AREA_RCPTDE: dayOrNull,
    GNRL_RNK2_ETC_AREA_ENDDE: dayOrNull,
    PRZWNER_PRESNATN_DE: dayOrNull,
    CNTRCT_CNCLS_BGNDE: dayOrNull,
    CNTRCT_CNCLS_ENDDE: dayOrNull,
    MVN_PREARNGE_YM: z.string().nullish(),
    PARCPRC_ULS_AT: z.string().nullish(),
    PBLANC_URL: z.string().nullish(),
  })
  .transform((row) => {
    const reception = span(row.RCEPT_BGNDE, row.RCEPT_ENDDE);
    if (!reception) return null;
    // "경기도 용인시 처인구 ..." names the city second; the first word repeats the area.
    const city = row.HSSPLY_ADRES?.trim().split(/\s+/)[1];
    const url = HttpUrlSchema.safeParse(row.PBLANC_URL);
    const special = phaseSpan(row.SPSPLY_RCEPT_BGNDE, row.SPSPLY_RCEPT_ENDDE);
    return {
      id: row.HOUSE_MANAGE_NO,
      notice: String(row.PBLANC_NO ?? ""),
      key: [row.HOUSE_MANAGE_NO, String(row.PBLANC_NO ?? "")]
        .filter(Boolean)
        .map(fragmentPart)
        .join("-"),
      name: row.HOUSE_NM,
      supplyRegion: row.SUBSCRPT_AREA_CODE_NM,
      region: city ? `${row.SUBSCRPT_AREA_CODE_NM} ${city}` : row.SUBSCRPT_AREA_CODE_NM,
      // 민영 or 국민.
      kind: row.HOUSE_DTL_SECD_NM?.trim() ?? "",
      households: row.TOT_SUPLY_HSHLDCO,
      reception,
      phases: [
        ...(special ? [{ key: "special", label: "특별공급", ...special }] : []),
        ...regionalPhases(row, 1),
        ...regionalPhases(row, 2),
      ],
      winners: row.PRZWNER_PRESNATN_DE,
      contract: span(row.CNTRCT_CNCLS_BGNDE, row.CNTRCT_CNCLS_ENDDE),
      // YYYYMM.
      moveIn: row.MVN_PREARNGE_YM ?? null,
      priceCap: row.PARCPRC_ULS_AT === "Y",
      url: url.success ? url.data : null,
    };
  });
export type Complex = NonNullable<z.output<typeof AnnouncementSchema>>;

// A floor plan: HOUSE_TY is the exclusive area and a plan letter ("084.9409A"), the amount its
// highest sale price in units of 10,000 won.
const ModelSchema = z
  .object({ HOUSE_TY: z.string().trim().min(1), LTTOT_TOP_AMOUNT: numberOrNull })
  .transform((row) => ({
    type: row.HOUSE_TY,
    amount:
      row.LTTOT_TOP_AMOUNT !== null &&
      Number.isSafeInteger(row.LTTOT_TOP_AMOUNT) &&
      row.LTTOT_TOP_AMOUNT > 0
        ? row.LTTOT_TOP_AMOUNT
        : null,
  }));
const CompetitionSchema = z
  .object({
    HOUSE_TY: z.string(),
    SUBSCRPT_RANK_CODE: numberOrNull,
    SUPLY_HSHLDCO: numberOrNull,
    REQ_CNT: numberOrNull,
  })
  .transform((row) => ({
    type: row.HOUSE_TY.trim(),
    rank: row.SUBSCRPT_RANK_CODE,
    supply: row.SUPLY_HSHLDCO,
    applications: row.REQ_CNT,
  }));
type CompetitionRow = z.output<typeof CompetitionSchema>;
const ScoreSchema = z
  .object({
    HOUSE_TY: z.string(),
    RESIDE_SENM: z.string().nullish(),
    LWET_SCORE: numberOrNull,
    TOP_SCORE: numberOrNull,
  })
  .transform((row) => ({
    type: row.HOUSE_TY.trim(),
    residence: row.RESIDE_SENM?.trim() ?? "",
    lowest: row.LWET_SCORE,
    highest: row.TOP_SCORE,
  }));
type ScoreRow = z.output<typeof ScoreSchema>;
const RegionalScoreSchema = z
  .object({
    STAT_DE: z.string().regex(/^\d{6}$/),
    SUBSCRPT_AREA_CODE_NM: z.string().trim().min(1),
    RESIDE_SECD_NM: z.string(),
    LWET_SCORE: z.number(),
    MED_SCORE: z.number(),
    AVRG_SCORE: z.number(),
    TOP_SCORE: z.number(),
  })
  .transform((row) => ({
    month: row.STAT_DE,
    area: row.SUBSCRPT_AREA_CODE_NM,
    residence: row.RESIDE_SECD_NM.trim(),
    lowest: row.LWET_SCORE,
    median: row.MED_SCORE,
    average: row.AVRG_SCORE,
    highest: row.TOP_SCORE,
  }));
type RegionalScore = z.output<typeof RegionalScoreSchema>;

const PageSchema = z.object({
  data: z.array(z.unknown()),
  matchCount: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  currentCount: z.number().int().nonnegative().optional(),
});
// apis.data.go.kr answers 200 with this document when it refuses a request (an unregistered key is
// reason 30, a provider outage 04).
const RefusalSchema = z.object({
  OpenAPI_ServiceResponse: z.object({
    cmmMsgHeader: z.object({ returnReasonCode: z.string().regex(/^\w+$/) }),
  }),
});
// The newest applied rates: interest_<years>y_<income> per term and yearly income ceiling.
const DidimdolSchema = z.object({
  response: z.object({
    body: z.object({ item: many(z.unknown()) }),
  }),
});
const LoanRateSchema = z.coerce.number().positive().max(30);
// interest4_1 is the applied rate of a bank's guaranteed jeonse loans over the week; 0 means the
// bank reported none.
const JeonseSchema = z.object({
  response: z.object({
    body: z.object({
      items: z.preprocess(
        (value) => (value === "" ? {} : value),
        z.object({
          item: many(z.unknown()),
        }),
      ),
    }),
  }),
});

const JeonseRowSchema = z
  .object({
    organId: z.string().trim().min(1),
    bssYmdStart: compactDay,
    bssYmdEnd: compactDay,
    interest4_1: numberOrNull,
  })
  .refine((row) => row.bssYmdStart <= row.bssYmdEnd);
const DidimdolRowSchema = z
  .object({ applyDy: compactDay })
  .catchall(z.string())
  .transform((row, ctx) => {
    const rates = [];
    for (const income of LOAN_INCOMES) {
      const tier = [];
      for (const years of LOAN_TERMS) {
        const rate = LoanRateSchema.safeParse(row[`interest_${years}y_${income}`]);
        if (!rate.success) {
          ctx.addIssue({ code: "custom", message: "invalid tariff" });
          return z.NEVER;
        }
        tier.push({ years, rate: rate.data });
      }
      rates.push({ income, tier });
    }
    return { applyDy: row.applyDy, rates };
  });

const html = Bun.escapeHTML;
const utc = (day: Day) => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: Day, days: number): Day =>
  new Date(utc(day) + days * DAY_MS).toISOString().slice(0, 10);
const count = (value: number) => value.toLocaleString("ko-KR");

/** The Monday-to-Sunday week holding a day, or the week `weeks` weeks after it. */
export function weekOf(day: Day, weeks = 0): Span {
  const from = addDays(day, 7 * weeks - ((new Date(utc(day)).getUTCDay() + 6) % 7));
  return { from, to: addDays(from, 6) };
}

/** "12월 7일(월)", with the year when it is not the year of `today`. */
function dayLabel(day: Day, today: Day, weekday = true): string {
  const year = day.slice(0, 4) === today.slice(0, 4) ? "" : `${day.slice(0, 4)}년 `;
  const label = `${year}${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일`;
  return weekday ? `${label}(${WEEKDAYS[new Date(utc(day)).getUTCDay()] ?? ""})` : label;
}

/** "12월 7일(월)~8일(화)": the month is said once when both days share it. */
function spanLabel({ from, to }: Span, today: Day, weekday = true): string {
  if (from === to) return dayLabel(from, today, weekday);
  const end = dayLabel(to, from, weekday);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  return `${dayLabel(from, today, weekday)}~${sameMonth ? end.slice(end.indexOf("월 ") + 2) : end}`;
}

/** An amount in units of 10,000 won as "5억 9,800만". */
function amountLabel(amount: number): string {
  const hundredMillions = Math.floor(amount / 10000);
  const rest = Math.round(amount % 10000);
  return [hundredMillions ? `${count(hundredMillions)}억` : "", rest ? `${count(rest)}만` : ""]
    .filter(Boolean)
    .join(" ");
}

function range(values: readonly number[], label: (value: number) => string): string {
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? label(low) : `${label(low)}~${label(high)}`;
}

/** "084.9409A" as "84㎡A". */
function planLabel(type: string): string {
  const match = /^0*(?<area>\d+)(?:\.\d+)?\s*(?<plan>[A-Za-z]*)$/.exec(type);
  return match?.groups ? `${match.groups["area"] ?? ""}㎡${match.groups["plan"] ?? ""}` : type;
}

function priceLabel(models: readonly z.output<typeof ModelSchema>[]): string | null {
  const amounts = models.flatMap((model) =>
    model.amount !== null && model.amount > 0 ? [model.amount] : [],
  );
  if (!amounts.length) return null;
  const areas = models
    .map((model) => Math.floor(Number.parseFloat(model.type)))
    .filter(Number.isFinite);
  return `${areas.length ? `${range(areas, String)}㎡, ` : ""}최고가 기준 ${range(amounts, amountLabel)} 원`;
}

/** What the schedule page lists for a day: receptions of its week and the next, results, closings. */
export function schedule(complexes: readonly Complex[], today: Day) {
  const thisWeek = weekOf(today);
  const nextWeek = weekOf(today, 1);
  const receiving = (week: Span) =>
    complexes
      .filter(({ reception, phases }) =>
        [reception, ...phases].some(({ from, to }) => from <= week.to && to >= week.from),
      )
      .toSorted(
        (a, b) =>
          Number(receptionStatus(b, today).state === "active") -
            Number(receptionStatus(a, today).state === "active") ||
          a.reception.from.localeCompare(b.reception.from) ||
          a.name.localeCompare(b.name),
      );
  return {
    thisWeek: { week: thisWeek, complexes: receiving(thisWeek) },
    nextWeek: { week: nextWeek, complexes: receiving(nextWeek) },
    winners: complexes
      .filter(
        ({ winners }) => winners !== null && winners >= thisWeek.from && winners <= thisWeek.to,
      )
      .toSorted(
        (a, b) => (a.winners ?? "").localeCompare(b.winners ?? "") || a.name.localeCompare(b.name),
      ),
    closed: complexes
      .filter(
        ({ reception }) =>
          reception.to < today && reception.to >= addDays(today, -CLOSED_WITHIN_DAYS),
      )
      .toSorted(
        (a, b) => b.reception.to.localeCompare(a.reception.to) || a.name.localeCompare(b.name),
      ),
  };
}
type Schedule = ReturnType<typeof schedule>;

type Competition = {
  readonly supply: number | null;
  readonly applications: number | null;
  readonly rate: number | null;
  readonly top: { readonly type: string; readonly rate: number } | null;
};

function completeSum(values: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) return null;
    sum += value;
  }
  return sum;
}

/** First-priority applications per home of the general supply, overall and for the busiest plan. */
export function competition(rows: readonly CompetitionRow[]): Competition | null {
  const eligible = rows.filter(({ rank, supply }) => rank === 1 && (supply === null || supply > 0));
  if (!eligible.length) return null;
  const supplies = [];
  let top: Competition["top"] = null;
  for (const [type, regional] of Map.groupBy(eligible, (row) => row.type)) {
    // Regions share the plan's quota but report separate application counts.
    const quotas = new Set(regional.map((row) => row.supply).filter((supply) => supply !== null));
    const supply = quotas.size === 1 ? (quotas.values().next().value ?? null) : null;
    supplies.push(supply);
    const applications = completeSum(regional.map((row) => row.applications));
    if (supply !== null && applications !== null) {
      const rate = applications / supply;
      if (top === null || rate > top.rate) top = { type, rate };
    }
  }
  const supply = completeSum(supplies);
  const applications = completeSum(eligible.map((row) => row.applications));
  const rate = supply !== null && applications !== null ? applications / supply : null;
  return { supply, applications, rate, top: rate === null ? null : top };
}

type Cutoffs = {
  readonly lowest: number;
  readonly highest: number | null;
  readonly plans: readonly { readonly plan: string; readonly lowest: number }[];
};

/** Winning scores for supply-area applicants, keeping distinct housing types separate. */
export function cutoffs(rows: readonly ScoreRow[]): Cutoffs | null {
  const plans = new Map<string, number>();
  let highest: number | null = 0;
  for (const row of rows) {
    if (row.residence !== "해당지역" || row.lowest === null || row.lowest <= 0) continue;
    plans.set(row.type, Math.min(plans.get(row.type) ?? row.lowest, row.lowest));
    highest =
      highest !== null && row.highest !== null && row.highest >= row.lowest
        ? Math.max(highest, row.highest)
        : null;
  }
  if (!plans.size) return null;
  const labels = [...plans.keys()].map(planLabel);
  return {
    lowest: Math.min(...plans.values()),
    highest,
    plans: [...plans].map(([type, lowest]) => {
      const label = planLabel(type);
      const plan =
        labels.filter((value) => value === label).length > 1 ? `${label} (${type})` : label;
      return { plan, lowest };
    }),
  };
}

function warnRejected(operation: string, received: number, used: number) {
  if (used < received) {
    record({
      status: "warning",
      code: "opendata-invalid-rows",
      operation: operation.split("/").at(-1),
      received,
      used,
      rejected: received - used,
    });
  }
}

function parsedRows<T extends z.ZodType>(
  input: readonly unknown[],
  schema: T,
): NonNullable<z.output<T>>[] {
  return input.flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success && parsed.data != null ? [parsed.data] : [];
  });
}

/** Every row of an odcloud operation that matches the conditions; a row that does not parse is skipped. */
async function fetchRows<T extends z.ZodType>(
  operation: string,
  conditions: Readonly<Record<string, string>>,
  schema: T,
  { env, signal, key }: Context,
): Promise<NonNullable<z.output<T>>[]> {
  const rows: NonNullable<z.output<T>>[] = [];
  let seen = 0;
  let expected: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = new URLSearchParams({
      page: String(page),
      perPage: String(PAGE_SIZE),
      ...conditions,
    });
    const body = await request(
      `${env.ODCLOUD_BASE_URL.replace(/\/$/, "")}${operation}?${query.toString()}`,
      { timeout: env.HTTP_TIMEOUT_MS, maxBytes: MAX_BYTES, signal },
      { headers: { Authorization: `Infuser ${key}` } },
    );
    const answer = PageSchema.parse(JSON.parse(body));
    expected ??= answer.matchCount;
    seen += answer.data.length;
    rows.push(...parsedRows(answer.data, schema));
    if (
      (answer.page !== undefined && answer.page !== page) ||
      (answer.currentCount !== undefined && answer.currentCount !== answer.data.length) ||
      expected !== answer.matchCount ||
      expected > PAGE_SIZE * MAX_PAGES ||
      answer.data.length > PAGE_SIZE ||
      seen > expected
    )
      break;
    if (seen === expected) {
      warnRejected(operation, seen, rows.length);
      // Housing counts and competition totals depend on every component.
      if (
        rows.length < seen &&
        (operation === APPLYHOME.announcements ||
          operation === APPLYHOME.competition ||
          !rows.length)
      ) {
        throw new WorkerError("opendata-invalid-rows", true);
      }
      return rows;
    }
    if (answer.data.length !== PAGE_SIZE) break;
  }
  warnRejected(operation, seen, rows.length);
  throw new WorkerError("opendata-incomplete", true);
}

/**
 * One apis.data.go.kr document. A refusal becomes its reason code; a provider outage is asked again
 * first, DOCUMENT_ATTEMPTS times in all.
 */
async function fetchDocument(path: string, { env, signal, key }: Context): Promise<unknown> {
  const url = new URL(`${env.DATA_GO_KR_BASE_URL.replace(/\/$/, "")}${path}`);
  url.searchParams.set("serviceKey", key);
  url.searchParams.set("pageNo", "1");
  url.searchParams.set("numOfRows", "100");
  // The jeonse service fails without an explicit format.
  url.searchParams.set("dataType", "XML");
  for (let attempt = 1; ; attempt++) {
    const body = await request(url.href, {
      timeout: env.HTTP_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      signal,
    });
    const document: unknown = Bun.XML.parse(body);
    const refusal = RefusalSchema.safeParse(document);
    if (!refusal.success) return document;
    const { returnReasonCode } = refusal.data.OpenAPI_ServiceResponse.cmmMsgHeader;
    const outage = returnReasonCode === PROVIDER_OUTAGE;
    if (!outage || attempt === DOCUMENT_ATTEMPTS) {
      throw new WorkerError(`data-go-kr-refused-${returnReasonCode}`, outage);
    }
  }
}

const byComplex = (complex: Complex) => ({ "cond[HOUSE_MANAGE_NO::EQ]": complex.id });

async function announcements(today: Day, context: Context): Promise<Complex[]> {
  const complexes = await fetchRows(
    APPLYHOME.announcements,
    { "cond[RCRIT_PBLANC_DE::GTE]": addDays(today, -ANNOUNCED_WITHIN_DAYS) },
    AnnouncementSchema,
    context,
  );
  // Two months never pass without one announcement: an empty answer is a fault, not news.
  if (!complexes.length) throw new WorkerError("opendata-empty");
  return complexes;
}

const complexLink = (complex: Complex) =>
  complex.url
    ? `<a href="${html(complex.url)}" rel="noopener">${html(complex.name)}</a>`
    : html(complex.name);
const complexAttributes = (complex: Complex, section: string) =>
  `id="housing-${section}-${complex.key}" data-complex-key="${complex.key}" data-complex-name="${html(complex.name)}"`;
const scheduleAttributes = (complex: Complex, section: string) =>
  `${complexAttributes(complex, section)} data-supply-region="${html(complex.supplyRegion)}"`;
/** A table's name cell: the complex and, in small print, where it is and the day that matters. */
const complexCell = (complex: Complex, note: string) =>
  `${complexLink(complex)}<small>${html(note)}</small>`;
const rateLabel = (rate: number) => `${rate.toFixed(rate < 10 ? 2 : 1)} 대 1`;
const source = (text: string, dataset: string) =>
  `<p class="bm-data__source">자료: <a href="https://www.data.go.kr/data/${dataset}/openapi.do">${html(text)}(공공데이터포털)</a></p>`;

const tableRow = (cells: readonly string[], attributes = "") =>
  `<tr${attributes ? ` ${attributes}` : ""}>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;

function renderTable(
  head: readonly string[],
  rows: readonly string[],
  options: { readonly className?: string } = {},
): string {
  return `<table${options.className ? ` class="${options.className}"` : ""}><thead><tr>${head
    .map((cell) => `<th scope="col">${cell}</th>`)
    .join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function receptionStatus({ reception, phases }: Complex, today: Day) {
  const active = phases.filter(({ from, to }) => from <= today && today <= to);
  if (active.length) {
    return { state: "active", label: `${active.map(({ label }) => label).join(" · ")} 접수일` };
  }
  const dates = [reception, ...phases];
  if (dates.every(({ from }) => today < from)) return { state: "upcoming", label: "접수 예정" };
  if (dates.every(({ to }) => today > to)) return { state: "ended", label: "접수 종료" };
  if (phases.some(({ to }) => to < today) && phases.some(({ from }) => from > today)) {
    return { state: "gap", label: "접수일 아님 · 다음 순위 일정 확인" };
  }
  return { state: "unknown", label: "세부 접수일 확인 필요" };
}

function resultEvents({ winners, contract }: Complex): readonly (ScheduleEvent | null)[] {
  return [
    winners ? { key: "winner", label: "당첨자 발표", from: winners, to: winners } : null,
    contract ? { key: "contract", label: "계약", ...contract } : null,
  ];
}

const eventAttributes = (event: ScheduleEvent) =>
  `data-event-key="${event.key}" data-start="${event.from}" data-end="${event.to}"`;

function complexCard(
  complex: Complex,
  models: readonly z.output<typeof ModelSchema>[],
  today: Day,
  weekStart: Day,
  firstCopy: boolean,
): string {
  const events: ScheduleEvent[] = complex.phases.length
    ? [...complex.phases]
    : [{ key: "reception", label: "접수", ...complex.reception }];
  events.push(...resultEvents(complex).filter((event) => event !== null));
  const facts = events.map(
    (event) =>
      `<div ${eventAttributes(event)}><dt>${event.label}</dt><dd>${spanLabel(event, today)}</dd></div>`,
  );
  const price = priceLabel(models);
  if (price) facts.push(`<div><dt>분양가</dt><dd>${html(price)}</dd></div>`);
  if (complex.moveIn && /^\d{6}$/.test(complex.moveIn)) {
    facts.push(
      `<div><dt>입주 예정</dt><dd>${complex.moveIn.slice(0, 4)}년 ${Number(complex.moveIn.slice(4))}월</dd></div>`,
    );
  }
  const typesByLabel = Map.groupBy(new Set(models.map(({ type }) => type)), planLabel);
  const priceTarget = firstCopy && price ? ` ${complexAttributes(complex, "price")}` : "";
  const details = models.length
    ? `<details${priceTarget}><summary>주택형별 최고 분양가</summary><ul>${models
        .map(({ type, amount }) => {
          const shortPlan = planLabel(type);
          const label = html(shortPlan);
          const raw = html(type);
          const plan = raw === label ? label : `${label} (${raw})`;
          if (amount === null) return `<li>${plan} · 미공개</li>`;
          const spokenPlan = (typesByLabel.get(shortPlan)?.length ?? 0) > 1 ? plan : label;
          const planPrice = `${amountLabel(amount)} 원`;
          const action = "이 분양가로 대출 계산";
          return `<li>${plan} · ${planPrice} <a href="/loan-calculator/#plan-price=${amount}" data-plan-price="${amount}" data-plan="${label}" aria-label="${action}, ${html(complex.name)} ${spokenPlan} ${planPrice}">${action}</a></li>`;
        })
        .join("")}</ul></details>`
    : "";
  const meta = [
    complex.region,
    complex.kind ? `${complex.kind}주택` : "",
    complex.households === null ? "" : `${count(complex.households)}세대`,
    complex.priceCap ? "분양가상한제" : "",
  ].filter(Boolean);
  const status = receptionStatus(complex, today);
  return `<article class="bm-apt" ${scheduleAttributes(complex, `week-${weekStart}`)} data-as-of="${today}"><h3>${complexLink(complex)}</h3><p class="bm-apt__meta">${html(
    meta.join(" · "),
  )}</p><p class="bm-apt__status bm-apt__status--${status.state}">${html(`${today} (KST) 기준 · ${status.label}`)}</p><dl>${facts.join("")}</dl>${details}</article>`;
}

function scheduleLead({ thisWeek, nextWeek }: Schedule, today: Day): string {
  const ahead = nextWeek.complexes.length
    ? ` 다음 주에는 ${count(nextWeek.complexes.length)}개 단지가 접수합니다.`
    : "";
  const week = spanLabel(thisWeek.week, today, false);
  if (!thisWeek.complexes.length) {
    return `이번 주(${week})에는 청약을 받는 아파트 분양 단지가 없습니다.${ahead}`;
  }
  const areas = new Map<string, number>();
  const households = completeSum(thisWeek.complexes.map((complex) => complex.households));
  for (const complex of thisWeek.complexes) {
    const area = complex.supplyRegion;
    areas.set(area, (areas.get(area) ?? 0) + 1);
  }
  const ranked = [...areas].toSorted(([, a], [, b]) => b - a);
  const named = ranked
    .slice(0, 3)
    .map(([area, complexes]) => `${area} ${count(complexes)}곳`)
    .join(", ");
  const supply =
    households === null
      ? "청약을 받습니다. 총 공급 세대수는 미집계입니다"
      : `${count(households)}세대의 청약을 받습니다`;
  return `이번 주(${week})에는 전국 ${count(thisWeek.complexes.length)}개 단지에서 ${supply}. 지역별로는 ${named}${ranked.length > 3 ? " 등" : ""}입니다.${ahead}`;
}

async function scheduleBlock(
  complexes: readonly Complex[],
  today: Day,
  context: Context,
): Promise<string> {
  const view = schedule(complexes, today);
  const prices = new Map<string, z.output<typeof ModelSchema>[]>();
  for (const complex of [...view.thisWeek.complexes, ...view.nextWeek.complexes]) {
    if (prices.has(complex.key)) continue;
    const models = await fetchRows(
      APPLYHOME.models,
      {
        ...byComplex(complex),
        ...(complex.notice ? { "cond[PBLANC_NO::EQ]": complex.notice } : {}),
      },
      ModelSchema,
      context,
    );
    prices.set(complex.key, models);
  }
  const rated: { complex: Complex; result: Competition | null }[] = [];
  for (const complex of view.closed) {
    const result = competition(
      await fetchRows(APPLYHOME.competition, byComplex(complex), CompetitionSchema, context),
    );
    rated.push({ complex, result });
  }
  const rendered = new Set<string>();
  const cards = (
    period: "this" | "next",
    { complexes: listed, week }: Schedule["thisWeek"],
    none: string,
  ) =>
    `<div class="bm-apt-list" data-schedule-week="${period}">${
      listed.length
        ? listed
            .map((complex) => {
              const firstCopy = !rendered.has(complex.key);
              rendered.add(complex.key);
              return complexCard(
                complex,
                prices.get(complex.key) ?? [],
                today,
                week.from,
                firstCopy,
              );
            })
            .join("")
        : `<p>${none}</p>`
    }</div>`;
  const links = [
    '<a href="#housing-this-week">이번 주 접수</a>',
    '<a href="#housing-next-week">다음 주 접수</a>',
    ...(view.winners.length ? ['<a href="#housing-winners">당첨자 발표</a>'] : []),
    ...(rated.length ? ['<a href="#housing-competition">마감 단지 경쟁률</a>'] : []),
  ];
  return [
    `<p data-week-start="${view.thisWeek.week.from}">${html(scheduleLead(view, today))}</p>`,
    `<nav class="bm-schedule-nav" aria-label="청약 일정 바로가기">${links.join(" ")}</nav>`,
    `<h2 id="housing-this-week">이번 주 청약 접수 (${spanLabel(view.thisWeek.week, today, false)})</h2>`,
    cards("this", view.thisWeek, "이번 주에 접수하는 단지가 없습니다."),
    `<h2 id="housing-next-week">다음 주 청약 접수 (${spanLabel(view.nextWeek.week, today, false)})</h2>`,
    cards("next", view.nextWeek, "다음 주에 접수하는 단지는 아직 공고되지 않았습니다."),
    ...(view.winners.length
      ? [
          '<h2 id="housing-winners">이번 주 당첨자 발표</h2>',
          '<div data-schedule-results="winners">',
          renderTable(
            ["단지", "발표", "계약"],
            view.winners.map((complex) =>
              tableRow(
                [
                  complexCell(complex, complex.region),
                  ...resultEvents(complex).map((event) =>
                    event
                      ? `<span ${eventAttributes(event)} data-event-label="${event.label}">${spanLabel(event, today)}</span>`
                      : "",
                  ),
                ],
                `${scheduleAttributes(complex, "winners")} data-as-of="${today}"`,
              ),
            ),
          ),
          "</div>",
        ]
      : []),
    source("한국부동산원 청약홈 아파트 분양 일정·주택형별 분양정보", "15098547"),
    ...(rated.length
      ? [
          '<h2 id="housing-competition">최근 마감한 단지의 1순위 경쟁률</h2>',
          '<div data-schedule-results="closed">',
          renderTable(
            ["단지", "일반공급", "1순위 접수", "평균 경쟁률", "최고 경쟁률"],
            rated.map(({ complex, result }) =>
              tableRow(
                [
                  complexCell(
                    complex,
                    `${complex.region} · ${dayLabel(complex.reception.to, today, false)} 마감`,
                  ),
                  result && result.supply !== null ? `${count(result.supply)}세대` : "미집계",
                  result && result.applications !== null
                    ? `${count(result.applications)}건`
                    : "미집계",
                  result && result.rate !== null ? rateLabel(result.rate) : "미집계",
                  result?.top
                    ? `${rateLabel(result.top.rate)}<small>${html(planLabel(result.top.type))}</small>`
                    : "미집계",
                ],
                scheduleAttributes(complex, "closed"),
              ),
            ),
          ),
          "</div>",
          source("한국부동산원 청약홈 아파트 청약 접수 경쟁률", "15098905"),
        ]
      : []),
  ].join("");
}

async function scoresBlock(
  complexes: readonly Complex[],
  today: Day,
  context: Context,
): Promise<string> {
  const announced = complexes
    .filter(
      ({ kind, winners }) =>
        kind === "민영" &&
        winners !== null &&
        winners <= today &&
        winners >= addDays(today, -SCORED_WITHIN_DAYS),
    )
    .toSorted((a, b) => (b.winners ?? "").localeCompare(a.winners ?? ""));
  const scored: { complex: Complex; result: Cutoffs }[] = [];
  for (const complex of announced) {
    if (scored.length === MAX_SCORED) break;
    const result = cutoffs(
      await fetchRows(APPLYHOME.scores, byComplex(complex), ScoreSchema, context),
    );
    if (result) scored.push({ complex, result });
  }
  const months = await fetchRows(
    APPLYHOME.regionalScores,
    {
      "cond[STAT_DE::GTE]": addDays(today, -REGIONAL_WITHIN_DAYS).slice(0, 7).replace("-", ""),
    },
    RegionalScoreSchema,
    context,
  );
  const newest = months.reduce((month, row) => (row.month > month ? row.month : month), "");
  const regional = months
    .filter((row) => row.month === newest && row.residence === "해당지역")
    .toSorted((a, b) => b.average - a.average);
  if (!scored.length && !regional.length) throw new WorkerError("opendata-empty");
  return [
    ...(scored.length
      ? [
          "<h2>최근 당첨 가점</h2>",
          "<p>최근 한 달 동안 당첨자를 발표한 민영주택의 가점제 당첨 가점입니다. 공급 지역에 사는 신청자(해당지역) 기준이며, 가점이 공개되지 않은 주택형과 단지는 빠져 있습니다.</p>",
          ...(scored.length === MAX_SCORED
            ? [`<p>가점이 공개된 단지 중 발표일 기준 최근 ${MAX_SCORED}개 단지를 표시합니다.</p>`]
            : []),
          renderTable(
            ["단지", "주택형별 최저 가점", "최고 가점"],
            scored.map(({ complex, result }) =>
              tableRow(
                [
                  complexCell(
                    complex,
                    `${complex.region}${complex.winners ? ` · ${dayLabel(complex.winners, today, false)} 발표` : ""}`,
                  ),
                  result.plans
                    .map(
                      ({ plan, lowest }) =>
                        `<span data-cutoff="${lowest}" data-plan="${html(plan)}">${html(plan)} ${lowest}점</span>`,
                    )
                    .join(", "),
                  result.highest !== null ? `${result.highest}점` : "미집계",
                ],
                complexAttributes(complex, "scores"),
              ),
            ),
            {
              className: "bm-cutoffs",
            },
          ),
          source("한국부동산원 청약홈 단지·주택형별 당첨 가점", "15098905"),
        ]
      : []),
    ...(regional.length
      ? [
          `<h2 id="housing-regional-scores"><a href="#housing-regional-scores">지역별 당첨 가점 (${newest.slice(0, 4)}년 ${Number(newest.slice(4))}월)</a></h2>`,
          `<p>해당 월의 청약홈 통계에서 해당지역 신청자의 가점제 당첨 점수가 공개된 ${new Set(regional.map((row) => row.area)).size}개 지역입니다. 표에 없는 지역은 공개 수치를 확인할 수 없습니다.</p>`,
          renderTable(
            ["지역", "최저", "중간값", "평균", "최고"],
            regional.map((row: RegionalScore) =>
              tableRow([
                html(row.area),
                `${row.lowest}점`,
                `${row.median}점`,
                `${row.average.toFixed(1)}점`,
                `${row.highest}점`,
              ]),
            ),
          ),
          source("한국부동산원 청약홈 지역별 가점제 당첨자 통계", "15110812"),
        ]
      : []),
  ].join("");
}

/** A rate the loan calculator on the page takes over when it is pressed. */
function rateButton(
  rate: number,
  years: number,
  selection: { readonly origin: string } & (
    | { readonly incomeBand: string }
    | { readonly method: "bullet" }
  ),
) {
  const visible = `${rate.toFixed(2)}%`;
  const rateSource =
    "incomeBand" in selection
      ? `${selection.origin} · 연 소득 ${selection.incomeBand}`
      : selection.origin;
  const attribute =
    "incomeBand" in selection
      ? `aria-label="${visible}, ${years}년, 연 소득 ${html(selection.incomeBand)}"`
      : `data-method="${selection.method}"`;
  return `<button type="button" data-rate="${rate}" data-years="${years}" ${attribute} data-rate-source="${html(rateSource)}">${visible}</button>`;
}

async function didimdolBlock(today: Day, context: Context): Promise<string> {
  const { item } = DidimdolSchema.parse(await fetchDocument(HOUSING_FINANCE.didimdol, context))
    .response.body;
  const valid = parsedRows(item, DidimdolRowSchema);
  warnRejected(HOUSING_FINANCE.didimdol, item.length, valid.length);
  const [newest] = valid
    .filter((row) => row.applyDy <= today)
    .toSorted((a, b) => b.applyDy.localeCompare(a.applyDy));
  if (!newest) throw new WorkerError("opendata-empty");
  const origin = `디딤돌 · 적용일 ${dayLabel(newest.applyDy, "", false)}`;
  const rows = newest.rates.map(({ income, tier }, index) => {
    const lower = LOAN_INCOMES[index - 1];
    const ceiling = `${count(income)}만 원 이하`;
    const bounds = lower === undefined ? [ceiling] : [`${count(lower)}만 원 초과`, ceiling];
    const selection = { origin, incomeBand: bounds.join(" ") };
    const cells = tier.map(({ rate, years }) => `<td>${rateButton(rate, years, selection)}</td>`);
    return `<tr><th scope="row">${bounds.join("<br> ")}</th>${cells.join("")}</tr>`;
  });
  return [
    "<h2>디딤돌대출 금리</h2>",
    `<p>금리 적용일 ${dayLabel(newest.applyDy, "", false)} 기준입니다. 금리를 누르면 위 계산기에 그 금리와 기간이 들어갑니다.</p>`,
    `<table class="bm-rates"><thead><tr><th scope="col">연 소득</th>${LOAN_TERMS.map(
      (years) => `<th scope="col">${years}년</th>`,
    ).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`,
    "<p>우대금리 같은 개인별 조건에 따라 실제 금리는 달라질 수 있습니다.</p>",
    source("한국주택금융공사 디딤돌대출 금리 정보", "15082028"),
  ].join("");
}

async function jeonseBlock(today: Day, context: Context): Promise<string> {
  const { item } = JeonseSchema.parse(await fetchDocument(HOUSING_FINANCE.jeonse, context)).response
    .body.items;
  const valid = parsedRows(item, JeonseRowSchema);
  warnRejected(HOUSING_FINANCE.jeonse, item.length, valid.length);
  const eligible = valid.flatMap((row) => {
    const rate = row.interest4_1;
    return row.bssYmdEnd <= today && rate !== null && rate > 0 && rate <= 30
      ? [{ ...row, rate }]
      : [];
  });
  const [latest] = eligible.toSorted(
    (a, b) => b.bssYmdEnd.localeCompare(a.bssYmdEnd) || b.bssYmdStart.localeCompare(a.bssYmdStart),
  );
  if (!latest) throw new WorkerError("opendata-empty");
  const period = spanLabel({ from: latest.bssYmdStart, to: latest.bssYmdEnd }, "", false);
  const banks = eligible
    .filter((row) => row.bssYmdStart === latest.bssYmdStart && row.bssYmdEnd === latest.bssYmdEnd)
    .toSorted((a, b) => a.rate - b.rate || a.organId.localeCompare(b.organId));
  return [
    "<h2>은행별 전세자금대출 금리</h2>",
    `<p>${period} 기준, 한국주택금융공사가 보증하는 전세자금대출의 은행별 적용금리입니다. 금리를 누르면 2년 만기일시 조건으로 계산합니다.</p>`,
    renderTable(
      ["은행", "금리"],
      banks.map((row) =>
        tableRow([
          html(row.organId),
          rateButton(row.rate, 2, { origin: `${row.organId} · ${period}`, method: "bullet" }),
        ]),
      ),
      { className: "bm-rates" },
    ),
    "<p>금리 값이 없는 은행은 빠져 있습니다. 신용도와 우대 조건에 따라 실제 금리는 달라집니다.</p>",
    source("한국주택금융공사 전세자금대출 금리 정보", "15082033"),
  ].join("");
}

/**
 * Builds the public data blocks and stores each in WordPress (blog-opendata.php shows them where a
 * page asks). A block whose source fails keeps its last stored version; no block at all is retryable.
 */
export async function publishOpenData(env: Settings, signal: AbortSignal) {
  if (!env.DATA_GO_KR_SERVICE_KEY) throw new WorkerError("opendata-not-configured");
  const context = { env, signal, key: env.DATA_GO_KR_SERVICE_KEY };
  const call = connect(env, signal, "blog/v1");
  const today = kstDay(new Date());
  let announced: Promise<Complex[]> | undefined;
  const complexes = () => (announced ??= announcements(today, context));
  const blocks: Readonly<Record<string, () => Promise<string>>> = {
    "housing-schedule": async () => scheduleBlock(await complexes(), today, context),
    "housing-scores": async () => scoresBlock(await complexes(), today, context),
    "loan-didimdol": () => didimdolBlock(today, context),
    "loan-jeonse": () => jeonseBlock(today, context),
  };
  const published: string[] = [];
  const failed: { block: string; code: string }[] = [];
  const observedAt = new Map<string, number>();
  try {
    for (const [block, build] of Object.entries(blocks)) {
      try {
        await call(`/data/${block}`, { html: await build() });
        published.push(block);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof WorkerError) failed.push({ block, code: error.code });
        else if (error instanceof z.ZodError || error instanceof SyntaxError)
          failed.push({ block, code: "invalid-external-data" });
        else throw error;
      }
      observedAt.set(block, Date.now());
    }
  } finally {
    // Keep completed publications visible even if a later block is interrupted.
    try {
      await reportOpenDataOutcomes({ published, failed }, env, observedAt);
    } catch (error) {
      console.error(
        "Public data alert failed:",
        error instanceof WorkerError ? error.code : "alert-state-error",
      );
    }
  }
  if (!published.length) throw new WorkerError("opendata-unavailable", true);
  return { published, failed };
}
