import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "bun:test";
import { z } from "zod";
import {
  detectAnomalies,
  evaluateExperiment,
  HOUR_MS,
  INCIDENT_COOLDOWN_MS,
  INCIDENT_REOPEN_QUIET_MS,
  INCIDENT_RETENTION_MS,
  ROLLOUT_CONFIRM_POLLS,
  ROLLOUT_GRACE_MS,
  shouldTriggerIncident,
  signWebhookBody,
  SUSTAINED_WARNING_POLLS,
  WIDESPREAD_FEED_FAILURE_THRESHOLD,
  WORDPRESS_ROLLOUT_OVERLAP_SEC,
} from "../../ops/auto-loop/evaluate";
import {
  appendKnowledgeLesson,
  appendSnapshot,
  latestSnapshot,
  loadIncidentState,
  loadWatchSnapshot,
  readExperiments,
  readSnapshots,
  saveIncidentState,
  upsertExperiment,
} from "../../ops/auto-loop/ledger";
import {
  FULL_WP_MARKER,
  FULL_WP_PHP,
  loadWebhookConfig,
  parseClusterProbe,
  parseFullWpProbe,
  REMOTE_CLUSTER_PYTHON,
  sendSignedWebhook,
} from "../../ops/auto-loop/probe";
import {
  IncidentEntrySchema,
  MetricSnapshotSchema,
  type ClusterMetrics,
  type ExperimentRecord,
  type MetricSnapshot,
} from "../../ops/auto-loop/schema";

const cliPath = new URL("../../ops/auto-loop/cli.ts", import.meta.url).pathname;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "blog-auto-loop-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseCluster(overrides: Partial<ClusterMetrics> = {}): ClusterMetrics {
  return {
    argoRevision: "8eb25a9c0f9f",
    argoSynced: true,
    argoHealth: "Healthy",
    appImageTag: "src-eedd631055149878",
    alwaysOnPodsReady: 4,
    alwaysOnPodsExpected: 4,
    missingWorkloads: [],
    podRestartsByName: {
      "blog-cloudflared-0": 0,
      "blog-db-0": 0,
      "blog-runner-0": 0,
      "blog-wordpress-0": 0,
    },
    wordpressPodUid: "uid-wp-1",
    origin5xx30m: 0,
    cron: {
      dailyLatestFailed: false,
      digestLatestFailed: false,
      feedsLatestFailed: false,
      opendataLatestFailed: false,
      feedsStaleCount: 0,
      feedsFailedCount: 0,
      opendataFailedCount: 0,
    },
    ...overrides,
  };
}

function baseSnapshot(overrides: Partial<MetricSnapshot> = {}): MetricSnapshot {
  return {
    capturedAt: new Date().toISOString(),
    mode: "full",
    gitSha: "8eb25a9",
    probeErrors: [],
    cluster: baseCluster(),
    http: {
      publicOkRatio: 1,
      maxLatencyMs: 950,
      blockedPhp403Ratio: 1,
      publicPathStatuses: {
        "/": 200,
        "/housing-subscription-schedule/": 200,
        "/housing-subscription-score/": 200,
        "/loan-calculator/": 200,
        "/ads.txt": 200,
        "/wp-sitemap.xml": 200,
        "/wp-login.php": 200,
      },
      blockedPhpStatuses: {
        "/wp-settings.php": 403,
        "/wp-config-sample.php": 403,
        "/wp-config.php": 403,
        "/wp-load.php": 403,
        "/wp-blog-header.php": 403,
      },
    },
    traffic: {
      ga4TotalSessions7d: 72,
      ga4HumanSessions7d: 4,
      ga4BotSessions7d: 60,
    },
    search: {
      finalDay: "2026-12-03",
      impressions7d: 1,
      clicks7d: 0,
      indexedSampleCount: 0,
      indexedSampleChecked: 10,
      fixedIndexedCount: 1,
      fixedTotalCount: 5,
      toolClicks28d: 0,
    },
    adsense: {
      accountState: "READY",
      siteState: "NEEDS_ATTENTION",
      onboardingAlertActive: true,
    },
    ...overrides,
  };
}

async function runCli(
  args: readonly string[],
  env: Record<string, string>,
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const proc = Bun.spawn([process.execPath, cliPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

describe("evaluateExperiment", () => {
  test("verifies improvement when targetValue and minDelta are both satisfied without regressions", () => {
    const before = baseSnapshot({
      cluster: baseCluster({
        origin5xx30m: 2,
        cron: { ...baseCluster().cron, feedsStaleCount: 1 },
      }),
      http: {
        ...baseSnapshot().http,
        blockedPhp403Ratio: 0,
        blockedPhpStatuses: {
          "/wp-settings.php": 500,
          "/wp-config-sample.php": 500,
          "/wp-config.php": 200,
          "/wp-load.php": 200,
          "/wp-blog-header.php": 200,
        },
      },
    });
    const after = baseSnapshot();
    const res = evaluateExperiment(before, after, [
      { metric: "cron.feedsStaleCount", direction: "down", targetValue: 0, minDelta: 1 },
      { metric: "http.blockedPhp403Ratio", direction: "eq", targetValue: 1 },
    ]);
    expect(res.verdict).toBe("verified");
    expect(res.regressions).toEqual([]);
    expect(res.improvements).toHaveLength(2);
  });

  test("rejects false verified when targetValue is unmet, already met at baseline, or direction inverted", () => {
    const tenStale = baseSnapshot({
      cluster: baseCluster({ cron: { ...baseCluster().cron, feedsStaleCount: 10 } }),
    });
    const eightStale = baseSnapshot({
      cluster: baseCluster({ cron: { ...baseCluster().cron, feedsStaleCount: 8 } }),
    });
    const partial = evaluateExperiment(tenStale, eightStale, [
      { metric: "cron.feedsStaleCount", direction: "down", targetValue: 0, minDelta: 1 },
    ]);
    expect(partial.verdict).toBe("inconclusive");

    const alreadyZero = evaluateExperiment(baseSnapshot(), baseSnapshot(), [
      { metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 },
    ]);
    expect(alreadyZero.verdict).toBe("inconclusive");

    const baseSearch = {
      finalDay: "2026-12-03",
      impressions7d: 1,
      clicks7d: 0,
      indexedSampleCount: 0,
      indexedSampleChecked: 10,
      fixedIndexedCount: 1,
      fixedTotalCount: 5,
      toolClicks28d: 0,
    };
    const tenImp = baseSnapshot({
      search: { ...baseSearch, impressions7d: 10 },
    });
    const sixImp = baseSnapshot({
      search: { ...baseSearch, impressions7d: 6 },
    });
    const droppedAboveTarget = evaluateExperiment(tenImp, sixImp, [
      { metric: "search.impressions7d", direction: "up", targetValue: 5 },
    ]);
    expect(droppedAboveTarget.verdict).toBe("inconclusive");

    const noisyLatency = evaluateExperiment(
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 950 } }),
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 951 } }),
      [{ metric: "http.maxLatencyMs", direction: "down", minDelta: 50, regressionTolerance: 100 }],
    );
    expect(noisyLatency.verdict).toBe("inconclusive");

    const realLatencyRegression = evaluateExperiment(
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 950 } }),
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 1200 } }),
      [{ metric: "http.maxLatencyMs", direction: "down", minDelta: 50, regressionTolerance: 100 }],
    );
    expect(realLatencyRegression.verdict).toBe("rollback_required");

    const alreadyMetTargetThenRegressed = evaluateExperiment(
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 400 } }),
      baseSnapshot({ http: { ...baseSnapshot().http, maxLatencyMs: 700 } }),
      [
        {
          metric: "http.maxLatencyMs",
          direction: "down",
          targetValue: 500,
          regressionTolerance: 100,
        },
      ],
    );
    expect(alreadyMetTargetThenRegressed.verdict).toBe("rollback_required");

    const eqSmallDelta = evaluateExperiment(
      baseSnapshot({ http: { ...baseSnapshot().http, blockedPhp403Ratio: 0.9 } }),
      baseSnapshot({ http: { ...baseSnapshot().http, blockedPhp403Ratio: 1 } }),
      [{ metric: "http.blockedPhp403Ratio", direction: "eq", targetValue: 1, minDelta: 0.5 }],
    );
    expect(eqSmallDelta.verdict).toBe("inconclusive");

    const brokenBaseline = evaluateExperiment(
      baseSnapshot({ cluster: null, probeErrors: ["cluster:ssh failed"] }),
      baseSnapshot(),
      [{ metric: "http.publicOkRatio", direction: "up", targetValue: 1 }],
    );
    expect(brokenBaseline.verdict).toBe("inconclusive");
  });

  test("defers judgment on probe errors, Argo Progressing, or unapplied revision", () => {
    const staleBefore = baseSnapshot({
      cluster: baseCluster({ cron: { ...baseCluster().cron, feedsStaleCount: 1 } }),
    });
    const staleCriterion = [
      { metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 },
    ] as const;

    // Sanity check: healthy stale 1 -> 0 verifies, so every deferral below is caused by the gate itself.
    expect(evaluateExperiment(staleBefore, baseSnapshot(), staleCriterion).verdict).toBe(
      "verified",
    );

    const failedProbe = evaluateExperiment(
      staleBefore,
      baseSnapshot({ cluster: null, probeErrors: ["cluster:ssh timeout"] }),
      staleCriterion,
    );
    expect(failedProbe.verdict).toBe("inconclusive");

    const progressing = evaluateExperiment(
      staleBefore,
      baseSnapshot({ cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }) }),
      staleCriterion,
    );
    expect(progressing.verdict).toBe("inconclusive");
    expect(progressing.reasons.some((r) => r.includes("Progressing/Running"))).toBe(true);

    const wrongRev = evaluateExperiment(staleBefore, baseSnapshot(), staleCriterion, {
      expectedRevision: "deadbeef1234",
    });
    expect(wrongRev.verdict).toBe("inconclusive");

    const missingWpLogs = evaluateExperiment(
      staleBefore,
      baseSnapshot({ cluster: baseCluster({ origin5xx30m: null }) }),
      staleCriterion,
    );
    expect(missingWpLogs.verdict).toBe("inconclusive");
    expect(missingWpLogs.reasons.some((r) => r.includes("수집 불완전"))).toBe(true);

    const missingBaselineWpLogs = evaluateExperiment(
      baseSnapshot({
        cluster: baseCluster({
          origin5xx30m: null,
          cron: { ...baseCluster().cron, feedsStaleCount: 1 },
        }),
      }),
      baseSnapshot(),
      staleCriterion,
    );
    expect(missingBaselineWpLogs.verdict).toBe("inconclusive");
    expect(missingBaselineWpLogs.reasons.some((r) => r.includes("수집 불완전"))).toBe(true);

    const postSyncRunning = evaluateExperiment(
      staleBefore,
      baseSnapshot({
        cluster: baseCluster({
          argoHealth: "Healthy",
          argoSynced: true,
          argoOperationPhase: "Running",
        }),
      }),
      staleCriterion,
    );
    expect(postSyncRunning.verdict).toBe("inconclusive");
    expect(postSyncRunning.reasons.some((r) => r.includes("Progressing/Running"))).toBe(true);

    const stsUpdatingOnly = evaluateExperiment(
      staleBefore,
      baseSnapshot({
        cluster: baseCluster({
          argoHealth: "Healthy",
          argoSynced: true,
          argoOperationPhase: "Succeeded",
          statefulSetUpdating: true,
        }),
      }),
      staleCriterion,
    );
    expect(stsUpdatingOnly.verdict).toBe("inconclusive");
    expect(stsUpdatingOnly.reasons.some((r) => r.includes("Progressing/Running"))).toBe(true);

    // Hard failures MUST return rollback_required even when statefulSetUpdating or op=Running is set.
    const hardFailureCases: readonly [string, Partial<ClusterMetrics>][] = [
      [
        "Healthy + op Failed",
        { argoHealth: "Healthy", argoSynced: true, argoOperationPhase: "Failed" },
      ],
      [
        "Healthy + op Failed + statefulSetUpdating",
        {
          argoHealth: "Healthy",
          argoSynced: true,
          argoOperationPhase: "Failed",
          statefulSetUpdating: true,
        },
      ],
      [
        "Healthy + op Error + statefulSetUpdating",
        {
          argoHealth: "Healthy",
          argoSynced: true,
          argoOperationPhase: "Error",
          statefulSetUpdating: true,
        },
      ],
      [
        "Degraded + statefulSetUpdating",
        { argoHealth: "Degraded", alwaysOnPodsReady: 3, statefulSetUpdating: true },
      ],
      [
        "Degraded + op Failed + statefulSetUpdating",
        {
          argoHealth: "Degraded",
          argoOperationPhase: "Failed",
          alwaysOnPodsReady: 3,
          statefulSetUpdating: true,
        },
      ],
      [
        "Missing + op Running",
        { argoHealth: "Missing", argoOperationPhase: "Running", alwaysOnPodsReady: 3 },
      ],
    ];
    for (const [, patch] of hardFailureCases) {
      const res = evaluateExperiment(
        staleBefore,
        baseSnapshot({ cluster: baseCluster(patch) }),
        staleCriterion,
      );
      expect(res.verdict).toBe("rollback_required");
      expect(res.regressions.some((r) => r.includes("Argo CD 비정상"))).toBe(true);
    }

    // Confirmed hard Argo failure MUST still trigger rollback_required when WordPress logs fail
    // (origin5xx30m=null + probeErrors) on a matching revision, while deferring on unapplied revision.
    const crashedWithMissingLogs = baseSnapshot({
      probeErrors: [
        'logs:blog-wordpress-0:Error from server (BadRequest): container "wordpress" in pod "blog-wordpress-0" is waiting to start: CreateContainerConfigError',
      ],
      cluster: baseCluster({
        argoRevision: "db409692db77",
        argoHealth: "Degraded",
        argoOperationPhase: "Failed",
        statefulSetUpdating: true,
        alwaysOnPodsReady: 3,
        origin5xx30m: null,
        logErrors: [
          'logs:blog-wordpress-0:Error from server (BadRequest): container "wordpress" in pod "blog-wordpress-0" is waiting to start: CreateContainerConfigError',
        ],
      }),
    });
    const crashedRollback = evaluateExperiment(
      staleBefore,
      crashedWithMissingLogs,
      staleCriterion,
      {
        expectedRevision: "db409692db77",
      },
    );
    expect(crashedRollback.verdict).toBe("rollback_required");
    expect(crashedRollback.regressions.some((r) => r.includes("Argo CD 비정상"))).toBe(true);
    expect(crashedRollback.regressions.some((r) => r.includes("상시 파드 미준비"))).toBe(true);

    const crashedWrongRev = evaluateExperiment(
      staleBefore,
      crashedWithMissingLogs,
      staleCriterion,
      {
        expectedRevision: "deadbeef1234",
      },
    );
    expect(crashedWrongRev.verdict).toBe("inconclusive");
    expect(crashedWrongRev.reasons.some((r) => r.includes("배포 리비전 미반영"))).toBe(true);
  });

  test("detects per-path HTTP regressions, pod restart jumps, and Degraded Argo", () => {
    const before = baseSnapshot({
      http: {
        ...baseSnapshot().http,
        publicOkRatio: 6 / 7,
        publicPathStatuses: { ...baseSnapshot().http.publicPathStatuses, "/ads.txt": 503 },
      },
    });
    const afterDifferentPathFailed = baseSnapshot({
      http: {
        ...baseSnapshot().http,
        publicOkRatio: 6 / 7,
        publicPathStatuses: { ...baseSnapshot().http.publicPathStatuses, "/": 502 },
      },
      cluster: baseCluster({
        argoHealth: "Degraded",
        podRestartsByName: { ...baseCluster().podRestartsByName, "blog-wordpress-0": 1 },
      }),
    });
    const res = evaluateExperiment(before, afterDifferentPathFailed, [
      { metric: "http.publicOkRatio", direction: "up", targetValue: 1 },
    ]);
    expect(res.verdict).toBe("rollback_required");
    expect(res.regressions.some((r) => r.includes("공개 경로 회귀 /"))).toBe(true);
    expect(res.regressions.some((r) => r.includes("파드 재시작 증가 blog-wordpress-0"))).toBe(true);
  });
});

