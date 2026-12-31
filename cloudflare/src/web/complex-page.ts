import { compactWhitespace, escapeHtml, safeHttpUrl } from "./escape";

export const COMPLEX_CATALOG_KEY = "opendata_complex_catalog_v1";
export const COMPLEX_CATALOG_LIMIT = 200;

const CALENDAR_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPLEX_KEY_RE = /^(?:[0-9]+|x(?:[0-9a-f]{2})+)(?:-(?:[0-9]+|x(?:[0-9a-f]{2})+))?$/;
const COMPLEX_KEY_MAX_LEN = 160;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;

export interface ComplexDateSpan {
  readonly from: string;
  readonly to: string;
}

export interface ComplexPhaseSnapshot extends ComplexDateSpan {
  readonly key: string;
  readonly label: string;
}

export interface ComplexModelPrice {
  readonly type: string;
  readonly amount: number | null;
}

export interface ComplexCompetitionSnapshot {
  readonly supply: number | null;
  readonly applications: number | null;
  readonly rate: number | null;
  readonly top: { readonly type: string; readonly rate: number } | null;
}

export interface ComplexScorePlanCutoff {
  readonly plan: string;
  readonly lowest: number;
}

export interface ComplexScoreCutoffsSnapshot {
  readonly lowest: number;
  readonly highest: number | null;
  readonly plans: readonly ComplexScorePlanCutoff[];
}

export interface ComplexSnapshot {
  readonly key: string;
  readonly name: string;
  readonly region: string;
  readonly supplyRegion: string;
  readonly kind: string;
  readonly households: number | null;
  readonly reception: ComplexDateSpan;
  readonly phases: readonly ComplexPhaseSnapshot[];
  readonly winners: string | null;
  readonly contract: ComplexDateSpan | null;
  readonly moveIn: string | null;
  readonly priceCap: boolean;
  readonly url: string | null;
  readonly models: readonly ComplexModelPrice[];
  readonly competition: ComplexCompetitionSnapshot | null;
  readonly scoreCutoffs: ComplexScoreCutoffsSnapshot | null;
  readonly updatedAt: string;
}

export type ComplexCatalogReadDb = Pick<D1Database, "prepare">;

export function isValidComplexKey(key: string): boolean {
  return key.length > 0 && key.length <= COMPLEX_KEY_MAX_LEN && COMPLEX_KEY_RE.test(key);
}

export function complexPagePath(key: string): string {
  return `/housing/${key}/`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !CALENDAR_DAY_RE.test(value)) {
    return false;
  }
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readNullablePositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function readSpan(value: unknown): ComplexDateSpan | null {
  if (!isRecord(value)) return null;
  const from = value["from"];
  const to = value["to"];
  if (!isCalendarDay(from) || !isCalendarDay(to) || from > to) {
    return null;
  }
  return { from, to };
}

function readPhases(value: unknown): ComplexPhaseSnapshot[] {
  if (!Array.isArray(value)) return [];
  const phases: ComplexPhaseSnapshot[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const key = readString(item["key"]);
    const label = readString(item["label"]);
    const span = readSpan(item);
    if (!key || !label || !span) continue;
    phases.push({ key, label, from: span.from, to: span.to });
  }
  return phases;
}

function readModels(value: unknown): ComplexModelPrice[] {
  if (!Array.isArray(value)) return [];
  const models: ComplexModelPrice[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const type = readString(item["type"]);
    if (!type) continue;
    const amount = readNullablePositiveInt(item["amount"]);
    models.push({ type, amount });
  }
  return models;
}

function readCompetition(value: unknown): ComplexCompetitionSnapshot | null {
  if (!isRecord(value)) return null;
  const supply = readNullableNumber(value["supply"]);
  const applications = readNullableNumber(value["applications"]);
  const rate = readNullableNumber(value["rate"]);
  let top: ComplexCompetitionSnapshot["top"] = null;
  const rawTop = value["top"];
  if (isRecord(rawTop)) {
    const type = readString(rawTop["type"]);
    const topRate = readNullableNumber(rawTop["rate"]);
    if (type && topRate !== null && topRate >= 0) {
      top = { type, rate: topRate };
    }
  }
  return {
    supply: supply !== null && supply >= 0 ? supply : null,
    applications: applications !== null && applications >= 0 ? applications : null,
    rate: rate !== null && rate >= 0 ? rate : null,
    top,
  };
}

