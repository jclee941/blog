import { createHmac } from "node:crypto";
import type {
  Anomaly,
  AnomalySeverity,
  ClusterMetrics,
  ExperimentRecord,
  IncidentEntry,
  IncidentState,
  MetricKey,
  MetricSnapshot,
  TargetCriterion,
} from "./schema";

export const HOUR_MS = 3_600_000;
export const INCIDENT_RETENTION_MS = 24 * HOUR_MS;
export const INCIDENT_COOLDOWN_MS = 6 * HOUR_MS;
export const INCIDENT_REOPEN_QUIET_MS = 2 * HOUR_MS;
export const SUSTAINED_WARNING_POLLS = 3;
export const WIDESPREAD_FEED_FAILURE_THRESHOLD = 5;
export const ROLLOUT_CONFIRM_POLLS = 2;
export const ROLLOUT_GRACE_MS = 2 * 60_000;
export const WORDPRESS_ROLLOUT_OVERLAP_SEC = 90;

function usesObservationDebounce(anomaly: Anomaly): boolean {
  return anomaly.severity === "warning" && anomaly.key === "cron:feeds-failed";
}

function usesRolloutDebounce(anomaly: Anomaly): boolean {
  return anomaly.duringRollout === true && !usesObservationDebounce(anomaly);
}

function isOriginUnreachableStatus(status: number | null): boolean {
  return (
    status === null ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status >= 520 && status <= 530)
  );
}

function isArgoOperationFailed(cluster: ClusterMetrics): boolean {
  return cluster.argoOperationPhase === "Failed" || cluster.argoOperationPhase === "Error";
}

function isActiveRollout(cluster: ClusterMetrics): boolean {
  if (
    cluster.argoHealth === "Degraded" ||
    cluster.argoHealth === "Missing" ||
    isArgoOperationFailed(cluster)
  ) {
    return false;
  }
  return (
    cluster.argoHealth === "Progressing" ||
    cluster.argoOperationPhase === "Running" ||
    cluster.statefulSetUpdating === true
  );
}

function isRecentWordpressSwap(cluster: ClusterMetrics): boolean {
  if (
    cluster.argoHealth !== "Healthy" ||
    !cluster.argoSynced ||
    cluster.alwaysOnPodsReady !== cluster.alwaysOnPodsExpected ||
    cluster.missingWorkloads.length > 0 ||
    (cluster.podRestartsByName["blog-wordpress-0"] ?? 0) !== 0 ||
    cluster.wordpressPodAgeSeconds === undefined ||
    cluster.wordpressPodAgeSeconds === null ||
    cluster.wordpressPodAgeSeconds >= WORDPRESS_ROLLOUT_OVERLAP_SEC ||
    cluster.argoOperationPhase !== "Succeeded" ||
    cluster.argoOperationFinishedAgeSeconds === undefined ||
    cluster.argoOperationFinishedAgeSeconds === null ||
    cluster.argoOperationFinishedAgeSeconds >= WORDPRESS_ROLLOUT_OVERLAP_SEC
  ) {
    return false;
  }
  if (
    !cluster.argoOperationStartedAt ||
    !cluster.argoOperationFinishedAt ||
    !cluster.wordpressPodCreatedAt
  ) {
    return false;
  }
  const opStartMs = Date.parse(cluster.argoOperationStartedAt);
  const opFinishMs = Date.parse(cluster.argoOperationFinishedAt);
  const podCreatedMs = Date.parse(cluster.wordpressPodCreatedAt);
  if (
    !Number.isFinite(opStartMs) ||
    !Number.isFinite(opFinishMs) ||
    !Number.isFinite(podCreatedMs)
  ) {
    return false;
  }
  return podCreatedMs >= opStartMs && podCreatedMs <= opFinishMs;
}

function computeRolloutId(cluster: ClusterMetrics): string {
  const raw = cluster.argoOperationStartedAt
    ? `${cluster.argoRevision}@${cluster.argoOperationStartedAt}`
    : `${cluster.argoRevision}@${cluster.wordpressPodUid || "pending"}`;
  return raw.slice(0, 120);
}

