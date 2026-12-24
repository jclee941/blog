/**
 * Single housing/loan/IPO intent classifier shared by CTA selection, housing related-post
 * filtering, tool hub pages, and empty-search/404 navigation suggestions.
 * Ported faithfully from deploy/k3s/wordpress/blog-hardening.php.
 */

export type FinanceIntent = "score" | "schedule" | "loan";

const IPO_RE = /공모주|공모\s*청약|상장\s*청약|\bIPO\b|증거금/iu;
const SCORE_RE = /(?:청약|당첨)\s*가점/u;
const SCHEDULE_PRIMARY_RE =
  /청약홈|견본\s*주택|모델\s*하우스|아파트\s*분양|공공\s*분양|분양가\s*상한제|분상제|입주자\s*모집/u;
const SCHEDULE_TRIGGER_RE = /청약|분양(?!가)|일반\s*분양|재공급|특별\s*공급/u;
const SCHEDULE_CONTEXT_RE =
  /아파트|공동\s*주택|민영\s*주택|공공\s*주택|주택|주거|주거\s*단지|아파트\s*단지|분양\s*단지|브랜드\s*단지|세대|가구|무주택|계약\s*취소|재건축|재개발/u;
const LOAN_RE =
  /주담대|(?:주택\s*(?:담보\s*)?|전세\s*(?:자금\s*)?|디딤돌\s*|버팀목\s*|신생아\s*특례\s*|사잇돌\s*|신용\s*|가계\s*)대출|보금자리론|햇살론|대출\s*(?:금리|이자|상환|원리금|부담)|(?:월|추가)\s*상환액/u;

export function blogIsIpoText(text: string): boolean {
  return IPO_RE.test(text);
}

export function blogFinanceIntent(text: string): FinanceIntent | null {
  if (blogIsIpoText(text)) {
    return null;
  }
  if (SCORE_RE.test(text)) {
    return "score";
  }
  if (
    SCHEDULE_PRIMARY_RE.test(text) ||
    (SCHEDULE_TRIGGER_RE.test(text) && SCHEDULE_CONTEXT_RE.test(text))
  ) {
    return "schedule";
  }
  if (LOAN_RE.test(text)) {
    return "loan";
  }
  return null;
}