describe("detectAnomalies and incident cooldown state machine", () => {
  test("reports cluster probe failure independently alongside HTTP degradation", () => {
    const healthy = baseSnapshot();
    expect(detectAnomalies(healthy, healthy)).toEqual([]);

    const unreachable = baseSnapshot({
      cluster: null,
      probeErrors: ["cluster:ssh failed"],
      http: {
        ...baseSnapshot().http,
        publicOkRatio: 0,
        publicPathStatuses: { "/": null },
      },
    });
    const anomalies = detectAnomalies(unreachable, healthy);
    expect(anomalies.map((a) => `${a.key}:${a.severity}`)).toEqual([
      "probe:cluster-unreachable:critical",
      "http:public-degraded:critical",
    ]);
  });

  test("handles 6h cooldown, 2h quiet reopen, warning->critical escalation, non-notifying runs, and backwards clock skew", () => {
    const t0 = Date.parse("2026-12-06T00:00:00.000Z");
    const partialHttp = [
      {
        key: "http:public-degraded",
        severity: "warning" as const,
        summary: "partial",
        evidence: "6/7",
      },
    ];
    const totalHttp = [
      {
        key: "http:public-degraded",
        severity: "critical" as const,
        summary: "total",
        evidence: "0/7",
      },
    ];

    const dryObserve = shouldTriggerIncident(partialHttp, { entries: {} }, t0, {
      recordNotifications: false,
    });
    expect(dryObserve.trigger).toHaveLength(1);
    expect(dryObserve.nextState.entries["http:public-degraded"]?.lastNotifiedAt).toBeNull();

    const firstRealNotify = shouldTriggerIncident(partialHttp, dryObserve.nextState, t0 + 60_000, {
      recordNotifications: true,
    });
    expect(firstRealNotify.trigger).toHaveLength(1);
    expect(firstRealNotify.nextState.entries["http:public-degraded"]?.lastNotifiedAt).toBe(
      t0 + 60_000,
    );

    const suppressed = shouldTriggerIncident(partialHttp, firstRealNotify.nextState, t0 + HOUR_MS);
    expect(suppressed.trigger).toHaveLength(0);

    const escalated = shouldTriggerIncident(totalHttp, suppressed.nextState, t0 + 90 * 60_000);
    expect(escalated.trigger).toHaveLength(1);

    const resolved = shouldTriggerIncident([], firstRealNotify.nextState, t0 + HOUR_MS);
    expect(resolved.nextState.entries["http:public-degraded"]?.resolvedAt).toBe(t0 + HOUR_MS);

    const shortFlap = shouldTriggerIncident(partialHttp, resolved.nextState, t0 + 2 * HOUR_MS);
    expect(shortFlap.trigger).toHaveLength(0);

    const reopened = shouldTriggerIncident(
      partialHttp,
      resolved.nextState,
      t0 + HOUR_MS + INCIDENT_REOPEN_QUIET_MS,
    );
    expect(reopened.trigger).toHaveLength(1);

    const afterCooldown = shouldTriggerIncident(
      partialHttp,
      firstRealNotify.nextState,
      t0 + 60_000 + INCIDENT_COOLDOWN_MS,
    );
    expect(afterCooldown.trigger).toHaveLength(1);

    const clockBackward = shouldTriggerIncident(partialHttp, firstRealNotify.nextState, t0);
    expect(clockBackward.trigger).toHaveLength(1);

    const pruned = shouldTriggerIncident(
      [],
      firstRealNotify.nextState,
      t0 + 60_000 + INCIDENT_RETENTION_MS + 1000,
    );
    expect(Object.keys(pruned.nextState.entries)).toEqual([]);
  });

  test("debounces transient partial cron:feeds-failed warnings across distinct jobs while alerting immediately on widespread or fatal failures", () => {
    const t0 = Date.parse("2026-12-06T17:15:00.000Z");
    const pollMs = 15 * 60_000;
    const feedSnap = (feedsJobName: string, feedsFailedCount: number, feedsLatestFailed = false) =>
      baseSnapshot({
        cluster: baseCluster({
          cron: {
            ...baseCluster().cron,
            feedsJobName,
            feedsFailedCount,
            feedsLatestFailed,
          },
        }),
      });

    // 1. Single transient 1-of-38 failure is detected as warning with observationId but suppressed.
    const a1 = detectAnomalies(feedSnap("blog-feeds-29942955", 1));
    expect(a1).toHaveLength(1);
    expect(a1[0]).toMatchObject({
      key: "cron:feeds-failed",
      severity: "warning",
      observationId: "blog-feeds-29942955",
    });
    const step1 = shouldTriggerIncident(a1, { entries: {} }, t0);
    expect(step1.trigger).toEqual([]);
    expect(step1.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(1);
    expect(step1.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBeNull();

    // 2. Repeated polls seeing the exact same CronJob do not advance consecutive count.
    const sameJob = shouldTriggerIncident(a1, step1.nextState, t0 + 60_000);
    expect(sameJob.trigger).toEqual([]);
    expect(sameJob.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(1);

    // 3. Recovery resets consecutive streak so intermittent 1-poll glitches never trigger.
    const recovered = shouldTriggerIncident([], sameJob.nextState, t0 + pollMs);
    expect(recovered.nextState.entries["cron:feeds-failed"]?.resolvedAt).toBe(t0 + pollMs);
    expect(recovered.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(0);

    const laterBlip = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29942985", 1)),
      recovered.nextState,
      t0 + 2 * pollMs,
    );
    expect(laterBlip.trigger).toEqual([]);
    expect(laterBlip.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(1);

    // 4. Three consecutive distinct failing jobs confirm a sustained outage and trigger once.
    const s2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943000", 1)),
      laterBlip.nextState,
      t0 + 3 * pollMs,
    );
    expect(s2.trigger).toEqual([]);
    expect(s2.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(2);

    const s3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943015", 1)),
      s2.nextState,
      t0 + 4 * pollMs,
    );
    expect(s3.trigger).toHaveLength(1);
    expect(s3.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(SUSTAINED_WARNING_POLLS);
    expect(s3.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBe(t0 + 4 * pollMs);

    // 5. 4th consecutive job stays suppressed during 6h cooldown.
    const s4 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943030", 1)),
      s3.nextState,
      t0 + 5 * pollMs,
    );
    expect(s4.trigger).toEqual([]);

    // 6. After 2h+ quiet reopen (still < 6h since last notify), a single blip stays quiet,
    //    while 3 consecutive distinct failing jobs re-trigger on the 3rd job.
    const resolvedAfterNotify = shouldTriggerIncident([], s4.nextState, t0 + 6 * pollMs);
    const reopenTime = t0 + 6 * pollMs + INCIDENT_REOPEN_QUIET_MS;
    const r1 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943120", 1)),
      resolvedAfterNotify.nextState,
      reopenTime,
    );
    expect(r1.trigger).toEqual([]);
    const r2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943135", 1)),
      r1.nextState,
      reopenTime + pollMs,
    );
    expect(r2.trigger).toEqual([]);
    const r3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943150", 1)),
      r2.nextState,
      reopenTime + 2 * pollMs,
    );
    expect(r3.trigger).toHaveLength(1);
    expect(r3.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBe(reopenTime + 2 * pollMs);

    // 7. Widespread failure (>=5 feeds) or job crash is critical and alerts immediately,
    //    including escalating an unconfirmed warning immediately.
    const widespread = detectAnomalies(
      feedSnap("blog-feeds-29943200", WIDESPREAD_FEED_FAILURE_THRESHOLD),
    );
    expect(widespread[0]?.severity).toBe("critical");
    const escalatedFromPending = shouldTriggerIncident(widespread, step1.nextState, t0 + pollMs);
    expect(escalatedFromPending.trigger).toHaveLength(1);

    const jobCrashed = detectAnomalies(feedSnap("blog-feeds-29943215", 0, true));
    expect(jobCrashed[0]?.severity).toBe("critical");
    const immediateCrash = shouldTriggerIncident(jobCrashed, { entries: {} }, t0);
    expect(immediateCrash.trigger).toHaveLength(1);

    // 8. Short flap (< 2h quiet) after notification resets consecutive streak and stays
    //    suppressed inside the 6h cooldown even after 3 consecutive failing jobs.
    const shortResolved = shouldTriggerIncident([], s4.nextState, t0 + 6 * pollMs);
    let flapState = shortResolved.nextState;
    for (const [idx, job] of [
      "blog-feeds-29943060",
      "blog-feeds-29943075",
      "blog-feeds-29943090",
    ].entries()) {
      const step = shouldTriggerIncident(
        detectAnomalies(feedSnap(job, 1)),
        flapState,
        t0 + (7 + idx) * pollMs,
      );
      expect(step.trigger).toEqual([]);
      flapState = step.nextState;
    }

    // 9. Unidentifiable partial warning (legacy snapshot without feedsJobName) never triggers
    //    even if replayed 3 times, while critical without feedsJobName still alerts immediately.
    const unidentifiableSnap = baseSnapshot({
      cluster: baseCluster({ cron: { ...baseCluster().cron, feedsFailedCount: 1 } }),
    });
    let legacySnapState = { entries: {} } as ReturnType<typeof shouldTriggerIncident>["nextState"];
    for (let i = 0; i < SUSTAINED_WARNING_POLLS + 1; i++) {
      const step = shouldTriggerIncident(
        detectAnomalies(unidentifiableSnap),
        legacySnapState,
        t0 + i * pollMs,
      );
      expect(step.trigger).toEqual([]);
      expect(step.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(0);
      legacySnapState = step.nextState;
    }
    const criticalWithoutJob = detectAnomalies(
      baseSnapshot({
        cluster: baseCluster({
          cron: { ...baseCluster().cron, feedsFailedCount: WIDESPREAD_FEED_FAILURE_THRESHOLD },
        }),
      }),
    );
    expect(shouldTriggerIncident(criticalWithoutJob, { entries: {} }, t0).trigger).toHaveLength(1);

    // 10. Legacy incidents.json entry (no consecutive/lastObservationId/lastNotifiedSeverity)
    //     does NOT inherit count as consecutive; requires 3 distinct post-upgrade jobs.
    const legacyDir = makeTempDir();
    writeFileSync(
      join(legacyDir, "incidents.json"),
      JSON.stringify({
        entries: {
          "cron:feeds-failed": {
            key: "cron:feeds-failed",
            severity: "warning",
            summary: "blog-feeds 수집 실패 감지",
            evidence: "latestFailed=false, failedCount=1",
            firstSeenAt: t0 - pollMs,
            lastSeenAt: t0 - pollMs,
            lastNotifiedAt: null,
            resolvedAt: null,
            count: 2,
          },
        },
      }),
      "utf8",
    );
    const loadedLegacy = loadIncidentState(legacyDir);
    const afterLegacy1 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943300", 1)),
      loadedLegacy,
      t0,
    );
    expect(afterLegacy1.trigger).toEqual([]);
    expect(afterLegacy1.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(1);
    const afterLegacy2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943315", 1)),
      afterLegacy1.nextState,
      t0 + pollMs,
    );
    expect(afterLegacy2.trigger).toEqual([]);
    const afterLegacy3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943330", 1)),
      afterLegacy2.nextState,
      t0 + 2 * pollMs,
    );
    expect(afterLegacy3.trigger).toHaveLength(1);

    // 11. Non-notifying escalation does not swallow the next real critical notification,
    //     and critical -> warning -> critical stays within cooldown once critical was notified.
    const dryEscalate = shouldTriggerIncident(widespread, s3.nextState, t0 + 5 * pollMs, {
      recordNotifications: false,
    });
    expect(dryEscalate.trigger).toHaveLength(1);
    expect(dryEscalate.nextState.entries["cron:feeds-failed"]?.lastNotifiedSeverity).toBe(
      "warning",
    );
    const realEscalate = shouldTriggerIncident(widespread, dryEscalate.nextState, t0 + 6 * pollMs, {
      recordNotifications: true,
    });
    expect(realEscalate.trigger).toHaveLength(1);
    expect(realEscalate.nextState.entries["cron:feeds-failed"]?.lastNotifiedSeverity).toBe(
      "critical",
    );
    const downgradeToWarn = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943230", 1)),
      realEscalate.nextState,
      t0 + 7 * pollMs,
    );
    expect(downgradeToWarn.trigger).toEqual([]);
    const backToCriticalInCooldown = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943245", WIDESPREAD_FEED_FAILURE_THRESHOLD)),
      downgradeToWarn.nextState,
      t0 + 8 * pollMs,
    );
    expect(backToCriticalInCooldown.trigger).toEqual([]);

    // 12. Non-notifying runs up to poll 3 still notify when the real notifying poll sees job 3.
    const d1 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943400", 1)),
      { entries: {} },
      t0,
      {
        recordNotifications: false,
      },
    );
    const d2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943415", 1)),
      d1.nextState,
      t0 + pollMs,
      { recordNotifications: false },
    );
    const d3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943430", 1)),
      d2.nextState,
      t0 + 2 * pollMs,
      { recordNotifications: false },
    );
    expect(d3.trigger).toHaveLength(1);
    expect(d3.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBeNull();
    const realNotifySameJob3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943430", 1)),
      d3.nextState,
      t0 + 2 * pollMs + 30_000,
      { recordNotifications: true },
    );
    expect(realNotifySameJob3.trigger).toHaveLength(1);
    expect(realNotifySameJob3.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBe(
      t0 + 2 * pollMs + 30_000,
    );

    // 13. Backward clock skew re-notifies once and re-establishes cooldown immediately
    //     (firstSeenAt clamps so lastNotifiedAt < episodeStart does not re-fire every poll).
    const skewed1 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943500", 1)),
      s3.nextState,
      t0 - HOUR_MS,
    );
    expect(skewed1.trigger).toHaveLength(1);
    expect(skewed1.nextState.entries["cron:feeds-failed"]?.firstSeenAt).toBe(t0 - HOUR_MS);
    expect(skewed1.nextState.entries["cron:feeds-failed"]?.lastNotifiedAt).toBe(t0 - HOUR_MS);
    const skewed2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943515", 1)),
      skewed1.nextState,
      t0 - HOUR_MS + pollMs,
    );
    expect(skewed2.trigger).toEqual([]);
    const skewed3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943530", 1)),
      skewed2.nextState,
      t0 - HOUR_MS + 2 * pollMs,
    );
    expect(skewed3.trigger).toEqual([]);

    // 14. Alternating replay of only 2 distinct jobs (A -> B -> A) stays at 2 distinct jobs
    //     and does not falsely trigger on the 3rd observation.
    const aba1 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943600", 1)),
      { entries: {} },
      t0,
    );
    const aba2 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943615", 1)),
      aba1.nextState,
      t0 + pollMs,
    );
    const aba3 = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943600", 1)),
      aba2.nextState,
      t0 + 2 * pollMs,
    );
    expect(aba3.trigger).toEqual([]);
    expect(aba3.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(2);

    // 15. Unnamed critical replays with recordNotifications: false do NOT advance distinct
    //     job count for a subsequent named partial warning.
    const unnamedCrit1 = shouldTriggerIncident(criticalWithoutJob, { entries: {} }, t0, {
      recordNotifications: false,
    });
    const unnamedCrit2 = shouldTriggerIncident(
      criticalWithoutJob,
      unnamedCrit1.nextState,
      t0 + pollMs,
      { recordNotifications: false },
    );
    const namedWarnAfterCrit = shouldTriggerIncident(
      detectAnomalies(feedSnap("blog-feeds-29943700", 1)),
      unnamedCrit2.nextState,
      t0 + 2 * pollMs,
      { recordNotifications: true },
    );
    expect(namedWarnAfterCrit.trigger).toEqual([]);
    expect(namedWarnAfterCrit.nextState.entries["cron:feeds-failed"]?.consecutive).toBe(1);

    // 16. Legacy upgrade migration: when lastNotifiedSeverity is absent and lastSeenAt > lastNotifiedAt
    //     (a pre-upgrade non-notifying run overwrote severity to critical), the first post-upgrade
    //     notifying critical observation fires once and then enters cooldown.
    const legacyUncertainState = {
      entries: {
        "http:public-degraded": {
          key: "http:public-degraded",
          severity: "critical" as const,
          summary: "total",
          evidence: "0/7",
          firstSeenAt: t0,
          lastSeenAt: t0 + 10 * 60_000,
          lastNotifiedAt: t0,
          resolvedAt: null,
          count: 2,
        },
      },
    };
    const critHttp = [
      {
        key: "http:public-degraded",
        severity: "critical" as const,
        summary: "total",
        evidence: "0/7",
      },
    ];
    const upgradedFirstCrit = shouldTriggerIncident(critHttp, legacyUncertainState, t0 + pollMs, {
      recordNotifications: true,
    });
    expect(upgradedFirstCrit.trigger).toHaveLength(1);
    expect(upgradedFirstCrit.nextState.entries["http:public-degraded"]?.lastNotifiedSeverity).toBe(
      "critical",
    );
    const upgradedSecondCrit = shouldTriggerIncident(
      critHttp,
      upgradedFirstCrit.nextState,
      t0 + 2 * pollMs,
      { recordNotifications: true },
    );
    expect(upgradedSecondCrit.trigger).toEqual([]);
  });

  test("suppresses single-poll rollout turbulence while alerting on stuck rollouts, real outages, and genuine PHP exposures", () => {
    const t0 = Date.parse("2026-12-08T08:51:34.000Z");
    const pollMs = 15 * 60_000;

    const makeRolloutSnap = (
      capturedAt: string,
      overrides: {
        readonly argoRevision?: string;
        readonly argoOperationStartedAt?: string;
        readonly wordpressPodUid?: string;
      } = {},
    ) =>
      baseSnapshot({
        capturedAt,
        probeErrors: [
          'logs:blog-wordpress-0:Error from server (BadRequest): container "wordpress" in pod "blog-wordpress-0" is waiting to start: PodInitializing',
        ],
        cluster: baseCluster({
          argoRevision: overrides.argoRevision ?? "db409692db77",
          argoSynced: true,
          argoHealth: "Progressing",
          argoOperationPhase: "Running",
          argoOperationStartedAt: overrides.argoOperationStartedAt ?? "2026-12-08T08:51:13Z",
          statefulSetUpdating: true,
          alwaysOnPodsReady: 3,
          wordpressPodUid: overrides.wordpressPodUid ?? "uid-wp-new",
          wordpressPodAgeSeconds: 17,
          origin5xx30m: null,
          logErrors: [
            'logs:blog-wordpress-0:Error from server (BadRequest): container "wordpress" in pod "blog-wordpress-0" is waiting to start: PodInitializing',
          ],
        }),
        http: {
          publicOkRatio: 3 / 7,
          maxLatencyMs: 6000,
          blockedPhp403Ratio: 0,
          publicPathStatuses: {
            "/": 502,
            "/housing-subscription-schedule/": 200,
            "/housing-subscription-score/": 502,
            "/loan-calculator/": 502,
            "/ads.txt": 200,
            "/wp-sitemap.xml": 200,
            "/wp-login.php": null,
          },
          blockedPhpStatuses: {
            "/wp-settings.php": 502,
            "/wp-config-sample.php": 502,
            "/wp-config.php": 502,
            "/wp-load.php": 502,
            "/wp-blog-header.php": 502,
          },
        },
      });

    // 1. Exact reproduction of 17:51 rollout overlap: WordPress pod initializing during Argo sync,
    //    origin logs unavailable (origin5xx30m=null), public/blocked PHP returning 502/null.
    const rolloutSnap1 = makeRolloutSnap("2026-12-08T08:51:34.000Z");
    const rolloutAnomalies1 = detectAnomalies(rolloutSnap1, baseSnapshot());
    expect(rolloutAnomalies1.map((a) => `${a.key}:${String(a.duringRollout)}`)).toEqual([
      "argo:rollout-stuck:true",
      "pods:not-ready:true",
      "probe:origin-logs-unavailable:true",
      "http:public-degraded:true",
    ]);
    expect(
      rolloutAnomalies1.every((a) => a.rolloutId === "db409692db77@2026-12-08T08:51:13Z"),
    ).toBe(true);
    expect(rolloutAnomalies1.some((a) => a.key === "http:internal-php-exposed")).toBe(false);
    expect(rolloutAnomalies1.some((a) => a.key === "http:internal-php-unverified")).toBe(false);
    expect(rolloutAnomalies1.some((a) => a.key === "probe:cluster-unreachable")).toBe(false);

    const poll1 = shouldTriggerIncident(rolloutAnomalies1, { entries: {} }, t0);
    expect(poll1.trigger).toEqual([]);
    expect(poll1.nextState.entries["http:public-degraded"]?.consecutive).toBe(1);
    expect(poll1.nextState.entries["http:public-degraded"]?.lastNotifiedAt).toBeNull();

    // 2. Replaying the exact same snapshot file after ROLLOUT_GRACE_MS never falsely confirms,
    //    and two snapshots captured 1s apart processed 3m apart also stay quiet (span uses capturedAt).
    const replayedSameSnap = shouldTriggerIncident(
      rolloutAnomalies1,
      poll1.nextState,
      t0 + ROLLOUT_GRACE_MS + 60_000,
    );
    expect(replayedSameSnap.trigger).toEqual([]);
    expect(replayedSameSnap.nextState.entries["http:public-degraded"]?.consecutive).toBe(1);

    const oneSecLaterSnap = makeRolloutSnap(new Date(t0 + 1_000).toISOString());
    const processed3mLater = shouldTriggerIncident(
      detectAnomalies(oneSecLaterSnap, baseSnapshot()),
      poll1.nextState,
      t0 + 3 * 60_000,
    );
    expect(processed3mLater.trigger).toEqual([]);

    const rolloutSnapBeforeGrace = makeRolloutSnap(
      new Date(t0 + ROLLOUT_GRACE_MS - 1).toISOString(),
    );
    const justBeforeGrace = shouldTriggerIncident(
      detectAnomalies(rolloutSnapBeforeGrace, baseSnapshot()),
      poll1.nextState,
      t0 + ROLLOUT_GRACE_MS - 1,
    );
    expect(justBeforeGrace.trigger).toEqual([]);

    // Replaying that sub-grace snapshot later (even multiple times) must not confirm either.
    const replaySubGrace1 = shouldTriggerIncident(
      detectAnomalies(rolloutSnapBeforeGrace, baseSnapshot()),
      justBeforeGrace.nextState,
      t0 + ROLLOUT_GRACE_MS + 60_000,
    );
    expect(replaySubGrace1.trigger).toEqual([]);
    const replaySubGrace2 = shouldTriggerIncident(
      detectAnomalies(rolloutSnapBeforeGrace, baseSnapshot()),
      replaySubGrace1.nextState,
      t0 + ROLLOUT_GRACE_MS + 120_000,
    );
    expect(replaySubGrace2.trigger).toEqual([]);

    // 3. Exact ROLLOUT_GRACE_MS boundary with a fresh observation of the same rollout fires critical!
    const rolloutSnapAtGrace = makeRolloutSnap(new Date(t0 + ROLLOUT_GRACE_MS).toISOString());
    const atExactGrace = shouldTriggerIncident(
      detectAnomalies(rolloutSnapAtGrace, baseSnapshot()),
      poll1.nextState,
      t0 + ROLLOUT_GRACE_MS,
    );
    expect(atExactGrace.trigger.map((a) => a.key)).toEqual([
      "argo:rollout-stuck",
      "pods:not-ready",
      "probe:origin-logs-unavailable",
      "http:public-degraded",
    ]);
    expect(
      atExactGrace.nextState.entries["http:public-degraded"]?.consecutive,
    ).toBeGreaterThanOrEqual(ROLLOUT_CONFIRM_POLLS);

    // 4. Two DIFFERENT short rollouts 15m apart (different revision/op) reset streak -> no false alert.
    const differentDeploySnap = makeRolloutSnap(new Date(t0 + pollMs).toISOString(), {
      argoRevision: "eeeeeeee1111",
      argoOperationStartedAt: "2026-12-08T09:06:10Z",
      wordpressPodUid: "uid-wp-second",
    });
    const differentDeployAnomalies = detectAnomalies(differentDeploySnap, rolloutSnap1);
    const differentDeployStep = shouldTriggerIncident(
      differentDeployAnomalies,
      poll1.nextState,
      t0 + pollMs,
    );
    expect(differentDeployStep.trigger).toEqual([]);
    expect(differentDeployStep.nextState.entries["argo:rollout-stuck"]?.rolloutId).toBe(
      "eeeeeeee1111@2026-12-08T09:06:10Z",
    );
    expect(differentDeployStep.nextState.entries["argo:rollout-stuck"]?.consecutive).toBe(1);

    // rolloutId falls back cleanly to wordpressPodUid (or "pending") when argoOperationStartedAt is absent.
    const noStartedAtSnap = baseSnapshot({
      capturedAt: new Date(t0).toISOString(),
      cluster: baseCluster({
        argoRevision: "abcd1234",
        argoHealth: "Progressing",
        wordpressPodUid: "uid-fallback",
      }),
    });
    expect(detectAnomalies(noStartedAtSnap)[0]?.rolloutId).toBe("abcd1234@uid-fallback");
    const pendingUidSnap = baseSnapshot({
      capturedAt: new Date(t0).toISOString(),
      cluster: baseCluster({
        argoRevision: "abcd1234",
        argoHealth: "Progressing",
        wordpressPodUid: "",
      }),
    });
    expect(detectAnomalies(pendingUidSnap)[0]?.rolloutId).toBe("abcd1234@pending");

    // 5. Recovery on the next 15m poll resolves cleanly (clearing rolloutId), and a subsequent rollout
    //    30m later resets streakStartedAt so a rapid rerun does not confirm via the earlier firstSeenAt.
    const recovered = shouldTriggerIncident([], justBeforeGrace.nextState, t0 + pollMs);
    expect(recovered.trigger).toEqual([]);
    expect(recovered.nextState.entries["http:public-degraded"]?.resolvedAt).toBe(t0 + pollMs);
    expect(recovered.nextState.entries["http:public-degraded"]?.rolloutId).toBeNull();
    expect(recovered.nextState.entries["argo:rollout-stuck"]?.rolloutId).toBeNull();
    const secondRollout1 = shouldTriggerIncident(
      detectAnomalies(makeRolloutSnap(new Date(t0 + 3 * pollMs).toISOString()), baseSnapshot()),
      recovered.nextState,
      t0 + 3 * pollMs,
    );
    expect(secondRollout1.trigger).toEqual([]);
    const secondRolloutRapid = shouldTriggerIncident(
      detectAnomalies(
        makeRolloutSnap(new Date(t0 + 3 * pollMs + 10_000).toISOString()),
        baseSnapshot(),
      ),
      secondRollout1.nextState,
      t0 + 3 * pollMs + 10_000,
    );
    expect(secondRolloutRapid.trigger).toEqual([]);

    // 6. PostSync hook (Healthy + Synced) running/failed/error handling:
    //    - Running alone debounces Poll 1 and fires argo:rollout-stuck on Poll 2 if stuck.
    //    - Transitioning from alerted Running -> Failed 1m later STILL fires argo:unhealthy immediately!
    //    - Standalone Failed / Error alerts argo:unhealthy immediately on Poll 1.
    const postSyncRunningSnap1 = baseSnapshot({
      capturedAt: new Date(t0).toISOString(),
      cluster: baseCluster({
        argoHealth: "Healthy",
        argoSynced: true,
        argoOperationPhase: "Running",
        argoOperationStartedAt: "2026-12-08T08:51:13Z",
      }),
    });
    const postSyncRunningA1 = detectAnomalies(postSyncRunningSnap1, baseSnapshot());
    expect(postSyncRunningA1.map((a) => `${a.key}:${String(a.duringRollout)}`)).toEqual([
      "argo:rollout-stuck:true",
    ]);
    const ps1 = shouldTriggerIncident(postSyncRunningA1, { entries: {} }, t0);
    expect(ps1.trigger).toEqual([]);
    const postSyncRunningSnap2 = baseSnapshot({
      capturedAt: new Date(t0 + pollMs).toISOString(),
      cluster: postSyncRunningSnap1.cluster,
    });
    const ps2 = shouldTriggerIncident(
      detectAnomalies(postSyncRunningSnap2, postSyncRunningSnap1),
      ps1.nextState,
      t0 + pollMs,
    );
    expect(ps2.trigger.map((a) => a.key)).toEqual(["argo:rollout-stuck"]);

    const postSyncTurnedFailed = baseSnapshot({
      capturedAt: new Date(t0 + pollMs + 60_000).toISOString(),
      cluster: baseCluster({
        argoHealth: "Healthy",
        argoSynced: true,
        argoOperationPhase: "Failed",
        argoOperationStartedAt: "2026-12-08T08:51:13Z",
      }),
    });
    const psFailedAfterStuck = shouldTriggerIncident(
      detectAnomalies(postSyncTurnedFailed, postSyncRunningSnap2),
      ps2.nextState,
      t0 + pollMs + 60_000,
    );
    expect(psFailedAfterStuck.trigger.map((a) => a.key)).toEqual(["argo:unhealthy"]);
    expect(psFailedAfterStuck.nextState.entries["argo:rollout-stuck"]?.resolvedAt).toBe(
      t0 + pollMs + 60_000,
    );

    for (const phase of ["Failed", "Error"] as const) {
      const opFailedSnap = baseSnapshot({
        cluster: baseCluster({
          argoHealth: "Healthy",
          argoSynced: true,
          argoOperationPhase: phase,
        }),
      });
      const opFailedAnomalies = detectAnomalies(opFailedSnap, baseSnapshot());
      expect(opFailedAnomalies.map((a) => a.key)).toEqual(["argo:unhealthy"]);
      expect(opFailedAnomalies[0]?.duringRollout).toBeUndefined();
      expect(shouldTriggerIncident(opFailedAnomalies, { entries: {} }, t0).trigger).toHaveLength(1);
    }

    // Standalone statefulSetUpdating=true (Argo Healthy+Succeeded) marks rollout; Missing+Running does NOT.
    const stsOnlyUpdatingSnap = baseSnapshot({
      capturedAt: new Date(t0).toISOString(),
      cluster: baseCluster({
        argoHealth: "Healthy",
        argoSynced: true,
        argoOperationPhase: "Succeeded",
        statefulSetUpdating: true,
        alwaysOnPodsReady: 3,
      }),
    });
    expect(detectAnomalies(stsOnlyUpdatingSnap)).toMatchObject([
      { key: "pods:not-ready", duringRollout: true },
    ]);

    const missingDuringRunningSnap = baseSnapshot({
      capturedAt: new Date(t0).toISOString(),
      cluster: baseCluster({
        argoHealth: "Missing",
        argoOperationPhase: "Running",
        alwaysOnPodsReady: 3,
      }),
    });
    const missingAnomalies = detectAnomalies(missingDuringRunningSnap);
    expect(missingAnomalies.map((a) => a.key)).toEqual(["argo:unhealthy", "pods:not-ready"]);
    expect(missingAnomalies.every((a) => a.duringRollout === undefined)).toBe(true);

    // 7. Permanent WordPress log access failure in steady state (e.g. RBAC Forbidden) alerts immediately!
    const steadyLogsBroken = baseSnapshot({
      probeErrors: ["logs:blog-wordpress-0:Error from server (Forbidden): pods is forbidden"],
      cluster: baseCluster({
        origin5xx30m: null,
        logErrors: ["logs:blog-wordpress-0:Error from server (Forbidden): pods is forbidden"],
      }),
    });
    const steadyLogsAnomalies = detectAnomalies(steadyLogsBroken, baseSnapshot());
    expect(steadyLogsAnomalies).toHaveLength(1);
    expect(steadyLogsAnomalies[0]).toMatchObject({
      key: "probe:origin-logs-unavailable",
      severity: "warning",
    });
    expect(steadyLogsAnomalies[0]?.duringRollout).toBeUndefined();
    expect(shouldTriggerIncident(steadyLogsAnomalies, { entries: {} }, t0).trigger).toHaveLength(1);

    // 8. Rollout ending in Degraded (even 30s later) alerts immediately.
    const degradedSnap = baseSnapshot({
      cluster: baseCluster({
        argoHealth: "Degraded",
        argoOperationPhase: "Running",
        alwaysOnPodsReady: 3,
      }),
      http: rolloutSnap1.http,
    });
    const degradedAnomalies = detectAnomalies(degradedSnap, baseSnapshot());
    expect(degradedAnomalies.every((a) => a.duringRollout !== true)).toBe(true);
    const degradedAlert = shouldTriggerIncident(degradedAnomalies, poll1.nextState, t0 + 30_000);
    expect(degradedAlert.trigger.map((a) => a.key)).toEqual([
      "argo:unhealthy",
      "pods:not-ready",
      "http:public-degraded",
    ]);

    // 9. Recent WordPress pod swap overlap requires ALL safety guards including podCreatedAt inside
    //    [argoOperationStartedAt, argoOperationFinishedAt].
    const swapHttp = {
      ...baseSnapshot().http,
      publicOkRatio: 5 / 7,
      publicPathStatuses: {
        ...baseSnapshot().http.publicPathStatuses,
        "/": 502,
        "/wp-login.php": 530,
      },
    };
    const validSwapCluster: Partial<ClusterMetrics> = {
      argoHealth: "Healthy",
      argoSynced: true,
      argoOperationPhase: "Succeeded",
      argoOperationStartedAt: "2026-12-08T08:51:13Z",
      argoOperationFinishedAt: "2026-12-08T08:51:48Z",
      argoOperationFinishedAgeSeconds: WORDPRESS_ROLLOUT_OVERLAP_SEC - 1,
      wordpressPodUid: "uid-wp-new",
      wordpressPodCreatedAt: "2026-12-08T08:51:17Z",
      wordpressPodAgeSeconds: WORDPRESS_ROLLOUT_OVERLAP_SEC - 1,
    };
    const validRecentSwap = baseSnapshot({
      cluster: baseCluster(validSwapCluster),
      http: swapHttp,
    });
    const swapAnomalies = detectAnomalies(validRecentSwap, baseSnapshot());
    expect(swapAnomalies).toHaveLength(1);
    expect(swapAnomalies[0]?.duringRollout).toBe(true);
    expect(shouldTriggerIncident(swapAnomalies, { entries: {} }, t0).trigger).toEqual([]);

    // Every single guard violation must immediately alert (not treated as rollout swap):
    const nonSwapCases: readonly [string, Partial<ClusterMetrics>][] = [
      [
        "unplanned node eviction (old Argo op)",
        {
          ...validSwapCluster,
          argoOperationFinishedAgeSeconds: WORDPRESS_ROLLOUT_OVERLAP_SEC,
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "pod created AFTER sync finished (post-sync eviction)",
        {
          ...validSwapCluster,
          argoOperationStartedAt: "2026-12-08T08:51:00Z",
          argoOperationFinishedAt: "2026-12-08T08:51:30Z",
          argoOperationFinishedAgeSeconds: 60,
          wordpressPodCreatedAt: "2026-12-08T08:52:15Z",
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "pod created BEFORE sync started",
        {
          ...validSwapCluster,
          argoOperationStartedAt: "2026-12-08T08:51:30Z",
          argoOperationFinishedAt: "2026-12-08T08:51:48Z",
          wordpressPodCreatedAt: "2026-12-08T08:51:10Z",
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "pod age at exact boundary",
        {
          ...validSwapCluster,
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: WORDPRESS_ROLLOUT_OVERLAP_SEC,
        },
      ],
      [
        "container restart > 0",
        {
          ...validSwapCluster,
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
          podRestartsByName: { ...baseCluster().podRestartsByName, "blog-wordpress-0": 1 },
        },
      ],
      [
        "out of sync",
        {
          ...validSwapCluster,
          argoSynced: false,
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "pod not ready",
        {
          ...validSwapCluster,
          alwaysOnPodsReady: 3,
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "argoHealth Unknown",
        {
          ...validSwapCluster,
          argoHealth: "Unknown",
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "argoHealth Suspended",
        {
          ...validSwapCluster,
          argoHealth: "Suspended",
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
        },
      ],
      [
        "argoOperationPhase null",
        {
          ...validSwapCluster,
          argoOperationPhase: null,
          argoOperationFinishedAgeSeconds: 15,
          wordpressPodAgeSeconds: 15,
        },
      ],
    ];
    for (const [, clusterPatch] of nonSwapCases) {
      const snap = baseSnapshot({
        cluster: baseCluster(clusterPatch),
        http: swapHttp,
      });
      const anomalies = detectAnomalies(snap, baseSnapshot());
      const httpAnomaly = anomalies.find((a) => a.key === "http:public-degraded");
      expect(httpAnomaly?.duringRollout).toBeUndefined();
      expect(
        shouldTriggerIncident(anomalies, { entries: {} }, t0).trigger.some(
          (a) => a.key === "http:public-degraded",
        ),
      ).toBe(true);
    }

    // 10. Status-code classification table: unreachable codes vs origin-response codes,
    //     mixed 502+500 (kills every->some), missingWorkloads with 502-only, and
    //     steady-state blocked-PHP 503-only -> http:internal-php-unverified.
    for (const unreachableStatus of [null, 502, 503, 504, 520, 524, 530] as const) {
      const snap = baseSnapshot({
        cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }),
        http: {
          ...baseSnapshot().http,
          publicOkRatio: 6 / 7,
          blockedPhp403Ratio: 4 / 5,
          publicPathStatuses: { ...baseSnapshot().http.publicPathStatuses, "/": unreachableStatus },
          blockedPhpStatuses: {
            ...baseSnapshot().http.blockedPhpStatuses,
            "/wp-load.php": unreachableStatus,
          },
        },
      });
      const anomalies = detectAnomalies(snap);
      expect(anomalies.find((a) => a.key === "http:public-degraded")?.duringRollout).toBe(true);
      expect(anomalies.some((a) => a.key === "http:internal-php-exposed")).toBe(false);
    }

    for (const originStatus of [200, 404, 500, 501, 505, 519, 531] as const) {
      const snap = baseSnapshot({
        cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }),
        http: {
          ...baseSnapshot().http,
          publicOkRatio: 6 / 7,
          blockedPhp403Ratio: 4 / 5,
          publicPathStatuses: { ...baseSnapshot().http.publicPathStatuses, "/": originStatus },
          blockedPhpStatuses: {
            ...baseSnapshot().http.blockedPhpStatuses,
            "/wp-load.php": originStatus,
          },
        },
      });
      const anomalies = detectAnomalies(snap);
      expect(
        anomalies.find((a) => a.key === "http:public-degraded")?.duringRollout,
      ).toBeUndefined();
      expect(anomalies.find((a) => a.key === "http:internal-php-exposed")?.evidence).toContain(
        `/wp-load.php:${originStatus}`,
      );
    }

    // Mixed 502 + 500 on public paths during rollout MUST NOT be debounced (kills every -> some).
    const mixedPublicSnap = baseSnapshot({
      cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }),
      http: {
        ...baseSnapshot().http,
        publicOkRatio: 5 / 7,
        publicPathStatuses: {
          ...baseSnapshot().http.publicPathStatuses,
          "/": 502,
          "/loan-calculator/": 500,
        },
      },
    });
    expect(
      detectAnomalies(mixedPublicSnap).find((a) => a.key === "http:public-degraded")?.duringRollout,
    ).toBeUndefined();

    // Missing StatefulSet with 502-only public paths MUST alert immediately (isolates missingWorkloads guard).
    const missingSts502Only = baseSnapshot({
      cluster: baseCluster({
        argoHealth: "Progressing",
        alwaysOnPodsReady: 3,
        missingWorkloads: ["blog-wordpress"],
      }),
      http: {
        ...baseSnapshot().http,
        publicOkRatio: 6 / 7,
        publicPathStatuses: { ...baseSnapshot().http.publicPathStatuses, "/": 502 },
      },
    });
    const missingStsAnomalies = detectAnomalies(missingSts502Only);
    expect(
      missingStsAnomalies.find((a) => a.key === "pods:not-ready")?.duringRollout,
    ).toBeUndefined();
    expect(
      missingStsAnomalies.find((a) => a.key === "http:public-degraded")?.duringRollout,
    ).toBeUndefined();

    // Steady-state public all 200 with ONLY /wp-load.php returning 503 alerts http:internal-php-unverified!
    // During an active rollout (with no missing workloads) it debounces; with missingWorkloads it alerts immediately.
    const blockedOnly503 = baseSnapshot({
      http: {
        ...baseSnapshot().http,
        blockedPhp403Ratio: 4 / 5,
        blockedPhpStatuses: { ...baseSnapshot().http.blockedPhpStatuses, "/wp-load.php": 503 },
      },
    });
    const blockedOnlyAnomalies = detectAnomalies(blockedOnly503);
    expect(blockedOnlyAnomalies.map((a) => a.key)).toEqual(["http:internal-php-unverified"]);
    expect(blockedOnlyAnomalies[0]?.duringRollout).toBeUndefined();
    expect(shouldTriggerIncident(blockedOnlyAnomalies, { entries: {} }, t0).trigger).toHaveLength(
      1,
    );

    const blockedOnlyDuringRollout = detectAnomalies(
      baseSnapshot({
        cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }),
        http: blockedOnly503.http,
      }),
    );
    expect(
      blockedOnlyDuringRollout.find((a) => a.key === "http:internal-php-unverified")?.duringRollout,
    ).toBe(true);

    const missingWithLogsAndBlocked = detectAnomalies(
      baseSnapshot({
        cluster: baseCluster({
          argoHealth: "Progressing",
          alwaysOnPodsReady: 3,
          missingWorkloads: ["blog-wordpress"],
          origin5xx30m: null,
        }),
        http: blockedOnly503.http,
      }),
    );
    const missingBlockedTrigger = shouldTriggerIncident(
      missingWithLogsAndBlocked,
      { entries: {} },
      t0,
    ).trigger.map((a) => a.key);
    expect(missingBlockedTrigger).toContain("http:internal-php-unverified");
    expect(missingBlockedTrigger).toContain("probe:origin-logs-unavailable");

    // 11. Legacy incident entry without streakStartedAt falls back cleanly to firstSeenAt.
    const legacyRolloutState = {
      entries: {
        "http:public-degraded": {
          key: "http:public-degraded",
          severity: "critical" as const,
          summary: "degraded",
          evidence: "ratio=0.43",
          firstSeenAt: t0,
          lastSeenAt: t0,
          lastNotifiedAt: null,
          resolvedAt: null,
          count: 1,
          consecutive: 1,
        },
      },
    };
    const syntheticRolloutAnomaly = [
      {
        key: "http:public-degraded",
        severity: "critical" as const,
        summary: "degraded",
        evidence: "ratio=0.43",
        duringRollout: true,
      },
    ];
    expect(
      shouldTriggerIncident(syntheticRolloutAnomaly, legacyRolloutState, t0 + ROLLOUT_GRACE_MS - 1)
        .trigger,
    ).toEqual([]);
    expect(
      shouldTriggerIncident(syntheticRolloutAnomaly, legacyRolloutState, t0 + ROLLOUT_GRACE_MS)
        .trigger,
    ).toHaveLength(1);
  });
});