const METRIC_GETTERS: Readonly<Record<MetricKey, (s: MetricSnapshot) => number | null>> = {
  "cron.feedsStaleCount": (s) => s.cluster?.cron.feedsStaleCount ?? null,
  "cron.feedsFailedCount": (s) => s.cluster?.cron.feedsFailedCount ?? null,
  "cron.opendataFailedCount": (s) => s.cluster?.cron.opendataFailedCount ?? null,
  "http.publicOkRatio": (s) => s.http.publicOkRatio,
  "http.maxLatencyMs": (s) => s.http.maxLatencyMs,
  "http.origin5xx30m": (s) => s.cluster?.origin5xx30m ?? null,
  "http.blockedPhp403Ratio": (s) => s.http.blockedPhp403Ratio,
  "traffic.ga4TotalSessions7d": (s) => s.traffic?.ga4TotalSessions7d ?? null,
  "traffic.ga4HumanSessions7d": (s) => s.traffic?.ga4HumanSessions7d ?? null,
  "traffic.ga4BotSessions7d": (s) => s.traffic?.ga4BotSessions7d ?? null,
  "search.impressions7d": (s) => s.search?.impressions7d ?? null,
  "search.clicks7d": (s) => s.search?.clicks7d ?? null,
  "search.indexedSampleCount": (s) => s.search?.indexedSampleCount ?? null,
  "search.fixedIndexedCount": (s) => s.search?.fixedIndexedCount ?? null,
  "search.toolClicks28d": (s) => s.search?.toolClicks28d ?? null,
};

export function getMetricValue(snapshot: MetricSnapshot, key: MetricKey): number | null {
  return METRIC_GETTERS[key](snapshot);
}

export type EvaluationResult = {
  readonly verdict: "verified" | "rollback_required" | "inconclusive";
  readonly regressions: readonly string[];
  readonly improvements: readonly string[];
  readonly pending: readonly string[];
  readonly reasons: readonly string[];
};

export type EvaluateOptions = {
  readonly expectedRevision?: string;
};

const EPSILON = 1e-9;