function readScoreCutoffs(value: unknown): ComplexScoreCutoffsSnapshot | null {
  if (!isRecord(value)) return null;
  const lowest = readNullableNumber(value["lowest"]);
  const highest = readNullableNumber(value["highest"]);
  const rawPlans = value["plans"];
  if (lowest === null || lowest <= 0 || !Array.isArray(rawPlans)) {
    return null;
  }
  const plans: ComplexScorePlanCutoff[] = [];
  for (const item of rawPlans) {
    if (!isRecord(item)) continue;
    const plan = readString(item["plan"]);
    const planLowest = readNullableNumber(item["lowest"]);
    if (!plan || planLowest === null || planLowest <= 0) continue;
    plans.push({ plan, lowest: planLowest });
  }
  if (plans.length === 0) return null;
  return {
    lowest,
    highest: highest !== null && highest >= lowest ? highest : null,
    plans,
  };
}

function parseComplexSnapshot(value: unknown): ComplexSnapshot | null {
  if (!isRecord(value)) return null;
  const key = readString(value["key"]);
  const name = readString(value["name"]);
  const region = readString(value["region"]);
  const supplyRegion = readString(value["supplyRegion"]);
  const reception = readSpan(value["reception"]);
  const updatedAtRaw = readString(value["updatedAt"]);
  if (
    !key ||
    !isValidComplexKey(key) ||
    !name ||
    !region ||
    !supplyRegion ||
    !reception ||
    !updatedAtRaw ||
    !Number.isFinite(Date.parse(updatedAtRaw))
  ) {
    return null;
  }
  const rawUrl = readNullableString(value["url"]);
  const safeUrl = rawUrl ? safeHttpUrl(rawUrl) : "";
  const winnersRaw = value["winners"];
  const moveInRaw = readNullableString(value["moveIn"]);
  return {
    key,
    name,
    region,
    supplyRegion,
    kind: typeof value["kind"] === "string" ? value["kind"].trim() : "",
    households: readNullablePositiveInt(value["households"]),
    reception,
    phases: readPhases(value["phases"]),
    winners: isCalendarDay(winnersRaw) ? winnersRaw : null,
    contract: readSpan(value["contract"]),
    moveIn: moveInRaw && /^\d{6}$/.test(moveInRaw) ? moveInRaw : null,
    priceCap: value["priceCap"] === true,
    url: safeUrl || null,
    models: readModels(value["models"]),
    competition: readCompetition(value["competition"]),
    scoreCutoffs: readScoreCutoffs(value["scoreCutoffs"]),
    updatedAt: new Date(Date.parse(updatedAtRaw)).toISOString(),
  };
}

export function parseComplexCatalog(raw: string | null | undefined): ComplexSnapshot[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const byKey = new Map<string, ComplexSnapshot>();
  for (const item of parsed) {
    const entry = parseComplexSnapshot(item);
    if (entry && !byKey.has(entry.key)) {
      byKey.set(entry.key, entry);
    }
  }
  return Array.from(byKey.values());
}

function snapshotFingerprint(entry: ComplexSnapshot): string {
  return JSON.stringify({
    key: entry.key,
    name: entry.name,
    region: entry.region,
    supplyRegion: entry.supplyRegion,
    kind: entry.kind,
    households: entry.households,
    reception: { from: entry.reception.from, to: entry.reception.to },
    phases: entry.phases.map((p) => ({ key: p.key, label: p.label, from: p.from, to: p.to })),
    winners: entry.winners,
    contract: entry.contract ? { from: entry.contract.from, to: entry.contract.to } : null,
    moveIn: entry.moveIn,
    priceCap: entry.priceCap,
    url: entry.url,
    models: entry.models.map((m) => ({ type: m.type, amount: m.amount })),
    competition: entry.competition
      ? {
          supply: entry.competition.supply,
          applications: entry.competition.applications,
          rate: entry.competition.rate,
          top: entry.competition.top
            ? { type: entry.competition.top.type, rate: entry.competition.top.rate }
            : null,
        }
      : null,
    scoreCutoffs: entry.scoreCutoffs
      ? {
          lowest: entry.scoreCutoffs.lowest,
          highest: entry.scoreCutoffs.highest,
          plans: entry.scoreCutoffs.plans.map((p) => ({ plan: p.plan, lowest: p.lowest })),
        }
      : null,
  });
}