describe("probe parsers, webhook config, and redirect rejection", () => {
  test("parses marker-delimited PHP output even when PHP notices contain braces", () => {
    const noisyStdout = `PHP Notice: Undefined {key} in /var/www/html/wp-content/x.php\n${FULL_WP_MARKER}\n${JSON.stringify(
      {
        traffic: { ga4TotalSessions7d: null, ga4HumanSessions7d: null, ga4BotSessions7d: null },
        search: {
          finalDay: null,
          impressions7d: null,
          clicks7d: null,
          indexedSampleCount: null,
          indexedSampleChecked: null,
          fixedIndexedCount: null,
          fixedTotalCount: 5,
          toolClicks28d: null,
        },
        adsense: {
          accountState: "READY",
          siteState: "NEEDS_ATTENTION",
          onboardingAlertActive: true,
        },
      },
    )}\n`;
    expect(FULL_WP_PHP).toContain("sitekitErrors");
    expect(FULL_WP_PHP).toContain("sitekit:fixed-index:partial-");
    expect(FULL_WP_PHP).toContain("JSON_INVALID_UTF8_SUBSTITUTE");

    const parsed = parseFullWpProbe(noisyStdout);
    expect(parsed.traffic.ga4TotalSessions7d).toBeNull();
    expect(parsed.adsense.siteState).toBe("NEEDS_ATTENTION");
    expect(parsed.sitekitErrors).toBeUndefined();
    const emptySitekitErrors = `${FULL_WP_MARKER}\n${JSON.stringify({
      traffic: { ga4TotalSessions7d: 10, ga4HumanSessions7d: 2, ga4BotSessions7d: 8 },
      search: {
        finalDay: "2026-12-07",
        impressions7d: 1,
        clicks7d: 0,
        indexedSampleCount: 1,
        indexedSampleChecked: 10,
        fixedIndexedCount: 1,
        fixedTotalCount: 5,
        toolClicks28d: 0,
      },
      adsense: {
        accountState: "READY",
        siteState: "NEEDS_ATTENTION",
        onboardingAlertActive: true,
      },
      sitekitErrors: [],
    })}\n`;
    expect(parseFullWpProbe(emptySitekitErrors).sitekitErrors).toEqual([]);
    const withSitekitErrors = `${FULL_WP_MARKER}\n${JSON.stringify({
      traffic: { ga4TotalSessions7d: 67, ga4HumanSessions7d: 3, ga4BotSessions7d: 61 },
      search: {
        finalDay: "2026-12-07",
        impressions7d: 0,
        clicks7d: 0,
        indexedSampleCount: 0,
        indexedSampleChecked: 10,
        fixedIndexedCount: null,
        fixedTotalCount: 5,
        toolClicks28d: 0,
      },
      adsense: {
        accountState: "READY",
        siteState: "NEEDS_ATTENTION",
        onboardingAlertActive: true,
      },
      sitekitErrors: ["sitekit:fixed-index:partial-4/5:/loan-calculator/"],
    })}\n`;
    expect(parseFullWpProbe(withSitekitErrors).sitekitErrors).toEqual([
      "sitekit:fixed-index:partial-4/5:/loan-calculator/",
    ]);
    expect(() => parseFullWpProbe("{}")).toThrow("missing full WP probe marker");
    expect(() => parseClusterProbe("not json")).toThrow();
    const parsedCluster = parseClusterProbe(
      JSON.stringify({
        ...baseCluster(),
        argoOperationPhase: "Succeeded",
        wordpressPodAgeSeconds: 120,
        origin5xx30m: null,
        cron: { ...baseCluster().cron, feedsJobName: "blog-feeds-29942955" },
      }),
    );
    expect(parsedCluster.cron.feedsJobName).toBe("blog-feeds-29942955");
    expect(parsedCluster.argoOperationPhase).toBe("Succeeded");
    expect(parsedCluster.wordpressPodAgeSeconds).toBe(120);
    expect(parsedCluster.origin5xx30m).toBeNull();
  });

  test("REMOTE_CLUSTER_PYTHON handles PodInitializing, empty stderr, 5xx log counting, API failure, and probeErrors propagation", async () => {
    const runPythonProbe = async (
      mode: "initializing" | "empty-stderr" | "ok-5xx" | "argo-fail",
    ) => {
      const binDir = makeTempDir();
      const fakeKubectl = join(binDir, "kubectl");
      const createdIso = new Date(Date.now() - 15_000).toISOString();
      const finishedIso = new Date(Date.now() - 12_000).toISOString();
      writeFileSync(
        fakeKubectl,
        `#!/usr/bin/env python3
import json, os, sys
mode = os.environ["FAKE_KUBECTL_MODE"]
args = sys.argv[1:]
if args == ["-n", "argocd", "get", "application", "blog", "-o", "json"]:
    if mode == "argo-fail":
        sys.stderr.write("Unable to connect to the server: dial tcp timeout\\n")
        sys.exit(1)
    print(json.dumps({
        "status": {
            "sync": {"status": "Synced", "revision": "db409692db77893a4c9478b2b72cad1de01b2043"},
            "health": {"status": "Progressing" if mode == "initializing" else "Healthy"},
            "operationState": {
                "phase": "Running" if mode == "initializing" else "Succeeded",
                "startedAt": "2026-12-08T08:51:13Z",
                "finishedAt": None if mode == "initializing" else ${JSON.stringify(finishedIso)},
            },
        }
    }))
elif args == ["-n", "blog", "get", "statefulsets", "-o", "json"]:
    print(json.dumps({
        "items": [
            {"metadata": {"name": "blog-cloudflared"}, "status": {"readyReplicas": 1, "currentRevision": "r1", "updateRevision": "r1"}},
            {"metadata": {"name": "blog-db"}, "status": {"readyReplicas": 1, "currentRevision": "r1", "updateRevision": "r1"}},
            {"metadata": {"name": "blog-runner"}, "status": {"readyReplicas": 1, "currentRevision": "r1", "updateRevision": "r1"}},
            {
                "metadata": {"name": "blog-wordpress"},
                "status": {
                    "readyReplicas": 0 if mode == "initializing" else 1,
                    "currentRevision": "r1",
                    "updateRevision": "r2" if mode == "initializing" else "r1",
                },
            },
        ]
    }))
elif args == ["-n", "blog", "get", "pods", "-o", "json"]:
    print(json.dumps({
        "items": [
            {"metadata": {"name": "blog-cloudflared-0"}, "status": {"containerStatuses": [{"restartCount": 0}]}},
            {"metadata": {"name": "blog-db-0"}, "status": {"containerStatuses": [{"restartCount": 0}]}},
            {"metadata": {"name": "blog-runner-0"}, "status": {"containerStatuses": [{"restartCount": 0}]}},
            {
                "metadata": {"name": "blog-wordpress-0", "uid": "ed765084-b947-4a62-bf7b-9c9e44c81527", "creationTimestamp": ${JSON.stringify(createdIso)}},
                "status": {"containerStatuses": [{"restartCount": 0}]},
            },
        ]
    }))
elif args == ["-n", "blog", "get", "cronjob", "blog-feeds", "-o", "json"]:
    print(json.dumps({
        "spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [{"image": "ghcr.io/jclee941/blog/app:src-b6836c90dd23563d"}]}}}}}
    }))
elif args == ["-n", "blog", "get", "jobs", "-o", "json"]:
    print(json.dumps({"items": []}))
elif args[:3] == ["-n", "blog", "logs"] and args[3] == "blog-wordpress-0":
    if mode == "initializing":
        sys.stderr.write('Error from server (BadRequest): container "wordpress" in pod "blog-wordpress-0" is waiting to start: PodInitializing\\n')
        sys.exit(1)
    elif mode == "empty-stderr":
        sys.exit(1)
    else:
        print('10.42.1.1 - - [08/Dec/2026:18:00:00 +0900] "GET / HTTP/1.1" 200 100 "-" "curl"')
        print('10.42.1.1 - - [08/Dec/2026:18:00:01 +0900] "GET /a HTTP/1.1" 500 100 "-" "curl"')
        print('10.42.1.1 - - [08/Dec/2026:18:00:02 +0900] "GET /b HTTP/1.0" 503 100 "-" "curl"')
else:
    sys.stderr.write(f"unexpected kubectl args: {args}\\n")
    sys.exit(2)
`,
        "utf8",
      );
      chmodSync(fakeKubectl, 0o755);

      const proc = Bun.spawn(["python3", "-"], {
        stdin: new TextEncoder().encode(REMOTE_CLUSTER_PYTHON),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
          FAKE_KUBECTL_MODE: mode,
        },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code, binDir };
    };

    const initRes = await runPythonProbe("initializing");
    expect(initRes.stderr).toBe("");
    expect(initRes.code).toBe(0);
    const parsedInit = parseClusterProbe(initRes.stdout);
    expect(parsedInit.argoHealth).toBe("Progressing");
    expect(parsedInit.argoOperationPhase).toBe("Running");
    expect(parsedInit.argoOperationStartedAt).toBe("2026-12-08T08:51:13Z");
    expect(parsedInit.argoOperationFinishedAgeSeconds).toBeNull();
    expect(parsedInit.statefulSetUpdating).toBe(true);
    expect(parsedInit.alwaysOnPodsReady).toBe(3);
    expect(parsedInit.wordpressPodUid).toBe("ed765084-b947-4a62-bf7b-9c9e44c81527");
    expect(parsedInit.wordpressPodAgeSeconds).toBeGreaterThanOrEqual(10);
    expect(parsedInit.wordpressPodAgeSeconds).toBeLessThan(60);
    expect(parsedInit.origin5xx30m).toBeNull();
    expect(parsedInit.logErrors?.[0]).toContain("logs:blog-wordpress-0:");
    expect(parsedInit.logErrors?.[0]).toContain("PodInitializing");

    const emptyStderrRes = await runPythonProbe("empty-stderr");
    expect(emptyStderrRes.code).toBe(0);
    const parsedEmpty = parseClusterProbe(emptyStderrRes.stdout);
    expect(parsedEmpty.origin5xx30m).toBeNull();
    expect(parsedEmpty.logErrors).toEqual(["logs:blog-wordpress-0:exit-1"]);

    const okRes = await runPythonProbe("ok-5xx");
    expect(okRes.code).toBe(0);
    const parsedOk = parseClusterProbe(okRes.stdout);
    expect(parsedOk.origin5xx30m).toBe(2);
    expect(parsedOk.statefulSetUpdating).toBe(false);
    expect(parsedOk.argoOperationFinishedAt).toBeTruthy();
    expect(parsedOk.wordpressPodCreatedAt).toBeTruthy();
    expect(parsedOk.argoOperationFinishedAgeSeconds).toBeGreaterThanOrEqual(8);
    expect(parsedOk.argoOperationFinishedAgeSeconds).toBeLessThan(60);
    expect(parsedOk.logErrors).toEqual([]);

    const argoFailRes = await runPythonProbe("argo-fail");
    expect(argoFailRes.code).toBe(1);
    expect(argoFailRes.stderr).toContain("kubectl failed (1)");

    // Verify collectSnapshot propagates cluster.logErrors into snapshot.probeErrors.
    const sshBinDir = makeTempDir();
    const sshOutPath = join(sshBinDir, "cluster.json");
    writeFileSync(sshOutPath, initRes.stdout, "utf8");
    const fakeSsh = join(sshBinDir, "ssh");
    writeFileSync(
      fakeSsh,
      `#!/usr/bin/env bash
cat >/dev/null
cat ${JSON.stringify(sshOutPath)}
`,
      "utf8",
    );
    chmodSync(fakeSsh, 0o755);
    const httpServer = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        return new Response("ok", {
          status: pathname.endsWith(".php") && pathname !== "/wp-login.php" ? 403 : 200,
        });
      },
    });
    onTestFinished(() => httpServer.stop(true));
    const probeModulePath = new URL("../../ops/auto-loop/probe.ts", import.meta.url).pathname;
    const collectProc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { collectSnapshot } from ${JSON.stringify(probeModulePath)};
const snap = await collectSnapshot({ mode: "fast", sshHost: "fake-host", siteUrl: process.env.TEST_SITE_URL });
console.log(JSON.stringify(snap));`,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${sshBinDir}:${process.env["PATH"] ?? ""}`,
          TEST_SITE_URL: httpServer.url.href,
        },
      },
    );
    const [collectOut, collectErr, collectCode] = await Promise.all([
      new Response(collectProc.stdout).text(),
      new Response(collectProc.stderr).text(),
      collectProc.exited,
    ]);
    expect(collectErr).toBe("");
    expect(collectCode).toBe(0);
    const snap = MetricSnapshotSchema.parse(JSON.parse(collectOut));
    expect(snap.cluster?.origin5xx30m).toBeNull();
    expect(snap.probeErrors).toContain(parsedInit.logErrors?.[0] ?? "");

    // Verify collectSnapshot({ mode: "full" }) propagates FULL_WP_PHP probeErrors and blocks false evals.
    const fullSshDir = makeTempDir();
    const fullClusterPath = join(fullSshDir, "cluster-ok.json");
    const fullWpOutPath = join(fullSshDir, "wp-full.txt");
    writeFileSync(fullClusterPath, JSON.stringify(baseCluster()), "utf8");
    writeFileSync(
      fullWpOutPath,
      `\n${FULL_WP_MARKER}\n${JSON.stringify({
        traffic: { ga4TotalSessions7d: 67, ga4HumanSessions7d: 3, ga4BotSessions7d: 61 },
        search: {
          finalDay: "2026-12-07",
          impressions7d: 0,
          clicks7d: 0,
          indexedSampleCount: 0,
          indexedSampleChecked: 10,
          fixedIndexedCount: null,
          fixedTotalCount: 5,
          toolClicks28d: 0,
        },
        adsense: {
          accountState: "READY",
          siteState: "NEEDS_ATTENTION",
          onboardingAlertActive: true,
        },
        sitekitErrors: ["sitekit:fixed-index:partial-4/5:/loan-calculator/"],
      })}\n`,
      "utf8",
    );
    const fullFakeSsh = join(fullSshDir, "ssh");
    writeFileSync(
      fullFakeSsh,
      `#!/usr/bin/env bash
cat >/dev/null
if [[ "$*" == *"php"* ]]; then
  cat ${JSON.stringify(fullWpOutPath)}
else
  cat ${JSON.stringify(fullClusterPath)}
fi
`,
      "utf8",
    );
    chmodSync(fullFakeSsh, 0o755);
    const fullCollectProc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { collectSnapshot } from ${JSON.stringify(probeModulePath)};
