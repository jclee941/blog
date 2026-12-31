import { z } from "zod";
import type { ComplexIndexEntry, Env, OpenDataBlockName } from "../types";
import {
  COMPLEX_CATALOG_KEY,
  COMPLEX_CATALOG_LIMIT,
  mergeComplexSnapshots,
  parseComplexCatalog,
  type ComplexSnapshot,
} from "../web/complex-page";
import { koreanTime, kstDay, sendSlack, slackChannel } from "./alerts";
import { pingIndexNow, purgeEdgeCache, submitGscSitemap } from "./discovery";
import { parseSettings } from "./env";
import type { WorkerSettings } from "./env";
import { localFailure, request, WorkerError } from "./http";
import { record } from "./runlog";
import { escapeHtml, HttpUrlSchema } from "./schema";
import { clearDefectCooldown, emitDefectWebhook } from "./t3-defect-webhook";
import type { T3DefectFinding } from "./t3-defect-webhook";
import { many, parseXml } from "./xml";

const DAY_MS = 86_400_000;
const ANNOUNCED_WITHIN_DAYS = 60;
const CLOSED_WITHIN_DAYS = 14;
const SCORED_WITHIN_DAYS = 30;
const MAX_SCORED = 15;
const REGIONAL_WITHIN_DAYS = 120;
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const PROVIDER_OUTAGE = "04";
const DOCUMENT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;
const MAX_BYTES = 3_000_000;
const BLOCK_ORDER: readonly OpenDataBlockName[] = [
  "housing-schedule",
  "housing-scores",
  "loan-didimdol",
  "loan-jeonse",
];
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;
const LOAN_TERMS = [10, 15, 20, 30] as const;
const LOAN_INCOMES = [2000, 4000, 6000] as const;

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

const BLOCK_LABELS: Readonly<Record<string, string>> = {
  "housing-schedule": "청약 일정",
  "housing-scores": "당첨 가점",
  "loan-didimdol": "디딤돌대출 금리",
  "loan-jeonse": "전세자금대출 금리",
};

type Day = string;
type Span = { readonly from: Day; readonly to: Day };
export type OpenDataContext = {
  readonly settings: WorkerSettings;
  readonly signal: AbortSignal;
  readonly key: string;
};

const calendarDay = z.iso.date();
const dayOrNull = z
  .string()
  .nullish()
  .transform((value) => (value && calendarDay.safeParse(value).success ? value : null));