function mergeOneSnapshot(
  prev: ComplexSnapshot,
  inc: ComplexSnapshot,
  nowIso: string,
): { readonly merged: ComplexSnapshot; readonly changed: boolean } {
  const candidate: ComplexSnapshot = {
    key: inc.key,
    name: inc.name,
    region: inc.region,
    supplyRegion: inc.supplyRegion,
    kind: inc.kind || prev.kind,
    households: inc.households ?? prev.households,
    reception: inc.reception,
    phases: inc.phases.length > 0 ? inc.phases : prev.phases,
    winners: inc.winners ?? prev.winners,
    contract: inc.contract ?? prev.contract,
    moveIn: inc.moveIn ?? prev.moveIn,
    priceCap: inc.priceCap || prev.priceCap,
    url: inc.url ?? prev.url,
    models: inc.models.length > 0 ? inc.models : prev.models,
    competition: inc.competition ?? prev.competition,
    scoreCutoffs: inc.scoreCutoffs ?? prev.scoreCutoffs,
    updatedAt: prev.updatedAt,
  };
  if (snapshotFingerprint(prev) === snapshotFingerprint(candidate)) {
    return { merged: prev, changed: false };
  }
  return { merged: { ...candidate, updatedAt: nowIso }, changed: true };
}

export function mergeComplexSnapshots(
  existing: readonly ComplexSnapshot[],
  incoming: readonly ComplexSnapshot[],
  nowIso: string,
  limit = COMPLEX_CATALOG_LIMIT,
): {
  readonly catalog: readonly ComplexSnapshot[];
  readonly changedKeys: readonly string[];
  readonly didChange: boolean;
} {
  const byKey = new Map<string, ComplexSnapshot>();
  for (const item of existing) {
    byKey.set(item.key, item);
  }
  const mutatedKeys = new Set<string>();
  for (const inc of incoming) {
    if (!isValidComplexKey(inc.key)) continue;
    const prev = byKey.get(inc.key);
    if (!prev) {
      byKey.set(inc.key, { ...inc, updatedAt: nowIso });
      mutatedKeys.add(inc.key);
      continue;
    }
    const { merged, changed } = mergeOneSnapshot(prev, inc, nowIso);
    byKey.set(inc.key, merged);
    if (changed) {
      mutatedKeys.add(inc.key);
    }
  }

  const sorted = Array.from(byKey.values())
    .sort(
      (a, b) =>
        b.reception.to.localeCompare(a.reception.to) ||
        b.reception.from.localeCompare(a.reception.from) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.key.localeCompare(b.key),
    )
    .slice(0, Math.max(0, limit));

  const keptKeys = new Set(sorted.map((item) => item.key));
  const changedKeys = Array.from(mutatedKeys).filter((key) => keptKeys.has(key));
  const didChange =
    changedKeys.length > 0 ||
    sorted.length !== existing.length ||
    sorted.some((item, idx) => existing[idx]?.key !== item.key);

  return { catalog: sorted, changedKeys, didChange };
}

export async function loadComplexCatalog(db: ComplexCatalogReadDb): Promise<ComplexSnapshot[]> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM kv_options WHERE key = ?1 LIMIT 1")
      .bind(COMPLEX_CATALOG_KEY)
      .first<{ value_json: string }>();
    return parseComplexCatalog(row?.value_json);
  } catch {
    return [];
  }
}

export async function loadComplexByKey(
  db: ComplexCatalogReadDb,
  key: string,
): Promise<ComplexSnapshot | null> {
  if (!isValidComplexKey(key)) {
    return null;
  }
  const catalog = await loadComplexCatalog(db);
  return catalog.find((item) => item.key === key) ?? null;
}