const snap = await collectSnapshot({ mode: "full", sshHost: "fake-host", siteUrl: process.env.TEST_SITE_URL });
console.log(JSON.stringify(snap));`,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${fullSshDir}:${process.env["PATH"] ?? ""}`,
          TEST_SITE_URL: httpServer.url.href,
        },
      },
    );
    const [fullOut, fullErr, fullCode] = await Promise.all([
      new Response(fullCollectProc.stdout).text(),
      new Response(fullCollectProc.stderr).text(),
      fullCollectProc.exited,
    ]);
    expect(fullErr).toBe("");
    expect(fullCode).toBe(0);
    const fullSnap = MetricSnapshotSchema.parse(JSON.parse(fullOut));
    expect(fullSnap.search?.fixedIndexedCount).toBeNull();
    expect(fullSnap.probeErrors).toEqual([]);
    expect(fullSnap.sitekitErrors).toEqual(["sitekit:fixed-index:partial-4/5:/loan-calculator/"]);
    const partialEval = evaluateExperiment(baseSnapshot(), fullSnap, [
      { metric: "search.fixedIndexedCount", direction: "up", minDelta: 1 },
    ]);
    expect(partialEval.verdict).toBe("inconclusive");
    expect(partialEval.pending).toContain("search.fixedIndexedCount: 비교 지표 미수집");

    // Soft Site Kit errors must never short-circuit core HTTP/cluster regression checks.
    const regressedSnap = baseSnapshot({
      probeErrors: [],
      sitekitErrors: ["sitekit:adsense-alerts:blog_sitekit_report_failed:502"],
      search: fullSnap.search,
      http: {
        ...fullSnap.http,
        publicOkRatio: 6 / 7,
        publicPathStatuses: {
          ...fullSnap.http.publicPathStatuses,
          "/": 500,
        },
      },
    });
    const regressedEval = evaluateExperiment(baseSnapshot(), regressedSnap, [
      { metric: "search.fixedIndexedCount", direction: "up", minDelta: 1 },
    ]);
    expect(regressedEval.verdict).toBe("rollback_required");
    expect(regressedEval.regressions).toContain("공개 경로 회귀 / (200 -> 500)");
  });

  test("loadWebhookConfig strips matching outer quotes only and sendSignedWebhook rejects 302 redirects", async () => {
    const dir = makeTempDir();
    const envFile = join(dir, "webhook.env");
    writeFileSync(
      envFile,
      `BLOG_LOOP_WEBHOOK_URL="https://example.invalid/hook"\nBLOG_LOOP_WEBHOOK_SECRET=sec'ret\n`,
      "utf8",
    );
    const loaded = loadWebhookConfig(envFile, {});
    expect(loaded).toEqual({ url: "https://example.invalid/hook", secret: "sec'ret" });

    const redirectServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(null, { status: 302, headers: { Location: "/login" } });
      },
    });
    onTestFinished(() => redirectServer.stop(true));
    const reply = await sendSignedWebhook(
      { url: redirectServer.url.href, secret: "s" },
      {
        event: "blog.incident",
        triggeredAt: new Date().toISOString(),
        incidentKey: "argo:unhealthy",
        severity: "critical",
        anomalies: [{ key: "argo:unhealthy", severity: "critical", summary: "x", evidence: "y" }],
        snapshot: baseSnapshot(),
      },
    );
    expect(reply).toEqual({ status: 302, ok: false });
  });
});