const compactDay = z
  .string()
  .regex(/^\d{8}$/)
  .transform((value) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`)
  .pipe(calendarDay);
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
const phaseSpan = (from: Day | null, to: Day | null): Span | null =>
  from ? (span(from, to) ?? { from, to: from }) : null;

function toHexUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

const fragmentPart = (id: string) => (/^\d+$/.test(id) ? id : `x${toHexUtf8(id)}`);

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
      moveIn: row.MVN_PREARNGE_YM ?? null,
      priceCap: row.PARCPRC_ULS_AT === "Y",
      url: url.success ? url.data : null,
    };
  });
export type Complex = NonNullable<z.output<typeof AnnouncementSchema>>;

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

const RefusalSchema = z.object({
  OpenAPI_ServiceResponse: z.object({
    cmmMsgHeader: z.object({ returnReasonCode: z.string().regex(/^\w+$/) }),
  }),
});

const DidimdolSchema = z.object({
  response: z.object({
    body: z.object({ item: many(z.unknown()) }),
  }),
});
const LoanRateSchema = z.coerce.number().positive().max(30);

const JeonseSchema = z.object({
  response: z.object({
    body: z.object({
      items: z.preprocess(
        (value) => (value === "" ? {} : value),
        z.object({ item: many(z.unknown()) }),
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

const html = escapeHtml;
const utc = (day: Day) => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: Day, days: number): Day =>
  new Date(utc(day) + days * DAY_MS).toISOString().slice(0, 10);
const count = (value: number) => value.toLocaleString("ko-KR");

export function weekOf(day: Day, weeks = 0): Span {
  const from = addDays(day, 7 * weeks - ((new Date(utc(day)).getUTCDay() + 6) % 7));
  return { from, to: addDays(from, 6) };
}

function dayLabel(day: Day, today: Day, weekday = true): string {
  const year = day.slice(0, 4) === today.slice(0, 4) ? "" : `${day.slice(0, 4)}년 `;
  const label = `${year}${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일`;
  return weekday ? `${label}(${WEEKDAYS[new Date(utc(day)).getUTCDay()] ?? ""})` : label;
}

function spanLabel({ from, to }: Span, today: Day, weekday = true): string {
  if (from === to) return dayLabel(from, today, weekday);
  const end = dayLabel(to, from, weekday);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  return `${dayLabel(from, today, weekday)}~${sameMonth ? end.slice(end.indexOf("월 ") + 2) : end}`;
}

function amountLabel(amount: number): string {
  const hundredMillions = Math.floor(amount / 10_000);
  const rest = Math.round(amount % 10_000);
  return [hundredMillions ? `${count(hundredMillions)}억` : "", rest ? `${count(rest)}만` : ""]
    .filter(Boolean)
    .join(" ");
}

function range(values: readonly number[], label: (value: number) => string): string {
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? label(low) : `${label(low)}~${label(high)}`;
}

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

export function schedule(complexes: readonly Complex[], today: Day) {
  const thisWeek = weekOf(today);
  const nextWeek = weekOf(today, 1);
  const receiving = (week: Span) =>
    complexes
      .filter(({ reception, phases }) =>
        [reception, ...phases].some(({ from, to }) => from <= week.to && to >= week.from),
      )
      .sort(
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
      .sort(
        (a, b) => (a.winners ?? "").localeCompare(b.winners ?? "") || a.name.localeCompare(b.name),
      ),
    closed: complexes
      .filter(
        ({ reception }) =>
          reception.to < today && reception.to >= addDays(today, -CLOSED_WITHIN_DAYS),
      )
      .sort((a, b) => b.reception.to.localeCompare(a.reception.to) || a.name.localeCompare(b.name)),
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

export function competition(rows: readonly CompetitionRow[]): Competition | null {
  const eligible = rows.filter(({ rank, supply }) => rank === 1 && (supply === null || supply > 0));
  if (!eligible.length) return null;
  const byType = new Map<string, CompetitionRow[]>();
  for (const row of eligible) {
    const list = byType.get(row.type);
    if (list) list.push(row);
    else byType.set(row.type, [row]);
  }
  const supplies: (number | null)[] = [];
  let top: Competition["top"] = null;
  for (const [type, regional] of byType) {
    const quotas = new Set(regional.map((row) => row.supply).filter((s) => s !== null));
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

function warnRejected(
  operation: string,
  received: number,
  used: number,
  signal?: AbortSignal,
): void {
  if (used < received) {
    record(
      {
        status: "warning",
        code: "opendata-invalid-rows",
        operation: operation.split("/").at(-1),
        received,
        used,
        rejected: received - used,
      },
      signal,
    );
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

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withOpenDataRetry<T>(
  operation: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    try {
      return await work();
    } catch (error) {
      if (
        signal.aborted ||
        !(error instanceof WorkerError) ||
        !error.transient ||
        attempt === DOCUMENT_ATTEMPTS
      ) {
        throw error;
      }
      record(
        {
          status: "warning",
          code: "opendata-retry",
          operation,
          attempt,
          cause: error.code,
          ms: Math.round(performance.now() - started),
        },
        signal,
      );
      if (!(await pause(RETRY_DELAY_MS * attempt, signal))) {
        throw error;
      }
    }
  }
}

async function fetchRows<T extends z.ZodType>(
  operation: string,
  conditions: Readonly<Record<string, string>>,
  schema: T,
  { settings, signal, key }: OpenDataContext,
): Promise<NonNullable<z.output<T>>[]> {
  const rows: NonNullable<z.output<T>>[] = [];
  let seen = 0;
  let expected: number | undefined;
  const opName = operation.split("/").at(-1) ?? operation;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = new URLSearchParams({
      page: String(page),
      perPage: String(PAGE_SIZE),
      ...conditions,
    });
    const body = await withOpenDataRetry(opName, signal, () =>
      request(
        `${settings.ODCLOUD_BASE_URL.replace(/\/$/, "")}${operation}?${query.toString()}`,
        { timeout: settings.HTTP_TIMEOUT_MS, maxBytes: MAX_BYTES, signal },
        { headers: { Authorization: `Infuser ${key}` } },
      ),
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
    ) {
      break;
    }
    if (seen === expected) {
      warnRejected(operation, seen, rows.length, signal);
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
  warnRejected(operation, seen, rows.length, signal);
  throw new WorkerError("opendata-incomplete", true);
}

/**
 * Fetch one apis.data.go.kr XML document. Retries up to 3 attempts on transient HTTP/network/timeout
 * failures and gateway `returnReasonCode === "04"` provider outages.
 */
export async function fetchOpenDataDocument(
  path: string,
  { settings, signal, key }: OpenDataContext,
): Promise<unknown> {
  const url = new URL(`${settings.DATA_GO_KR_BASE_URL.replace(/\/$/, "")}${path}`);
  url.searchParams.set("serviceKey", key);
  url.searchParams.set("pageNo", "1");
  url.searchParams.set("numOfRows", "100");
  url.searchParams.set("dataType", "XML");
  const operation = path.split("/").at(-1) ?? path;
  return withOpenDataRetry(operation, signal, async () => {
    const body = await request(url.href, {
      timeout: settings.HTTP_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      signal,
    });
    const document = parseXml(body);
    const refusal = RefusalSchema.safeParse(document);
    if (!refusal.success) return document;
    const { returnReasonCode } = refusal.data.OpenAPI_ServiceResponse.cmmMsgHeader;
    throw new WorkerError(
      `data-go-kr-refused-${returnReasonCode}`,
      returnReasonCode === PROVIDER_OUTAGE,
    );
  });
}

const byNotice = (complex: Complex) => ({
  "cond[HOUSE_MANAGE_NO::EQ]": complex.id,
  ...(complex.notice ? { "cond[PBLANC_NO::EQ]": complex.notice } : {}),
});

async function announcements(today: Day, context: OpenDataContext): Promise<Complex[]> {
  const complexes = await fetchRows(
    APPLYHOME.announcements,
    { "cond[RCRIT_PBLANC_DE::GTE]": addDays(today, -ANNOUNCED_WITHIN_DAYS) },
    AnnouncementSchema,
    context,
  );
  if (!complexes.length) throw new WorkerError("opendata-empty");
  return complexes;
}

const complexLink = (complex: Complex) =>
  complex.url
    ? `<a href="${html(complex.url)}" rel="noopener">${html(complex.name)}</a>`
    : html(complex.name);
const complexDetailLink = (complex: Complex) =>
  `<a href="/housing/${complex.key}/" aria-label="${html(complex.name)} 분양가·청약 일정·경쟁률 상세">상세 보기</a>`;
const complexAttributes = (complex: Complex, section: string) =>
  `id="housing-${section}-${complex.key}" data-complex-key="${complex.key}" data-complex-name="${html(complex.name)}"`;
const scheduleAttributes = (complex: Complex, section: string) =>
  `${complexAttributes(complex, section)} data-supply-region="${html(complex.supplyRegion)}"`;
const complexCell = (complex: Complex, note: string) =>
  `${complexLink(complex)}<small>${html(note)} · ${complexDetailLink(complex)}</small>`;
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
  const typesByLabel = new Map<string, string[]>();
  for (const type of new Set(models.map((m) => m.type))) {
    const lbl = planLabel(type);
    const list = typesByLabel.get(lbl);
    if (list) list.push(type);
    else typesByLabel.set(lbl, [type]);
  }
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
  )}</p><p class="bm-apt__status bm-apt__status--${status.state}">${html(`${today} (KST) 기준 · ${status.label}`)}</p><dl>${facts.join("")}</dl>${details}<p><a href="/housing/${complex.key}/" aria-label="${html(complex.name)} 분양가·청약 일정·경쟁률 상세">${html(complex.name)} 상세 보기 &rarr;</a></p></article>`;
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
  const ranked = [...areas].sort(([, a], [, b]) => b - a);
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

interface BlockBuildResult {
  readonly html: string;
  readonly snapshots: readonly ComplexSnapshot[];
}

function toComplexSnapshot(
  complex: Complex,
  extras: {
    readonly models?: readonly z.output<typeof ModelSchema>[];
    readonly competition?: Competition | null;
    readonly scoreCutoffs?: Cutoffs | null;
  },
  updatedAt: string,
): ComplexSnapshot {
  return {
    key: complex.key,
    name: complex.name,
    region: complex.region,
    supplyRegion: complex.supplyRegion,
    kind: complex.kind,
    households: complex.households,
    reception: complex.reception,
    phases: complex.phases,
    winners: complex.winners,
    contract: complex.contract,
    moveIn: complex.moveIn,
    priceCap: complex.priceCap,
    url: complex.url,
    models: extras.models ?? [],
    competition: extras.competition ?? null,
    scoreCutoffs: extras.scoreCutoffs ?? null,
    updatedAt,
  };
}

async function upsertComplexCatalog(
  db: D1Database,
  incoming: readonly ComplexSnapshot[],
): Promise<readonly string[]> {
  if (incoming.length === 0) return [];
  const existingRow = await db
    .prepare("SELECT value_json FROM kv_options WHERE key = ?1 LIMIT 1")
    .bind(COMPLEX_CATALOG_KEY)
    .first<{ value_json: string }>();
  const existing = parseComplexCatalog(existingRow?.value_json);
  const nowIso = new Date().toISOString();
  const { catalog, changedKeys, didChange } = mergeComplexSnapshots(
    existing,
    incoming,
    nowIso,
    COMPLEX_CATALOG_LIMIT,
  );
  if (!didChange) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO kv_options (key, value_json, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    )
    .bind(COMPLEX_CATALOG_KEY, JSON.stringify(catalog), nowSec)
    .run();
  return changedKeys;
}

async function scheduleBlock(
  complexes: readonly Complex[],
  today: Day,
  context: OpenDataContext,
): Promise<BlockBuildResult> {
  const view = schedule(complexes, today);
  const prices = new Map<string, z.output<typeof ModelSchema>[]>();
  for (const complex of [...view.thisWeek.complexes, ...view.nextWeek.complexes]) {
    if (prices.has(complex.key)) continue;
    const models = await fetchRows(APPLYHOME.models, byNotice(complex), ModelSchema, context);
    prices.set(complex.key, models);
  }
  const rated: { complex: Complex; result: Competition | null }[] = [];
  const competitionByKey = new Map<string, Competition | null>();
  for (const complex of view.closed) {
    const result = competition(
      await fetchRows(APPLYHOME.competition, byNotice(complex), CompetitionSchema, context),
    );
    rated.push({ complex, result });
    competitionByKey.set(complex.key, result);
  }
  const nowIso = new Date().toISOString();
  const snapshotByKey = new Map<string, ComplexSnapshot>();
  for (const complex of [
    ...view.thisWeek.complexes,
    ...view.nextWeek.complexes,
    ...view.winners,
    ...view.closed,
  ]) {
    if (snapshotByKey.has(complex.key)) continue;
    snapshotByKey.set(
      complex.key,
      toComplexSnapshot(
        complex,
        {
          models: prices.get(complex.key) ?? [],
          competition: competitionByKey.get(complex.key) ?? null,
        },
        nowIso,
      ),
    );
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
  const blockHtml = [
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
  return { html: blockHtml, snapshots: [...snapshotByKey.values()] };
}

async function scoresBlock(
  complexes: readonly Complex[],
  today: Day,
  context: OpenDataContext,
): Promise<BlockBuildResult> {
  const announced = complexes
    .filter(
      ({ kind, winners }) =>
        kind === "민영" &&
        winners !== null &&
        winners <= today &&
        winners >= addDays(today, -SCORED_WITHIN_DAYS),
    )
    .sort((a, b) => (b.winners ?? "").localeCompare(a.winners ?? ""));
  const scored: { complex: Complex; result: Cutoffs }[] = [];
  for (const complex of announced) {
    if (scored.length === MAX_SCORED) break;
    const result = cutoffs(
      await fetchRows(APPLYHOME.scores, byNotice(complex), ScoreSchema, context),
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
    .sort((a, b) => b.average - a.average);
  if (!scored.length && !regional.length) throw new WorkerError("opendata-empty");
  const nowIso = new Date().toISOString();
  const snapshots = scored.map(({ complex, result }) =>
    toComplexSnapshot(complex, { scoreCutoffs: result }, nowIso),
  );
  const blockHtml = [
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
            { className: "bm-cutoffs" },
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
  return { html: blockHtml, snapshots };
}

function rateButton(
  rate: number,
  years: number,
  selection: { readonly origin: string } & (
    | { readonly incomeBand: string }
    | { readonly method: "bullet" }
  ),
): string {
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

async function didimdolBlock(today: Day, context: OpenDataContext): Promise<string> {
  const { item } = DidimdolSchema.parse(
    await fetchOpenDataDocument(HOUSING_FINANCE.didimdol, context),
  ).response.body;
  const valid = parsedRows(item, DidimdolRowSchema);
  warnRejected(HOUSING_FINANCE.didimdol, item.length, valid.length, context.signal);
  const [newest] = valid
    .filter((row) => row.applyDy <= today)
    .sort((a, b) => b.applyDy.localeCompare(a.applyDy));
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

async function jeonseBlock(today: Day, context: OpenDataContext): Promise<string> {
  const { item } = JeonseSchema.parse(await fetchOpenDataDocument(HOUSING_FINANCE.jeonse, context))
    .response.body.items;
  const valid = parsedRows(item, JeonseRowSchema);
  warnRejected(HOUSING_FINANCE.jeonse, item.length, valid.length, context.signal);
  const eligible = valid.flatMap((row) => {
    const rate = row.interest4_1;
    return row.bssYmdEnd <= today && rate !== null && rate > 0 && rate <= 30
      ? [{ ...row, rate }]
      : [];
  });
  const [latest] = eligible.sort(
    (a, b) => b.bssYmdEnd.localeCompare(a.bssYmdEnd) || b.bssYmdStart.localeCompare(a.bssYmdStart),
  );
  if (!latest) throw new WorkerError("opendata-empty");
  const period = spanLabel({ from: latest.bssYmdStart, to: latest.bssYmdEnd }, "", false);
  const banks = eligible
    .filter((row) => row.bssYmdStart === latest.bssYmdStart && row.bssYmdEnd === latest.bssYmdEnd)
    .sort((a, b) => a.rate - b.rate || a.organId.localeCompare(b.organId));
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

/** Extract complex index entries (`complexes_json`) matching blog-opendata.php `blog_data_complex_index`. */
export async function extractComplexIndex(
  blockHtml: string,
  prefix = "housing-",
): Promise<readonly ComplexIndexEntry[]> {
  const seen = new Map<string, ComplexIndexEntry>();
  await new HTMLRewriter()
    .on("[data-complex-name][data-complex-key][id]", {
      element(el) {
        const name = el.getAttribute("data-complex-name")?.trim() ?? "";
        const key = el.getAttribute("data-complex-key")?.trim() ?? "";
        const id = el.getAttribute("id")?.trim() ?? "";
        if (!name || !key || !id.startsWith(prefix) || !/^housing-[a-z0-9-]+$/.test(id)) return;
        const searchKey = `${key}:${name.replace(/\s+/gu, "").toLowerCase()}`;
        if (!seen.has(searchKey)) {
          seen.set(searchKey, { name, key, id });
        }
      },
    })
    .transform(new Response(blockHtml))
    .text();
  return [...seen.values()];
}

const BLOCK_TO_SLUG: Readonly<Record<OpenDataBlockName, string>> = {
  "housing-schedule": "housing-subscription-schedule",
  "housing-scores": "housing-subscription-score",
  "loan-didimdol": "loan-calculator",
  "loan-jeonse": "loan-calculator",
};

/** Strip daily clock-tick date markers so pure midnight rollover does not bump lastmod/changed_at. */
export function normalizeOpenDataHtmlForDiff(blockHtml: string): string {
  return blockHtml
    .replaceAll(/data-as-of="\d{4}-\d{2}-\d{2}"/g, 'data-as-of=""')
    .replaceAll(/\d{4}-\d{2}-\d{2} \(KST\) 기준/g, "(KST) 기준");
}

async function upsertOpenDataBlock(
  db: D1Database,
  name: OpenDataBlockName,
  blockHtml: string,
): Promise<{ readonly changed: boolean; readonly changedAt: number }> {
  const existing = await db
    .prepare("SELECT html, changed_at FROM opendata_blocks WHERE name = ?")
    .bind(name)
    .first<{ html: string; changed_at: number }>();
  const nowSec = Math.floor(Date.now() / 1000);
  const changed =
    !existing ||
    normalizeOpenDataHtmlForDiff(existing.html) !== normalizeOpenDataHtmlForDiff(blockHtml);
  const changedAt = changed ? nowSec : existing.changed_at;
  const complexesJson =
    name === "housing-schedule" || name === "housing-scores"
      ? JSON.stringify(await extractComplexIndex(blockHtml))
      : null;

  await db
    .prepare(
      `INSERT INTO opendata_blocks (name, html, complexes_json, checked_at, changed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         html = excluded.html,
         complexes_json = excluded.complexes_json,
         checked_at = excluded.checked_at,
         changed_at = excluded.changed_at`,
    )
    .bind(name, blockHtml, complexesJson, nowSec, changedAt)
    .run();

  return { changed, changedAt };
}

async function reportOpenDataOutcomesD1(
  db: D1Database,
  results: {
    readonly published: readonly string[];
    readonly failed: readonly { readonly block: string; readonly code: string }[];
  },
  settings: WorkerSettings,
  observedAt: ReadonlyMap<string, number>,
): Promise<void> {
  const now = Date.now();
  const newlyFailed: {
    readonly block: string;
    readonly label: string;
    readonly code: string;
    readonly last: number | null;
  }[] = [];
  const recoveredBlocks: string[] = [];

  const observe = async (block: string, code: string | null) => {
    const at = observedAt.get(block) ?? now;
    const old = await db
      .prepare(
        "SELECT observed_at, last_success, failure_code FROM opendata_block_state WHERE block = ?",
      )
      .bind(block)
      .first<{ observed_at: number; last_success: number | null; failure_code: string | null }>();
    if (old && old.observed_at > at) return;
    const last = old?.last_success ?? null;
    const open = old?.failure_code ?? null;
    const label = BLOCK_LABELS[block] ?? block;

    if (code !== null && open === null) {
      newlyFailed.push({ block, label, code, last });
      await db
        .prepare("INSERT INTO opendata_pending_alert (block, message) VALUES (?, ?)")
        .bind(
          block,
          [
            `오늘의 온도 · ${label} 갱신 실패`,
            `발생  ${koreanTime(at)}`,
            `마지막 성공  ${last === null ? "기록 없음" : koreanTime(last)}`,
            `원인  ${code}`,
            "",
            `확인  Cloudflare Worker(blog) opendata 로그 · ${block}`,
          ].join("\n"),
        )
        .run();
    } else if (code === null && open !== null) {
      recoveredBlocks.push(block);
      await db
        .prepare("INSERT INTO opendata_pending_alert (block, message) VALUES (?, ?)")
        .bind(
          block,
          [
            `오늘의 온도 · ${label} 복구`,
            `갱신 성공  ${koreanTime(at)}`,
            `이전 오류  ${open}`,
            `데이터 블록  ${block}`,
          ].join("\n"),
        )
        .run();
    }
    await db
      .prepare(
        "INSERT OR REPLACE INTO opendata_block_state (block, observed_at, last_success, failure_code) VALUES (?, ?, ?, ?)",
      )
      .bind(block, at, code === null ? at : last, code === null ? null : (open ?? code))
      .run();
  };

  for (const block of results.published) await observe(block, null);
  for (const { block, code } of results.failed) await observe(block, code);

  for (const block of recoveredBlocks) {
    await clearDefectCooldown(db, `opendata:${block}:`).catch(() => undefined);
  }
  if (results.published.length > 0 && results.failed.length === 0) {
    await clearDefectCooldown(db, "opendata:all:").catch(() => undefined);
    await clearDefectCooldown(db, "opendata:multi:").catch(() => undefined);
  }
  if (newlyFailed.length > 0) {
    const allFailed = results.published.length === 0;
    const first = newlyFailed[0];
    if (first) {
      const defectKey = allFailed
        ? "opendata:all:unavailable"
        : newlyFailed.length === 1
          ? `opendata:${first.block}:${first.code}`
          : `opendata:multi:${first.code}`;
      const findings: T3DefectFinding[] = newlyFailed.map((item) => ({
        scope: "opendata",
        stage: item.block,
        code: item.code,
        detail: `${item.label} (${item.block}) 갱신 실패 · 마지막 성공 ${item.last === null ? "기록 없음" : koreanTime(item.last)}`,
      }));
      await emitDefectWebhook(db, settings, {
        source: "opendata",
        severity: allFailed ? "critical" : "warning",
        command: "opendata",
        code: allFailed ? "opendata-unavailable" : first.code,
        defectKey,
        summary: allFailed
          ? `공공데이터 전체 블록 갱신 실패 (${newlyFailed.length}건, 대표 원인: ${first.code})`
          : newlyFailed.length === 1
            ? `${first.label} 공공데이터 갱신 실패 (${first.code})`
            : `공공데이터 ${newlyFailed.length}개 블록 갱신 실패 (대표 원인: ${first.code})`,
        findings,
      }).catch(() => undefined);
    }
  }

  const target = slackChannel(settings);
  if (!target) return;

  const queued = await db
    .prepare("SELECT DISTINCT block FROM opendata_pending_alert ORDER BY block")
    .all<{ block: string }>();

  for (const { block } of queued.results) {
    for (let sent = 0; sent < 2; sent++) {
      const next = await db
        .prepare(
          "SELECT id, message FROM opendata_pending_alert WHERE block = ? ORDER BY id LIMIT 1",
        )
        .bind(block)
        .first<{ id: number; message: string }>();
      if (!next) break;
      const token = crypto.randomUUID();
      const start = Date.now();
      const claimRes = await db
        .prepare(
          "UPDATE opendata_pending_alert SET claim = ?, claimed_until = ? WHERE id = ? AND claimed_until <= ?",
        )
        .bind(token, start + 60_000, next.id, start)
        .run();
      if (!(claimRes.meta.changes ?? 0)) break;
      try {
        await sendSlack(target, next.message, settings);
      } catch (error) {
        await db
          .prepare(
            "UPDATE opendata_pending_alert SET claim = NULL, claimed_until = 0 WHERE id = ? AND claim = ?",
          )
          .bind(next.id, token)
          .run();
        console.error(
          `Public data alert not sent: ${block} ${error instanceof WorkerError ? error.code : "slack-error"}`,
        );
        break;
      }
      await db
        .prepare("DELETE FROM opendata_pending_alert WHERE id = ? AND claim = ?")
        .bind(next.id, token)
        .run();
    }
  }
}

export async function publishOpenData(
  env: Env,
  signal: AbortSignal,
): Promise<{
  readonly published: readonly string[];
  readonly changed: readonly string[];
  readonly failed: readonly { readonly block: string; readonly code: string }[];
}> {
  const settings = parseSettings(env);
  if (!settings.DATA_GO_KR_SERVICE_KEY) throw new WorkerError("opendata-not-configured");
  const context: OpenDataContext = { settings, signal, key: settings.DATA_GO_KR_SERVICE_KEY };
  const today = kstDay(new Date());
  let announced: Promise<Complex[]> | undefined;
  const complexes = () => (announced ??= announcements(today, context));
  const housingBlocks: readonly (readonly [OpenDataBlockName, () => Promise<BlockBuildResult>])[] =
    [
      ["housing-schedule", async () => scheduleBlock(await complexes(), today, context)],
      ["housing-scores", async () => scoresBlock(await complexes(), today, context)],
    ];
  const loanBlocks: readonly (readonly [OpenDataBlockName, () => Promise<BlockBuildResult>])[] = [
    ["loan-didimdol", async () => ({ html: await didimdolBlock(today, context), snapshots: [] })],
    ["loan-jeonse", async () => ({ html: await jeonseBlock(today, context), snapshots: [] })],
  ];

  type BlockOutcome =
    | { readonly ok: true; readonly changed: boolean; readonly at: number }
    | { readonly ok: false; readonly code: string; readonly at: number };
  const outcomes = new Map<OpenDataBlockName, BlockOutcome>();
  const changedComplexKeys = new Set<string>();

  const runLane = async (
    lane: readonly (readonly [OpenDataBlockName, () => Promise<BlockBuildResult>])[],
  ): Promise<void> => {
    for (const [block, build] of lane) {
      const started = performance.now();
      try {
        const built = await build();
        const { changed } = await upsertOpenDataBlock(env.DB, block, built.html);
        if (built.snapshots.length > 0) {
          for (const key of await upsertComplexCatalog(env.DB, built.snapshots)) {
            changedComplexKeys.add(key);
          }
        }
        outcomes.set(block, { ok: true, changed, at: Date.now() });
      } catch (error) {
        const failure = localFailure(error, signal);
        record(
          {
            status: "warning",
            code: "opendata-block-failed",
            block,
            cause: failure.code,
            ms: Math.round(performance.now() - started),
          },
          signal,
        );
        outcomes.set(block, { ok: false, code: failure.code, at: Date.now() });
      }
    }
  };

  const published: OpenDataBlockName[] = [];
  const changedBlocks: OpenDataBlockName[] = [];
  const failed: { block: string; code: string }[] = [];
  const observedAt = new Map<string, number>();

  try {
    const settled = await Promise.allSettled([runLane(housingBlocks), runLane(loanBlocks)]);
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  } finally {
    for (const block of BLOCK_ORDER) {
      const outcome = outcomes.get(block);
      if (!outcome) continue;
      observedAt.set(block, outcome.at);
      if (outcome.ok) {
        published.push(block);
        if (outcome.changed) changedBlocks.push(block);
      } else {
        failed.push({ block, code: outcome.code });
      }
    }
    try {
      await reportOpenDataOutcomesD1(env.DB, { published, failed }, settings, observedAt);
    } catch (error) {
      console.error(
        "Public data alert failed:",
        error instanceof WorkerError ? error.code : "alert-state-error",
      );
    }
  }

  if (!published.length) throw new WorkerError("opendata-unavailable", true);

  if ((changedBlocks.length > 0 || changedComplexKeys.size > 0) && env.STAGING_MODE !== "true") {
    const siteUrl = env.SITE_URL.replace(/\/$/, "");
    const changedPageUrls = [
      ...new Set(changedBlocks.map((name) => `${siteUrl}/${BLOCK_TO_SLUG[name]}/`)),
    ];
    const changedComplexUrls = [...changedComplexKeys].map((key) => `${siteUrl}/housing/${key}/`);
    const includeHome = changedBlocks.includes("housing-schedule");
    const cacheUrls = [
      ...changedPageUrls,
      ...changedComplexUrls,
      `${siteUrl}/wp-sitemap.xml`,
      `${siteUrl}/sitemap.xml`,
      ...(includeHome ? [`${siteUrl}/`] : []),
    ];
    await purgeEdgeCache(cacheUrls);
    await pingIndexNow(
      env,
      [...changedPageUrls, ...changedComplexUrls],
      includeHome,
      `opendata:${changedBlocks.join(",")}`,
      signal,
    );
    await submitGscSitemap(env, "/wp-sitemap.xml", signal);
  }

  return { published, changed: changedBlocks, failed };
}