function revisionMatches(observed: string, expected: string): boolean {
  const a = observed.trim().toLowerCase();
  const b = expected.trim().toLowerCase();
  if (!a || !b) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export function evaluateExperiment(
  baseline: MetricSnapshot,
  post: MetricSnapshot,
  criteria: readonly TargetCriterion[],
  options: EvaluateOptions = {},
): EvaluationResult {
  const regressions: string[] = [];
  const improvements: string[] = [];
  const pending: string[] = [];

  if (
    baseline.cluster === null ||
    baseline.cluster.origin5xx30m === null ||
    baseline.probeErrors.length > 0 ||
    post.cluster === null
  ) {
    const reasons = [
      `수집 불완전으로 판정 보류 (baseline=[${baseline.probeErrors.join(",")}], post=[${post.probeErrors.join(",")}])`,
    ];
    return { verdict: "inconclusive", regressions, improvements, pending: reasons, reasons };
  }

  if (
    options.expectedRevision &&
    !revisionMatches(post.cluster.argoRevision, options.expectedRevision)
  ) {
    const reasons = [
      `배포 리비전 미반영 (argo=${post.cluster.argoRevision || "empty"}, expected=${options.expectedRevision})`,
    ];
    return { verdict: "inconclusive", regressions, improvements, pending: reasons, reasons };
  }

  const postHardArgoFailure =
    post.cluster.argoHealth === "Degraded" ||
    post.cluster.argoHealth === "Missing" ||
    isArgoOperationFailed(post.cluster);

  if (!postHardArgoFailure && (post.cluster.origin5xx30m === null || post.probeErrors.length > 0)) {
    const reasons = [
      `수집 불완전으로 판정 보류 (baseline=[${baseline.probeErrors.join(",")}], post=[${post.probeErrors.join(",")}])`,
    ];
    return { verdict: "inconclusive", regressions, improvements, pending: reasons, reasons };
  }

  if (isActiveRollout(post.cluster)) {
    const reasons = ["Argo CD 롤아웃 진행 중(Progressing/Running) — 안정화 후 재평가 필요"];
    return { verdict: "inconclusive", regressions, improvements, pending: reasons, reasons };
  }

  if (
    post.cluster.argoHealth !== "Healthy" ||
    !post.cluster.argoSynced ||
    isArgoOperationFailed(post.cluster)
  ) {
    const opPart = post.cluster.argoOperationPhase ? `, op=${post.cluster.argoOperationPhase}` : "";
    regressions.push(
      `Argo CD 비정상 (synced=${String(post.cluster.argoSynced)}, health=${post.cluster.argoHealth}${opPart})`,
    );
  }
  if (post.cluster.alwaysOnPodsReady < post.cluster.alwaysOnPodsExpected) {
    regressions.push(
      `상시 파드 미준비 (${post.cluster.alwaysOnPodsReady}/${post.cluster.alwaysOnPodsExpected}, 누락: ${post.cluster.missingWorkloads.join(",") || "없음"})`,
    );
  }

  for (const [path, beforeStatus] of Object.entries(baseline.http.publicPathStatuses)) {
    const afterStatus = post.http.publicPathStatuses[path] ?? null;
    if (beforeStatus === 200 && afterStatus !== 200) {
      regressions.push(`공개 경로 회귀 ${path} (200 -> ${String(afterStatus)})`);
    }
  }
  for (const [path, beforeStatus] of Object.entries(baseline.http.blockedPhpStatuses)) {
    const afterStatus = post.http.blockedPhpStatuses[path] ?? null;
    if (beforeStatus === 403 && afterStatus !== 403) {
      regressions.push(`내부 PHP 차단 회귀 ${path} (403 -> ${String(afterStatus)})`);
    }
  }

  const baseCluster = baseline.cluster;
  if (baseCluster) {
    if (post.cluster.cron.dailyLatestFailed && !baseCluster.cron.dailyLatestFailed) {
      regressions.push("blog-daily 최신 Job 실패");
    }
    if (post.cluster.cron.digestLatestFailed && !baseCluster.cron.digestLatestFailed) {
      regressions.push("blog-digest 최신 Job 실패");
    }
    if (post.cluster.cron.feedsLatestFailed && !baseCluster.cron.feedsLatestFailed) {
      regressions.push("blog-feeds 최신 Job 실패");
    }
    if (post.cluster.cron.opendataLatestFailed && !baseCluster.cron.opendataLatestFailed) {
      regressions.push("blog-opendata 최신 Job 실패");
    }
    if (
      post.cluster.cron.feedsFailedCount !== null &&
      baseCluster.cron.feedsFailedCount !== null &&
      post.cluster.cron.feedsFailedCount > baseCluster.cron.feedsFailedCount
    ) {
      regressions.push(
        `blog-feeds 실패 피드 증가 (${baseCluster.cron.feedsFailedCount} -> ${post.cluster.cron.feedsFailedCount})`,
      );
    }
    if (
      post.cluster.cron.feedsStaleCount !== null &&
      baseCluster.cron.feedsStaleCount !== null &&
      post.cluster.cron.feedsStaleCount > baseCluster.cron.feedsStaleCount
    ) {
      regressions.push(
        `blog-feeds 지연 피드 증가 (${baseCluster.cron.feedsStaleCount} -> ${post.cluster.cron.feedsStaleCount})`,
      );
    }
    if (
      post.cluster.cron.opendataFailedCount !== null &&
      baseCluster.cron.opendataFailedCount !== null &&
      post.cluster.cron.opendataFailedCount > baseCluster.cron.opendataFailedCount
    ) {
      regressions.push(
        `blog-opendata 실패 블록 증가 (${baseCluster.cron.opendataFailedCount} -> ${post.cluster.cron.opendataFailedCount})`,
      );
    }
    if (
      post.cluster.origin5xx30m !== null &&
      baseCluster.origin5xx30m !== null &&
      post.cluster.origin5xx30m > baseCluster.origin5xx30m + 3
    ) {
      regressions.push(
        `최근 30분 오리진 HTTP 5xx 급증 (${baseCluster.origin5xx30m} -> ${post.cluster.origin5xx30m})`,
      );
    }
    for (const [podName, afterRestarts] of Object.entries(post.cluster.podRestartsByName)) {
      const beforeRestarts = baseCluster.podRestartsByName[podName];
      if (beforeRestarts !== undefined && afterRestarts > beforeRestarts) {
        regressions.push(`파드 재시작 증가 ${podName} (${beforeRestarts} -> ${afterRestarts})`);
      }
    }
  }

  for (const criterion of criteria) {
    const before = getMetricValue(baseline, criterion.metric);
    const after = getMetricValue(post, criterion.metric);
    if (before === null || after === null) {
      pending.push(`${criterion.metric}: 비교 지표 미수집`);
      continue;
    }
    const minDelta = criterion.minDelta ?? 0;
    const tolerance = criterion.regressionTolerance;
    switch (criterion.direction) {
      case "up": {
        const delta = after - before;
        if (tolerance !== undefined && before - after > tolerance + EPSILON) {
          regressions.push(`${criterion.metric} 허용오차 초과 하락 (${before} -> ${after})`);
          break;
        }
        if (criterion.targetValue !== undefined && before >= criterion.targetValue - EPSILON) {
          pending.push(`${criterion.metric}: 기준선이 이미 목표(${criterion.targetValue}) 충족`);
          break;
        }
        const meetsTarget =
          criterion.targetValue === undefined || after >= criterion.targetValue - EPSILON;
        const meetsDelta = minDelta > 0 ? delta >= minDelta - EPSILON : delta > EPSILON;
        if (meetsTarget && meetsDelta) {
          improvements.push(`${criterion.metric}: ${before} -> ${after}`);
        } else {
          pending.push(`${criterion.metric}: 목표 미도달 (${before} -> ${after})`);
        }
        break;
      }
      case "down": {
        const delta = before - after;
        if (tolerance !== undefined && after - before > tolerance + EPSILON) {
          regressions.push(`${criterion.metric} 허용오차 초과 악화 (${before} -> ${after})`);
          break;
        }
        if (criterion.targetValue !== undefined && before <= criterion.targetValue + EPSILON) {
          pending.push(`${criterion.metric}: 기준선이 이미 목표(${criterion.targetValue}) 충족`);
          break;
        }
        const meetsTarget =
          criterion.targetValue === undefined || after <= criterion.targetValue + EPSILON;
        const meetsDelta = minDelta > 0 ? delta >= minDelta - EPSILON : delta > EPSILON;
        if (meetsTarget && meetsDelta) {
          improvements.push(`${criterion.metric}: ${before} -> ${after}`);
        } else {
          pending.push(`${criterion.metric}: 목표 미도달 (${before} -> ${after})`);
        }
        break;
      }
      case "eq": {
        if (criterion.targetValue === undefined) {
          pending.push(`${criterion.metric}: targetValue 미지정`);
        } else {
          const distBefore = Math.abs(before - criterion.targetValue);
          const distAfter = Math.abs(after - criterion.targetValue);
          if (tolerance !== undefined && distAfter - distBefore > tolerance + EPSILON) {
            regressions.push(`${criterion.metric} 목표에서 이탈 (${before} -> ${after})`);
            break;
          }
          if (distBefore <= EPSILON) {
            pending.push(
              `${criterion.metric}: 기준선이 이미 목표(${criterion.targetValue})와 일치`,
            );
          } else if (
            distAfter <= EPSILON &&
            (minDelta <= 0 || Math.abs(after - before) >= minDelta - EPSILON)
          ) {
            improvements.push(`${criterion.metric}: ${before} -> ${after} (목표 일치)`);
          } else {
            pending.push(`${criterion.metric}: ${after} (목표 ${criterion.targetValue} 미도달)`);
          }
        }
        break;
      }
    }
  }

  const verdict: EvaluationResult["verdict"] =
    regressions.length > 0
      ? "rollback_required"
      : pending.length === 0 && improvements.length > 0
        ? "verified"
        : "inconclusive";

  const reasons = [...regressions, ...improvements, ...pending];
  return { verdict, regressions, improvements, pending, reasons };
}

export function detectAnomalies(
  current: MetricSnapshot,
  previous?: MetricSnapshot,
): readonly Anomaly[] {
  const anomalies: Anomaly[] = [];

  const c = current.cluster;
  const activeRollout = c !== null && isActiveRollout(c);
  const rolloutMeta = (enabled: boolean) =>
    enabled && c !== null
      ? {
          duringRollout: true as const,
          observationId: current.capturedAt,
          rolloutId: computeRolloutId(c),
        }
      : {};

  if (c === null) {
    anomalies.push({
      key: "probe:cluster-unreachable",
      severity: "critical",
      summary: "클러스터 상태 수집 실패(SSH 또는 kubectl 오류)",
      evidence: current.probeErrors.join("; ") || "cluster snapshot null",
    });
  } else {
    const argoHardUnhealthy =
      c.argoHealth === "Degraded" || c.argoHealth === "Missing" || isArgoOperationFailed(c);
    if (
      argoHardUnhealthy ||
      c.argoHealth === "Progressing" ||
      c.argoOperationPhase === "Running" ||
      !c.argoSynced
    ) {
      const argoDuringRollout = !argoHardUnhealthy && activeRollout;
      const opPart = c.argoOperationPhase ? `, op=${c.argoOperationPhase}` : "";
      anomalies.push({
        key: argoDuringRollout ? "argo:rollout-stuck" : "argo:unhealthy",
        severity: "critical",
        summary: argoDuringRollout
          ? "Argo CD blog 애플리케이션 롤아웃 진행 지연"
          : "Argo CD blog 애플리케이션 동기화 또는 헬스 이상",
        evidence: `synced=${String(c.argoSynced)}, health=${c.argoHealth}${opPart}, rev=${c.argoRevision}`,
        ...rolloutMeta(argoDuringRollout),
      });
    }
    if (c.alwaysOnPodsReady < c.alwaysOnPodsExpected) {
      const podsDuringRollout = activeRollout && c.missingWorkloads.length === 0;
      const rolloutPart = podsDuringRollout ? ", rollout=in-progress" : "";
      anomalies.push({
        key: "pods:not-ready",
        severity: "critical",
        summary: "상시 StatefulSet 파드 일부 미준비",
        evidence: `ready=${c.alwaysOnPodsReady}/${c.alwaysOnPodsExpected}, missing=${c.missingWorkloads.join(",") || "none"}${rolloutPart}`,
        ...rolloutMeta(podsDuringRollout),
      });
    }
    if (previous?.cluster) {
      for (const [podName, count] of Object.entries(c.podRestartsByName)) {
        const prevCount = previous.cluster.podRestartsByName[podName];
        if (prevCount !== undefined && count > prevCount) {
          anomalies.push({
            key: `pods:restart:${podName}`,
            severity: "warning",
            summary: `상시 파드 재시작 감지 (${podName})`,
            evidence: `${podName} restarts=${prevCount} -> ${count}`,
          });
        }
      }
    }
    if (c.origin5xx30m === null) {
      const wpLogErr =
        c.logErrors?.find((e) => e.startsWith("logs:blog-wordpress-0:")) ??
        current.probeErrors.find((e) => e.startsWith("logs:blog-wordpress-0:")) ??
        "origin5xx30m=null";
      anomalies.push({
        key: "probe:origin-logs-unavailable",
        severity: "warning",
        summary: "WordPress 오리진 로그 수집 실패(5xx 감시 불가)",
        evidence: wpLogErr.slice(0, 400),
        ...rolloutMeta(activeRollout && c.missingWorkloads.length === 0),
      });
    } else if (c.origin5xx30m >= 5) {
      anomalies.push({
        key: "http:origin-5xx",
        severity: c.origin5xx30m >= 20 ? "critical" : "warning",
        summary: "WordPress 최근 30분 오리진 HTTP 5xx 증가",
        evidence: `origin5xx30m=${c.origin5xx30m}`,
      });
    }
    if (c.cron.dailyLatestFailed) {
      anomalies.push({
        key: "cron:daily-failed",
        severity: "critical",
        summary: "blog-daily 최신 Job 최종 실패",
        evidence: "dailyLatestFailed=true",
      });
    }
    const feedsFailedCount = c.cron.feedsFailedCount ?? 0;
    if (c.cron.feedsLatestFailed || feedsFailedCount > 0) {
      const critical =
        c.cron.feedsLatestFailed || feedsFailedCount >= WIDESPREAD_FEED_FAILURE_THRESHOLD;
      const jobName = c.cron.feedsJobName ?? undefined;
      const jobPart = jobName ? `, job=${jobName}` : "";
      anomalies.push({
        key: "cron:feeds-failed",
        severity: critical ? "critical" : "warning",
        summary: critical ? "blog-feeds 수집 장애 감지" : "blog-feeds 일부 피드 수집 실패 감지",
        evidence: `latestFailed=${String(c.cron.feedsLatestFailed)}, failedCount=${String(c.cron.feedsFailedCount)}${jobPart}`,
        ...(jobName ? { observationId: jobName } : {}),
      });
    }
    if ((c.cron.feedsStaleCount ?? 0) > 0) {
      anomalies.push({
        key: "cron:feeds-stale",
        severity: "warning",
        summary: "blog-feeds 24시간 이상 갱신 지연 피드 존재",
        evidence: `feedsStaleCount=${String(c.cron.feedsStaleCount)}`,
      });
    }
    if (c.cron.opendataLatestFailed || (c.cron.opendataFailedCount ?? 0) > 0) {
      anomalies.push({
        key: "cron:opendata-failed",
        severity: c.cron.opendataLatestFailed ? "critical" : "warning",
        summary: "blog-opendata 공공데이터 블록 갱신 실패",
        evidence: `latestFailed=${String(c.cron.opendataLatestFailed)}, failedCount=${String(c.cron.opendataFailedCount)}`,
      });
    }
    if (c.cron.digestLatestFailed) {
      anomalies.push({
        key: "cron:digest-failed",
        severity: "warning",
        summary: "blog-digest 최신 Job 최종 실패",
        evidence: "digestLatestFailed=true",
      });
    }
  }

  if (current.http.publicOkRatio < 1) {
    const failedEntries = Object.entries(current.http.publicPathStatuses).filter(
      ([, st]) => st !== 200,
    );
    const failedPaths = failedEntries.map(([p, st]) => `${p}:${String(st)}`);
    const allFailedUnreachable =
      failedEntries.length > 0 && failedEntries.every(([, st]) => isOriginUnreachableStatus(st));
    const httpDuringRollout =
      allFailedUnreachable &&
      c !== null &&
      c.missingWorkloads.length === 0 &&
      (activeRollout || isRecentWordpressSwap(c));
    const rolloutPart = httpDuringRollout ? ", rollout=in-progress" : "";
    anomalies.push({
      key: "http:public-degraded",
      severity: current.http.publicOkRatio <= 0.5 ? "critical" : "warning",
      summary: "공개 블로그 엔드포인트 비정상 HTTP 응답",
      evidence: `ratio=${current.http.publicOkRatio.toFixed(2)}, failed=[${failedPaths.join(",")}]${rolloutPart}`,
      ...rolloutMeta(httpDuringRollout),
    });
  }
  if (current.http.blockedPhp403Ratio < 1) {
    const non403Entries = Object.entries(current.http.blockedPhpStatuses).filter(
      ([, st]) => st !== 403,
    );
    const exposedPaths = non403Entries
      .filter(([, st]) => !isOriginUnreachableStatus(st))
      .map(([p, st]) => `${p}:${String(st)}`);
    if (exposedPaths.length > 0) {
      anomalies.push({
        key: "http:internal-php-exposed",
        severity: "warning",
        summary: "WordPress 내부 PHP 차단 규칙 미적용 경로 감지",
        evidence: `ratio=${current.http.blockedPhp403Ratio.toFixed(2)}, paths=[${exposedPaths.join(",")}]`,
      });
    }
    const unreachableBlockedPaths = non403Entries
      .filter(([, st]) => isOriginUnreachableStatus(st))
      .map(([p, st]) => `${p}:${String(st)}`);
    if (unreachableBlockedPaths.length > 0 && current.http.publicOkRatio === 1) {
      const blockedDuringRollout =
        c !== null &&
        c.missingWorkloads.length === 0 &&
        (activeRollout || isRecentWordpressSwap(c));
      const rolloutPart = blockedDuringRollout ? ", rollout=in-progress" : "";
      anomalies.push({
        key: "http:internal-php-unverified",
        severity: "warning",
        summary: "WordPress 내부 PHP 차단 규칙 검증 불가(게이트웨이·응답 오류)",
        evidence: `ratio=${current.http.blockedPhp403Ratio.toFixed(2)}, paths=[${unreachableBlockedPaths.join(",")}]${rolloutPart}`,
        ...rolloutMeta(blockedDuringRollout),
      });
    }
  }
  if (
    previous?.adsense?.siteState &&
    current.adsense?.siteState &&
    previous.adsense.siteState !== current.adsense.siteState
  ) {
    anomalies.push({
      key: "adsense:site-state-changed",
      severity: "warning",
      summary: "애드센스 사이트 심사 상태 변동 감지",
      evidence: `${previous.adsense.siteState} -> ${current.adsense.siteState}`,
    });
  }
  return anomalies;
}

export function shouldTriggerIncident(
  anomalies: readonly Anomaly[],
  state: IncidentState,
  nowMs: number,
  options: { readonly recordNotifications?: boolean } = {},
): { readonly trigger: readonly Anomaly[]; readonly nextState: IncidentState } {
  const recordNotifications = options.recordNotifications ?? true;
  const activeKeys = new Set(anomalies.map((a) => a.key));
  const retained: Record<string, IncidentEntry> = {};

  for (const [key, entry] of Object.entries(state.entries)) {
    const age = nowMs - entry.lastSeenAt;
    if (age <= INCIDENT_RETENTION_MS) {
      if (!activeKeys.has(key)) {
        retained[key] =
          entry.resolvedAt === null
            ? {
                ...entry,
                resolvedAt: nowMs,
                consecutive: 0,
                rolloutId: null,
                recentObservationIds: [],
              }
            : entry.consecutive === 0 &&
                (entry.recentObservationIds?.length ?? 0) === 0 &&
                (entry.rolloutId ?? null) === null
              ? entry
              : { ...entry, consecutive: 0, rolloutId: null, recentObservationIds: [] };
      } else {
        retained[key] = entry;
      }
    }
  }

  const trigger: Anomaly[] = [];
  for (const anomaly of anomalies) {
    const obsDebounce = usesObservationDebounce(anomaly);
    const rolloutDebounce = usesRolloutDebounce(anomaly);
    const tracksObservations =
      obsDebounce || (rolloutDebounce && anomaly.observationId !== undefined);
    const parsedObsMs =
      rolloutDebounce && anomaly.observationId !== undefined
        ? Date.parse(anomaly.observationId)
        : Number.NaN;
    const rolloutClockMs = Number.isFinite(parsedObsMs) ? parsedObsMs : nowMs;
    const prior = retained[anomaly.key];
    if (!prior) {
      const recentObservationIds =
        anomaly.observationId !== undefined ? [anomaly.observationId] : [];
      const confirmed = obsDebounce
        ? anomaly.observationId !== undefined &&
          recentObservationIds.length >= SUSTAINED_WARNING_POLLS
        : !rolloutDebounce;
      const consecutive =
        tracksObservations || anomaly.observationId !== undefined ? recentObservationIds.length : 1;
      if (confirmed) {
        trigger.push(anomaly);
      }
      retained[anomaly.key] = {
        key: anomaly.key,
        severity: anomaly.severity,
        summary: anomaly.summary,
        evidence: anomaly.evidence,
        firstSeenAt: nowMs,
        lastSeenAt: nowMs,
        lastNotifiedAt: confirmed && recordNotifications ? nowMs : null,
        lastNotifiedSeverity: confirmed && recordNotifications ? anomaly.severity : null,
        resolvedAt: null,
        count: 1,
        consecutive,
        streakStartedAt: rolloutDebounce ? rolloutClockMs : nowMs,
        rolloutId: rolloutDebounce ? (anomaly.rolloutId ?? null) : null,
        recentObservationIds,
      };
      continue;
    }
    const quietGap =
      prior.resolvedAt !== null ? nowMs - prior.resolvedAt : nowMs - prior.lastSeenAt;
    const sinceNotify =
      prior.lastNotifiedAt === null
        ? Number.POSITIVE_INFINITY
        : nowMs < prior.lastNotifiedAt
          ? Number.POSITIVE_INFINITY
          : nowMs - prior.lastNotifiedAt;
    const priorNotifiedSeverity: AnomalySeverity | null =
      prior.lastNotifiedSeverity !== undefined
        ? prior.lastNotifiedSeverity
        : prior.lastNotifiedAt !== null && prior.lastSeenAt === prior.lastNotifiedAt
          ? prior.severity
          : null;
    const severityEscalated =
      anomaly.severity === "critical" &&
      prior.lastNotifiedAt !== null &&
      priorNotifiedSeverity !== "critical";
    const reopened = prior.resolvedAt !== null && quietGap >= INCIDENT_REOPEN_QUIET_MS;
    const silentReopen =
      prior.resolvedAt === null && nowMs - prior.lastSeenAt >= INCIDENT_REOPEN_QUIET_MS;
    const rolloutChanged =
      rolloutDebounce &&
      prior.rolloutId !== undefined &&
      prior.rolloutId !== null &&
      anomaly.rolloutId !== undefined &&
      prior.rolloutId !== anomaly.rolloutId;
    const resetStreak = prior.resolvedAt !== null || silentReopen || rolloutChanged;
    const baseObservations = resetStreak ? [] : (prior.recentObservationIds ?? []);
    const obsCap = obsDebounce ? SUSTAINED_WARNING_POLLS : ROLLOUT_CONFIRM_POLLS;
    const recentObservationIds =
      anomaly.observationId === undefined
        ? tracksObservations
          ? baseObservations
          : []
        : baseObservations.includes(anomaly.observationId)
          ? baseObservations
          : [...baseObservations, anomaly.observationId].slice(-obsCap);
    const consecutive =
      tracksObservations || anomaly.observationId !== undefined
        ? recentObservationIds.length
        : resetStreak
          ? 1
          : (prior.consecutive ?? 0) + 1;
    const priorStreakStart = prior.streakStartedAt ?? prior.firstSeenAt;
    const clockForStreak = rolloutDebounce ? rolloutClockMs : nowMs;
    const streakStartedAt =
      resetStreak || clockForStreak < priorStreakStart ? clockForStreak : priorStreakStart;
    const rolloutObservedSpanMs = clockForStreak - streakStartedAt;
    const episodeStart =
      reopened || silentReopen || nowMs < prior.firstSeenAt ? nowMs : prior.firstSeenAt;
    const episodeUnnotified = prior.lastNotifiedAt === null || prior.lastNotifiedAt < episodeStart;
    const confirmed = obsDebounce
      ? anomaly.observationId !== undefined &&
        recentObservationIds.length >= SUSTAINED_WARNING_POLLS
      : rolloutDebounce
        ? consecutive >= ROLLOUT_CONFIRM_POLLS && rolloutObservedSpanMs >= ROLLOUT_GRACE_MS
        : true;
    const notify =
      confirmed &&
      (reopened ||
        silentReopen ||
        episodeUnnotified ||
        sinceNotify >= INCIDENT_COOLDOWN_MS ||
        severityEscalated);
    if (notify) {
      trigger.push(anomaly);
    }
    retained[anomaly.key] = {
      key: anomaly.key,
      severity: anomaly.severity,
      summary: anomaly.summary,
      evidence: anomaly.evidence,
      firstSeenAt: episodeStart,
      lastSeenAt: nowMs,
      lastNotifiedAt: notify && recordNotifications ? nowMs : prior.lastNotifiedAt,
      lastNotifiedSeverity:
        notify && recordNotifications ? anomaly.severity : priorNotifiedSeverity,
      resolvedAt: null,
      count: prior.count + 1,
      consecutive,
      streakStartedAt,
      rolloutId: rolloutDebounce ? (anomaly.rolloutId ?? null) : null,
      recentObservationIds,
    };
  }

  return { trigger, nextState: { entries: retained } };
}

export function signWebhookBody(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

export function renderKnowledgeEntry(experiment: ExperimentRecord): string {
  const day = experiment.updatedAt.slice(0, 10);
  const statusLabel: Readonly<Record<ExperimentRecord["status"], string>> = {
    proposed: "제안",
    deployed: "배포됨",
    verified: "검증 완료",
    rollback_required: "롤백 필요",
    rolled_back: "자동 롤백",
    inconclusive: "판정 보류",
    rejected: "기각",
  };
  const prTag = experiment.prNumber ? `PR #${experiment.prNumber}` : "PR 없음";
  const revertTag = experiment.revertPrNumber ? ` (롤백 PR #${experiment.revertPrNumber})` : "";
  const reviewTag =
    experiment.reviews.length > 0
      ? ` · 교차검증(${experiment.reviews.map((r) => `${r.reviewer}:${r.verdict}`).join(", ")})`
      : "";
  const reasonText =
    experiment.verdictReasons.length > 0 ? experiment.verdictReasons.join("; ") : "사유 미기록";
  const lessonText = experiment.lesson ? ` 교훈: ${experiment.lesson}` : "";
  const antiTag = experiment.antiPattern ? " [재시도 금지 패턴]" : "";
  return `- **${day} · \`${experiment.id}\` [${statusLabel[experiment.status]}] (${prTag}${revertTag})${antiTag}** — 가설: ${experiment.hypothesis} | 판정: ${reasonText}${reviewTag}${lessonText} <!-- exp:${experiment.id} -->`;
}