describe("ledger durability and end-to-end CLI guards", () => {
  test("isolates corrupt JSONL lines and appends knowledge lessons idempotently", () => {
    const dir = makeTempDir();
    appendSnapshot(baseSnapshot(), dir);
    const snapPath = join(dir, "snapshots.jsonl");
    writeFileSync(snapPath, `${readFileSync(snapPath, "utf8")}{broken-line\n`, "utf8");
    expect(readSnapshots(dir)).toHaveLength(1);
    expect(latestSnapshot(dir)?.gitSha).toBe("8eb25a9");

    const knowledgeFile = join(dir, "blog.md");
    writeFileSync(knowledgeFile, "# blog 지식 카드\n\n기존 내용.\n", "utf8");
    const exp: ExperimentRecord = {
      id: "exp-2026-12-06-feeds-apache",
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T02:40:00.000Z",
      status: "verified",
      hypothesis: "제외 카테고리 피드 정리 및 내부 PHP 403 차단",
      criteria: [{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }],
      prNumber: 176,
      mergeCommitSha: "627b94c",
      reviews: [
        {
          reviewer: "GPT-6.2 Astra",
          role: "review",
          verdict: "approve",
          findings: 0,
          resolved: true,
        },
      ],
      baseline: baseSnapshot(),
      post: baseSnapshot(),
      verdictReasons: ["cron.feedsStaleCount: 1 -> 0"],
      lesson: "제외 카테고리 RSS 제거로 주말 오탐 완전 해소",
    };
    upsertExperiment(exp, dir);
    expect(readExperiments(dir)).toHaveLength(1);
    expect(appendKnowledgeLesson(exp, knowledgeFile).appended).toBe(true);
    expect(appendKnowledgeLesson(exp, knowledgeFile).appended).toBe(false);
    expect(readFileSync(knowledgeFile, "utf8")).toContain(
      "<!-- exp:exp-2026-12-06-feeds-apache -->",
    );
  });

  test("enforces CLI guards and preserves watch delta across webhook delivery failures", async () => {
    const dir = makeTempDir();
    const knowledgeFile = join(dir, "blog.md");
    const { traffic: _t, search: _s, adsense: _a, ...fastBase } = baseSnapshot();
    const fastPath = join(dir, "fast.json");
    const baselinePath = join(dir, "baseline.json");
    const degradedPath = join(dir, "degraded.json");
    const restartPath = join(dir, "restart.json");
    writeFileSync(fastPath, JSON.stringify({ ...fastBase, mode: "fast" }));
    writeFileSync(
      baselinePath,
      JSON.stringify(
        baseSnapshot({
          cluster: baseCluster({ cron: { ...baseCluster().cron, feedsStaleCount: 1 } }),
        }),
      ),
    );
    writeFileSync(
      degradedPath,
      JSON.stringify(baseSnapshot({ cluster: baseCluster({ argoHealth: "Degraded" }) })),
    );
    writeFileSync(
      restartPath,
      JSON.stringify(
        baseSnapshot({
          cluster: baseCluster({
            podRestartsByName: { ...baseCluster().podRestartsByName, "blog-wordpress-0": 1 },
          }),
        }),
      ),
    );

    const env = { BLOG_LOOP_STATE_DIR: dir };

    const fastFullReject = await runCli(
      [
        "propose",
        "--id",
        "exp-2026-12-06-full-check",
        "--hypothesis",
        "검색 색인 개선 가설 테스트",
        "--criteria",
        JSON.stringify([{ metric: "search.indexedSampleCount", direction: "up", minDelta: 1 }]),
        "--baseline-file",
        fastPath,
      ],
      env,
    );
    expect(fastFullReject.code).toBe(1);

    const propose = await runCli(
      [
        "propose",
        "--id",
        "exp-2026-12-06-test",
        "--hypothesis",
        "제외 카테고리 피드 정리로 stale 경고 제거",
        "--criteria",
        JSON.stringify([{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }]),
        "--baseline-file",
        baselinePath,
      ],
      env,
    );
    expect(propose.code).toBe(0);

    const softSitekitDir = makeTempDir();
    const softSitekitBaseline = join(softSitekitDir, "soft-sitekit.json");
    writeFileSync(
      softSitekitBaseline,
      JSON.stringify(
        baseSnapshot({
          probeErrors: [],
          sitekitErrors: ["sitekit:adsense-alerts:blog_sitekit_report_failed:502"],
        }),
      ),
      "utf8",
    );
    const softSitekitPropose = await runCli(
      [
        "propose",
        "--id",
        "exp-2026-12-09-soft-sitekit",
        "--hypothesis",
        "무관한 AdSense 소프트 오류가 search 기준 실험 제안을 막지 않는다",
        "--criteria",
        JSON.stringify([{ metric: "search.impressions7d", direction: "up", minDelta: 1 }]),
        "--baseline-file",
        softSitekitBaseline,
      ],
      { BLOG_LOOP_STATE_DIR: softSitekitDir },
    );
    expect(softSitekitPropose.code).toBe(0);

    const evalBeforeDeploy = await runCli(
      ["evaluate", "--id", "exp-2026-12-06-test", "--post-file", baselinePath],
      env,
    );
    expect(evalBeforeDeploy.code).toBe(1);

    const emptyReviewsDeploy = await runCli(
      ["record-deploy", "--id", "exp-2026-12-06-test", "--pr", "176", "--sha", "627b94c"],
      env,
    );
    expect(emptyReviewsDeploy.code).toBe(1);

    const blockedDeploy = await runCli(
      [
        "record-deploy",
        "--id",
        "exp-2026-12-06-test",
        "--pr",
        "176",
        "--sha",
        "627b94c",
        "--reviews",
        JSON.stringify([
          {
            reviewer: "GPT-6.2 Astra",
            role: "review",
            verdict: "request-changes",
            findings: 2,
            resolved: false,
          },
        ]),
      ],
      env,
    );
    expect(blockedDeploy.code).toBe(1);

    const deployed = await runCli(
      [
        "record-deploy",
        "--id",
        "exp-2026-12-06-test",
        "--pr",
        "176",
        "--sha",
        "627b94c",
        "--argo-revision",
        "8eb25a9c0f9f",
        "--reviews",
        JSON.stringify([
          {
            reviewer: "GPT-6.2 Astra",
            role: "review",
            verdict: "approve",
            findings: 0,
            resolved: true,
          },
        ]),
      ],
      env,
    );
    expect(deployed.code).toBe(0);

    const unappliedRevEval = await runCli(
      [
        "evaluate",
        "--id",
        "exp-2026-12-06-test",
        "--post-file",
        degradedPath,
        "--expect-revision",
        "deadbeef1234",
      ],
      env,
    );
    expect(unappliedRevEval.code).toBe(0);
    expect(readExperiments(dir)[0]?.status).toBe("inconclusive");

    const badEval = await runCli(
      ["evaluate", "--id", "exp-2026-12-06-test", "--post-file", degradedPath],
      env,
    );
    expect(badEval.code).toBe(2);
    expect(readExperiments(dir)[0]?.status).toBe("rollback_required");

    const blockedNewProposal = await runCli(
      [
        "propose",
        "--id",
        "exp-2026-12-06-blocked",
        "--hypothesis",
        "롤백 미해소 중 신규 실험 차단 확인",
        "--criteria",
        JSON.stringify([{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }]),
        "--baseline-file",
        baselinePath,
      ],
      env,
    );
    expect(blockedNewProposal.code).toBe(1);

    const rolled = await runCli(
      [
        "record-rollback",
        "--id",
        "exp-2026-12-06-test",
        "--revert-pr",
        "178",
        "--lesson",
        "Argo CD 헬스 저하로 자동 롤백",
        "--append-knowledge",
        "--knowledge-file",
        knowledgeFile,
      ],
      env,
    );
    expect(rolled.code).toBe(0);
    expect(readFileSync(knowledgeFile, "utf8")).toContain("[재시도 금지 패턴]");

    const dryWatch = await runCli(
      ["check-incidents", "--snapshot-file", degradedPath, "--dry-run"],
      env,
    );
    expect(dryWatch.code).toBe(0);
    expect(existsSync(join(dir, "watch-last-snapshot.json"))).toBe(false);

    const missingHook = await runCli(
      ["check-incidents", "--snapshot-file", degradedPath, "--notify-webhook"],
      { ...env, BLOG_LOOP_WEBHOOK_URL: "", BLOG_LOOP_WEBHOOK_SECRET: "", HOME: dir },
    );
    expect(missingHook.code).toBe(3);

    const manualWatchDoesNotOverwriteBaseline = await runCli(
      ["check-incidents", "--snapshot-file", restartPath],
      env,
    );
    expect(manualWatchDoesNotOverwriteBaseline.code).toBe(0);
    expect(loadWatchSnapshot(dir)).toBeUndefined();

    const secret = "test-webhook-secret-hex-0123456789";
    let failNext = true;
    const received: { sig: string; body: string }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.text();
        const sig = req.headers.get("x-blog-loop-signature") ?? "";
        if (failNext) {
          failNext = false;
          return new Response("down", { status: 503 });
        }
        received.push({ sig, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    onTestFinished(() => server.stop(true));

    const hookEnv = {
      BLOG_LOOP_STATE_DIR: dir,
      BLOG_LOOP_WEBHOOK_URL: server.url.href,
      BLOG_LOOP_WEBHOOK_SECRET: secret,
    };

    const healthyPath = join(dir, "healthy.json");
    writeFileSync(healthyPath, JSON.stringify(baseSnapshot()));
    const seedWatch = await runCli(
      ["check-incidents", "--snapshot-file", healthyPath, "--notify-webhook"],
      hookEnv,
    );
    expect(seedWatch.code).toBe(0);
    expect(loadWatchSnapshot(dir)?.cluster?.podRestartsByName["blog-wordpress-0"]).toBe(0);

    const failedDelivery = await runCli(
      ["check-incidents", "--snapshot-file", restartPath, "--notify-webhook"],
      hookEnv,
    );
    expect(failedDelivery.code).toBe(1);
    expect(loadWatchSnapshot(dir)?.cluster?.podRestartsByName["blog-wordpress-0"]).toBe(0);

    const retriedDelivery = await runCli(
      ["check-incidents", "--snapshot-file", restartPath, "--notify-webhook"],
      hookEnv,
    );
    expect(retriedDelivery.code).toBe(0);
    expect(received).toHaveLength(1);
    const first = received[0];
    expect(first).toBeDefined();
    if (first) {
      expect(first.sig).toBe(signWebhookBody(first.body, secret));
      expect(first.body).toContain("pods:restart:blog-wordpress-0");
    }
    expect(loadWatchSnapshot(dir)?.cluster?.podRestartsByName["blog-wordpress-0"]).toBe(1);
    expect(
      loadIncidentState(dir).entries["pods:restart:blog-wordpress-0"]?.lastNotifiedAt,
    ).not.toBeNull();

    // End-to-end CLI debounce: single transient partial feed failure sends no webhook;
    // 3 consecutive distinct failing feed jobs triggers exactly one webhook on the 3rd job.
    const feedsDir = makeTempDir();
    const feedsHookEnv = {
      BLOG_LOOP_STATE_DIR: feedsDir,
      BLOG_LOOP_WEBHOOK_URL: server.url.href,
      BLOG_LOOP_WEBHOOK_SECRET: secret,
    };
    const beforeCount = received.length;
    for (const [idx, jobName] of [
      "blog-feeds-29942955",
      "blog-feeds-29942955",
      "blog-feeds-29942970",
      "blog-feeds-29942985",
    ].entries()) {
      const snapFile = join(feedsDir, `feeds-${idx}.json`);
      writeFileSync(
        snapFile,
        JSON.stringify(
          baseSnapshot({
            cluster: baseCluster({
              cron: { ...baseCluster().cron, feedsJobName: jobName, feedsFailedCount: 1 },
            }),
          }),
        ),
      );
      const res = await runCli(
        ["check-incidents", "--snapshot-file", snapFile, "--notify-webhook"],
        feedsHookEnv,
      );
      expect(res.code).toBe(0);
      expect(received.length - beforeCount).toBe(idx < 3 ? 0 : 1);
    }
    expect(received.at(-1)?.body).toContain("blog-feeds-29942985");

    // End-to-end CLI rollout debounce across incidents.json round-trip:
    // Poll 1 suppressed, replayed Poll 1 suppressed, Poll 2 after ROLLOUT_GRACE_MS fires webhook.
    const rolloutDir = makeTempDir();
    const rolloutHookEnv = {
      BLOG_LOOP_STATE_DIR: rolloutDir,
      BLOG_LOOP_WEBHOOK_URL: server.url.href,
      BLOG_LOOP_WEBHOOK_SECRET: secret,
    };
    const beforeRolloutHooks = received.length;
    const makeCliRolloutSnap = (capturedAt: string) =>
      baseSnapshot({
        capturedAt,
        cluster: baseCluster({
          argoRevision: "db409692db77",
          argoHealth: "Progressing",
          argoOperationPhase: "Running",
          argoOperationStartedAt: "2026-12-08T08:51:13Z",
          alwaysOnPodsReady: 3,
          origin5xx30m: null,
          logErrors: ["logs:blog-wordpress-0:PodInitializing"],
        }),
        probeErrors: ["logs:blog-wordpress-0:PodInitializing"],
        http: {
          ...baseSnapshot().http,
          publicOkRatio: 3 / 7,
          blockedPhp403Ratio: 0,
          publicPathStatuses: {
            ...baseSnapshot().http.publicPathStatuses,
            "/": 502,
            "/wp-login.php": null,
          },
          blockedPhpStatuses: {
            "/wp-settings.php": 502,
            "/wp-config-sample.php": 502,
            "/wp-config.php": 502,
            "/wp-load.php": 502,
            "/wp-blog-header.php": 502,
          },
        },
      });
    const rolloutSnap1Path = join(rolloutDir, "rollout-1.json");
    const rolloutSnap1bPath = join(rolloutDir, "rollout-1b.json");
    const rolloutSnap2Path = join(rolloutDir, "rollout-2.json");
    writeFileSync(rolloutSnap1Path, JSON.stringify(makeCliRolloutSnap("2026-12-08T08:51:34.000Z")));
    writeFileSync(
      rolloutSnap1bPath,
      JSON.stringify(makeCliRolloutSnap("2026-12-08T08:51:35.000Z")),
    );
    writeFileSync(rolloutSnap2Path, JSON.stringify(makeCliRolloutSnap("2026-12-08T09:06:34.000Z")));

    const cliRollout1 = await runCli(
      ["check-incidents", "--snapshot-file", rolloutSnap1Path, "--notify-webhook"],
      rolloutHookEnv,
    );
    expect(cliRollout1.code).toBe(0);
    expect(received.length - beforeRolloutHooks).toBe(0);
    const persistedAfter1 = loadIncidentState(rolloutDir);
    expect(persistedAfter1.entries["http:public-degraded"]?.rolloutId).toBe(
      "db409692db77@2026-12-08T08:51:13Z",
    );
    expect(persistedAfter1.entries["http:internal-php-exposed"]).toBeUndefined();

    // Replaying rollout-1.json or a 1-second-later snapshot sends 0 webhooks (capturedAt span < 2m).
    const cliReplay1 = await runCli(
      ["check-incidents", "--snapshot-file", rolloutSnap1Path, "--notify-webhook"],
      rolloutHookEnv,
    );
    expect(cliReplay1.code).toBe(0);
    expect(received.length - beforeRolloutHooks).toBe(0);

    const cliOneSecLater = await runCli(
      ["check-incidents", "--snapshot-file", rolloutSnap1bPath, "--notify-webhook"],
      rolloutHookEnv,
    );
    expect(cliOneSecLater.code).toBe(0);
    expect(received.length - beforeRolloutHooks).toBe(0);

    // Distinct rollout-2.json captured 15m later for the same stuck rollout triggers 1 webhook!
    const cliRollout2 = await runCli(
      ["check-incidents", "--snapshot-file", rolloutSnap2Path, "--notify-webhook"],
      rolloutHookEnv,
    );
    expect(cliRollout2.code).toBe(0);
    expect(received.length - beforeRolloutHooks).toBe(1);
    expect(received.at(-1)?.body).toContain("argo:rollout-stuck");
    expect(received.at(-1)?.body).toContain("http:public-degraded");
  });

  test("status separates activeIncidents from recentResolvedIncidents in deterministic order", async () => {
    const statusDir = makeTempDir();
    saveIncidentState(
      {
        entries: {
          "http:origin-5xx": {
            key: "http:origin-5xx",
            severity: "warning",
            summary: "origin 5xx",
            evidence: "origin5xx30m=5",
            firstSeenAt: 1000,
            lastSeenAt: 1000,
            lastNotifiedAt: 1000,
            resolvedAt: null,
            count: 1,
          },
          "cron:opendata-failed": {
            key: "cron:opendata-failed",
            severity: "warning",
            summary: "opendata failed",
            evidence: "failedCount=1",
            firstSeenAt: 1000,
            lastSeenAt: 1000,
            lastNotifiedAt: 1000,
            resolvedAt: null,
            count: 1,
          },
          "argo:unhealthy": {
            key: "argo:unhealthy",
            severity: "critical",
            summary: "argo unhealthy",
            evidence: "health=Degraded",
            firstSeenAt: 2000,
            lastSeenAt: 3000,
            lastNotifiedAt: 2000,
            resolvedAt: null,
            count: 2,
          },
          "cron:feeds-failed": {
            key: "cron:feeds-failed",
            severity: "warning",
            summary: "feeds failed",
            evidence: "failedCount=2",
            firstSeenAt: 500,
            lastSeenAt: 900,
            lastNotifiedAt: null,
            resolvedAt: 1000,
            count: 2,
          },
          "http:public-degraded": {
            key: "http:public-degraded",
            severity: "critical",
            summary: "public degraded",
            evidence: "ratio=0.43",
            firstSeenAt: 1500,
            lastSeenAt: 1800,
            lastNotifiedAt: 1500,
            resolvedAt: 2000,
            count: 1,
          },
        },
      },
      statusDir,
    );

    const res = await runCli(["status"], { BLOG_LOOP_STATE_DIR: statusDir });
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    const parsed = z
      .object({
        activeIncidents: z.array(IncidentEntrySchema),
        recentResolvedIncidents: z.array(IncidentEntrySchema),
      })
      .parse(JSON.parse(res.out));
    expect(parsed.activeIncidents.map((entry) => entry.key)).toEqual([
      "argo:unhealthy",
      "cron:opendata-failed",
      "http:origin-5xx",
    ]);
    expect(parsed.activeIncidents.every((entry) => entry.resolvedAt === null)).toBe(true);
    expect(parsed.recentResolvedIncidents.map((entry) => entry.key)).toEqual([
      "http:public-degraded",
      "cron:feeds-failed",
    ]);
    expect(parsed.recentResolvedIncidents.every((entry) => entry.resolvedAt !== null)).toBe(true);
  });
});
