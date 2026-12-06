import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "bun:test";
import {
  detectAnomalies,
  evaluateExperiment,
  HOUR_MS,
  INCIDENT_COOLDOWN_MS,
  INCIDENT_REOPEN_QUIET_MS,
  INCIDENT_RETENTION_MS,
  shouldTriggerIncident,
  signWebhookBody,
} from "../../ops/auto-loop/evaluate";
import {
  appendKnowledgeLesson,
  appendSnapshot,
  latestSnapshot,
  loadIncidentState,
  loadWatchSnapshot,
  readExperiments,
  readSnapshots,
  upsertExperiment,
} from "../../ops/auto-loop/ledger";
import {
  FULL_WP_MARKER,
  loadWebhookConfig,
  parseClusterProbe,
  parseFullWpProbe,
  sendSignedWebhook,
} from "../../ops/auto-loop/probe";
import type { ClusterMetrics, ExperimentRecord, MetricSnapshot } from "../../ops/auto-loop/schema";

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
    const failedProbe = evaluateExperiment(
      baseSnapshot(),
      baseSnapshot({ cluster: null, probeErrors: ["cluster:ssh timeout"] }),
      [{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }],
    );
    expect(failedProbe.verdict).toBe("inconclusive");

    const progressing = evaluateExperiment(
      baseSnapshot(),
      baseSnapshot({ cluster: baseCluster({ argoHealth: "Progressing", alwaysOnPodsReady: 3 }) }),
      [{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }],
    );
    expect(progressing.verdict).toBe("inconclusive");

    const wrongRev = evaluateExperiment(
      baseSnapshot(),
      baseSnapshot(),
      [{ metric: "cron.feedsStaleCount", direction: "down", targetValue: 0 }],
      { expectedRevision: "deadbeef1234" },
    );
    expect(wrongRev.verdict).toBe("inconclusive");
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
    const parsed = parseFullWpProbe(noisyStdout);
    expect(parsed.traffic.ga4TotalSessions7d).toBeNull();
    expect(parsed.adsense.siteState).toBe("NEEDS_ATTENTION");
    expect(() => parseFullWpProbe("{}")).toThrow("missing full WP probe marker");
    expect(() => parseClusterProbe("not json")).toThrow();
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
  });
});