// --- Rendering helpers ---------------------------------------------------------------------------

const count = (value: number): string => value.toLocaleString("ko-KR");
const utcMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);

function formatDay(day: string, weekday = true, showYear = true): string {
  const ms = utcMs(day);
  if (!Number.isFinite(ms)) return day;
  const year = showYear ? `${day.slice(0, 4)}년 ` : "";
  const label = `${year}${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일`;
  return weekday ? `${label}(${WEEKDAYS[new Date(ms).getUTCDay()] ?? ""})` : label;
}

function formatSpan(span: ComplexDateSpan, weekday = true, showYear = true): string {
  if (span.from === span.to) {
    return formatDay(span.from, weekday, showYear);
  }
  const sameYear = span.from.slice(0, 4) === span.to.slice(0, 4);
  const sameMonth = sameYear && span.from.slice(5, 7) === span.to.slice(5, 7);
  const start = formatDay(span.from, weekday, showYear);
  const endFull = formatDay(span.to, weekday, showYear && !sameYear);
  if (sameMonth) {
    const monthMarker = endFull.indexOf("월 ");
    return `${start}~${monthMarker >= 0 ? endFull.slice(monthMarker + 2) : endFull}`;
  }
  return `${start}~${endFull}`;
}

function formatAmount(amount: number): string {
  const hundredMillions = Math.floor(amount / 10_000);
  const rest = Math.round(amount % 10_000);
  return [hundredMillions ? `${count(hundredMillions)}억` : "", rest ? `${count(rest)}만` : ""]
    .filter(Boolean)
    .join(" ");
}

function formatRange(values: readonly number[], label: (value: number) => string): string {
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? label(low) : `${label(low)}~${label(high)}`;
}

function formatPlanLabel(type: string): string {
  const match = /^0*(?<area>\d+)(?:\.\d+)?\s*(?<plan>[A-Za-z]*)$/.exec(type);
  return match?.groups ? `${match.groups["area"] ?? ""}㎡${match.groups["plan"] ?? ""}` : type;
}

function formatRate(rate: number): string {
  return `${rate.toFixed(rate < 10 ? 2 : 1)} 대 1`;
}

function formatMoveIn(moveIn: string | null): string | null {
  if (!moveIn || !/^\d{6}$/.test(moveIn)) return null;
  return `${moveIn.slice(0, 4)}년 ${Number(moveIn.slice(4))}월 예정`;
}

function getReceptionStatus(
  complex: ComplexSnapshot,
  todayIso: string,
): { readonly state: string; readonly label: string } {
  const active = complex.phases.filter(({ from, to }) => from <= todayIso && todayIso <= to);
  if (active.length > 0) {
    return {
      state: "active",
      label: `${active.map(({ label }) => label).join(" · ")} 접수일`,
    };
  }
  const dates = [complex.reception, ...complex.phases];
  if (dates.every(({ from }) => todayIso < from)) {
    return { state: "upcoming", label: "접수 예정" };
  }
  if (dates.every(({ to }) => todayIso > to)) {
    return { state: "ended", label: "접수 종료" };
  }
  if (
    complex.phases.some(({ to }) => to < todayIso) &&
    complex.phases.some(({ from }) => from > todayIso)
  ) {
    return { state: "gap", label: "접수일 아님 · 다음 순위 일정 확인" };
  }
  return { state: "unknown", label: "세부 접수일 확인 필요" };
}

function summarizePriceRange(models: readonly ComplexModelPrice[]): string | null {
  const amounts = models.flatMap((m) => (m.amount !== null && m.amount > 0 ? [m.amount] : []));
  if (amounts.length === 0) return null;
  const areas = models
    .map((m) => Math.floor(Number.parseFloat(m.type)))
    .filter((n) => Number.isFinite(n));
  const areaText = areas.length > 0 ? `${formatRange(areas, String)}㎡, ` : "";
  return `${areaText}최고가 기준 ${formatRange(amounts, formatAmount)} 원`;
}

function buildUpdateDateLabel(updatedAt: string): string {
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return updatedAt;
  const kst = new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
  return kst;
}

export function buildComplexTitle(complex: ComplexSnapshot, siteName: string): string {
  return `${complex.name} 분양가·청약 일정·경쟁률 - ${siteName}`;
}

export function buildComplexDescription(complex: ComplexSnapshot): string {
  const parts: string[] = [];
  const headline = [
    complex.region,
    complex.households !== null ? `${count(complex.households)}세대` : "",
    complex.kind ? `${complex.kind}주택` : "",
  ]
    .filter(Boolean)
    .join(" ");
  parts.push(`${complex.name}(${headline}) 청약 접수 ${formatSpan(complex.reception, false)}.`);

  const amounts = complex.models.flatMap((m) =>
    m.amount !== null && m.amount > 0 ? [m.amount] : [],
  );
  if (amounts.length > 0) {
    parts.push(`최고 분양가 ${formatRange(amounts, formatAmount)} 원.`);
  }
  if (complex.competition && complex.competition.rate !== null) {
    parts.push(`1순위 평균 경쟁률 ${formatRate(complex.competition.rate)}.`);
  }
  if (complex.scoreCutoffs) {
    parts.push(`해당지역 최저 당첨 가점 ${complex.scoreCutoffs.lowest}점.`);
  }
  parts.push("분양가, 일정, 경쟁률과 공식 모집공고를 확인하세요.");
  return compactWhitespace(parts.join(" "));
}

function renderSummaryCard(complex: ComplexSnapshot, todayIso: string): string {
  const status = getReceptionStatus(complex, todayIso);
  const metaParts = [
    complex.region,
    complex.kind ? `${complex.kind}주택` : "",
    complex.households !== null ? `${count(complex.households)}세대` : "",
    complex.priceCap ? "분양가상한제" : "",
  ].filter(Boolean);

  const facts: string[] = [
    `<div><dt>접수 기간</dt><dd>${escapeHtml(formatSpan(complex.reception))}</dd></div>`,
  ];
  if (complex.winners) {
    facts.push(`<div><dt>당첨자 발표</dt><dd>${escapeHtml(formatDay(complex.winners))}</dd></div>`);
  }
  if (complex.contract) {
    facts.push(`<div><dt>계약 기간</dt><dd>${escapeHtml(formatSpan(complex.contract))}</dd></div>`);
  }
  const priceSummary = summarizePriceRange(complex.models);
  if (priceSummary) {
    facts.push(`<div><dt>분양가</dt><dd>${escapeHtml(priceSummary)}</dd></div>`);
  }
  if (complex.competition && complex.competition.rate !== null) {
    facts.push(
      `<div><dt>1순위 경쟁률</dt><dd>${escapeHtml(formatRate(complex.competition.rate))}</dd></div>`,
    );
  }
  if (complex.scoreCutoffs) {
    facts.push(
      `<div><dt>최저 가점</dt><dd>${escapeHtml(`${complex.scoreCutoffs.lowest}점`)}</dd></div>`,
    );
  }

  return `<section class="bm-apt" aria-labelledby="complex-summary-title">
<h2 id="complex-summary-title" class="screen-reader-text">청약 요약</h2>
<p class="bm-apt__meta">${escapeHtml(metaParts.join(" · "))}</p>
<p class="bm-apt__status bm-apt__status--${escapeHtml(status.state)}">${escapeHtml(`${todayIso} (KST) 기준 · ${status.label}`)}</p>
<dl>${facts.join("")}</dl>
</section>`;
}

function renderSpecsTable(complex: ComplexSnapshot): string {
  const safeNoticeUrl = complex.url ? safeHttpUrl(complex.url) : "";
  const moveInLabel = formatMoveIn(complex.moveIn);
  const rows: Array<readonly [string, string]> = [
    ["단지명", escapeHtml(complex.name)],
    ["공급 지역", escapeHtml(complex.supplyRegion)],
    ["위치", escapeHtml(complex.region)],
    ...(complex.kind ? [["주택 구분", escapeHtml(`${complex.kind}주택`)] as const] : []),
    ...(complex.households !== null
      ? [["총 공급 세대수", escapeHtml(`${count(complex.households)}세대`)] as const]
      : []),
    ["분양가상한제", complex.priceCap ? "적용" : "미적용"],
    ...(moveInLabel ? [["입주 예정", escapeHtml(moveInLabel)] as const] : []),
    ...(safeNoticeUrl
      ? [
          [
            "공식 모집공고",
            `<a href="${escapeHtml(safeNoticeUrl)}" rel="noopener">청약홈 모집공고 바로가기</a>`,
          ] as const,
        ]
      : []),
  ];
  const body = rows
    .map(([label, value]) => `<tr><th scope="row">${label}</th><td>${value}</td></tr>`)
    .join("");
  return `<h2 id="complex-specs">단지 핵심 정보</h2>
<table><tbody>${body}</tbody></table>`;
}

function renderScheduleTable(complex: ComplexSnapshot): string {
  const events: Array<readonly [string, string]> = [];
  if (complex.phases.length > 0) {
    for (const phase of complex.phases) {
      events.push([phase.label, formatSpan(phase)]);
    }
  } else {
    events.push(["청약 접수", formatSpan(complex.reception)]);
  }
  if (complex.winners) {
    events.push(["당첨자 발표", formatDay(complex.winners)]);
  }
  if (complex.contract) {
    events.push(["계약", formatSpan(complex.contract)]);
  }
  const rows = events
    .map(
      ([label, dateText]) =>
        `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(dateText)}</td></tr>`,
    )
    .join("");
  return `<h2 id="complex-schedule">청약 일정</h2>
<table><thead><tr><th scope="col">구분</th><th scope="col">일정</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderPricesSection(complex: ComplexSnapshot): string {
  if (complex.models.length === 0) {
    return `<h2 id="complex-prices">주택형별 최고 분양가</h2>
<p>현재 공개된 주택형별 분양가 정보가 없습니다. 정확한 공급금액은 공식 모집공고에서 확인하세요.</p>`;
  }

  const typesByLabel = new Map<string, string[]>();
  for (const type of new Set(complex.models.map((m) => m.type))) {
    const label = formatPlanLabel(type);
    const list = typesByLabel.get(label);
    if (list) list.push(type);
    else typesByLabel.set(label, [type]);
  }

  const rows = complex.models
    .map(({ type, amount }) => {
      const shortPlan = formatPlanLabel(type);
      const labelEsc = escapeHtml(shortPlan);
      const rawEsc = escapeHtml(type);
      const planText = rawEsc === labelEsc ? labelEsc : `${labelEsc} (${rawEsc})`;
      if (amount === null || amount <= 0) {
        return `<tr><td>${planText}</td><td>미공개</td><td>-</td></tr>`;
      }
      const spokenPlan = (typesByLabel.get(shortPlan)?.length ?? 0) > 1 ? planText : labelEsc;
      const planPrice = `${formatAmount(amount)} 원`;
      const actionLabel = "이 분양가로 대출 계산";
      return `<tr><td>${planText}</td><td>${escapeHtml(planPrice)}</td><td><a href="/loan-calculator/#plan-price=${amount}" data-plan-price="${amount}" data-plan="${labelEsc}" aria-label="${actionLabel}, ${escapeHtml(complex.name)} ${spokenPlan} ${escapeHtml(planPrice)}">${actionLabel}</a></td></tr>`;
    })
    .join("");

  return `<h2 id="complex-prices">주택형별 최고 분양가</h2>
<p>주택형별 최고 공급금액 기준입니다. 발코니 확장 등 옵션 비용과 취득세는 별도입니다.</p>
<table><thead><tr><th scope="col">주택형</th><th scope="col">최고 분양가</th><th scope="col">대출 계산</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderCompetitionSection(complex: ComplexSnapshot): string {
  const comp = complex.competition;
  if (!comp) return "";
  const rows: Array<readonly [string, string]> = [
    ["일반공급 세대수", comp.supply !== null ? `${count(comp.supply)}세대` : "미집계"],
    ["1순위 접수 건수", comp.applications !== null ? `${count(comp.applications)}건` : "미집계"],
    ["평균 경쟁률", comp.rate !== null ? formatRate(comp.rate) : "미집계"],
    [
      "최고 경쟁률 주택형",
      comp.top ? `${formatRate(comp.top.rate)} (${formatPlanLabel(comp.top.type)})` : "미집계",
    ],
  ];
  const body = rows
    .map(
      ([label, value]) =>
        `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  return `<h2 id="complex-competition">1순위 청약 경쟁률</h2>
<table><tbody>${body}</tbody></table>`;
}

function renderScoresSection(complex: ComplexSnapshot): string {
  const scores = complex.scoreCutoffs;
  if (!scores) return "";
  const rows = scores.plans
    .map(
      ({ plan, lowest }) =>
        `<tr><td>${escapeHtml(plan)}</td><td><span data-cutoff="${lowest}" data-plan="${escapeHtml(plan)}">${lowest}점</span></td></tr>`,
    )
    .join("");
  const summaryNote =
    scores.highest !== null
      ? `해당지역 기준 최저 ${scores.lowest}점, 최고 ${scores.highest}점입니다.`
      : `해당지역 기준 최저 ${scores.lowest}점입니다.`;
  return `<h2 id="complex-scores">당첨 가점</h2>
<p>민영주택 가점제 당첨자 중 공급 지역 신청자(해당지역) 기준 점수입니다. ${escapeHtml(summaryNote)}</p>
<table class="bm-cutoffs"><thead><tr><th scope="col">주택형</th><th scope="col">최저 당첨 가점</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function renderComplexMainHtml(
  complex: ComplexSnapshot,
  siteUrl: string,
  todayIso: string,
): string {
  const metaParts = [
    complex.region,
    complex.kind ? `${complex.kind}주택` : "",
    complex.households !== null ? `${count(complex.households)}세대` : "",
    `정보 기준 ${buildUpdateDateLabel(complex.updatedAt)}`,
  ].filter(Boolean);

  const safeNoticeUrl = complex.url ? safeHttpUrl(complex.url) : "";
  const noticeCta = safeNoticeUrl
    ? `<p><a href="${escapeHtml(safeNoticeUrl)}" rel="noopener">한국부동산원 청약홈 공식 모집공고 확인 &rarr;</a></p>`
    : "";

  const extraSource =
    complex.competition || complex.scoreCutoffs
      ? ` · <a href="https://www.data.go.kr/data/15098905/openapi.do" rel="noopener">한국부동산원 청약홈 아파트 청약 접수 경쟁률·당첨 가점(공공데이터포털)</a>`
      : "";

  const toolsNav = `<nav aria-label="청약·대출 도구 바로가기">
<h2>청약·대출 도구 바로가기</h2>
<ul class="bm-home-tools">
<li><a href="${escapeHtml(`${siteUrl}/housing-subscription-schedule/`)}"><strong>아파트 청약 일정</strong> 전체 보기</a></li>
<li><a href="${escapeHtml(`${siteUrl}/housing-subscription-score/`)}"><strong>청약 가점 계산기</strong> 내 점수 비교</a></li>
<li><a href="${escapeHtml(`${siteUrl}/loan-calculator/`)}"><strong>대출 이자 계산기</strong> 월 상환액 계산</a></li>
</ul>
</nav>`;

  return `<article id="housing-complex-${escapeHtml(complex.key)}" class="page type-page status-publish hentry">
<div class="inside-article">
<header class="entry-header">
<h1 class="entry-title">${escapeHtml(`${complex.name} 분양가·청약 일정·경쟁률`)}</h1>
<p class="entry-meta">${escapeHtml(metaParts.join(" · "))}</p>
</header>
<div class="entry-content">
<div class="bm-data">
${renderSummaryCard(complex, todayIso)}
${renderSpecsTable(complex)}
${renderScheduleTable(complex)}
${renderPricesSection(complex)}
${renderCompetitionSection(complex)}
${renderScoresSection(complex)}
${noticeCta}
<p class="bm-data__source">자료: <a href="https://www.data.go.kr/data/15098547/openapi.do" rel="noopener">한국부동산원 청약홈 아파트 분양 일정·주택형별 분양정보(공공데이터포털)</a>${extraSource}</p>
</div>
${toolsNav}
</div>
</div>
</article>`;
}
