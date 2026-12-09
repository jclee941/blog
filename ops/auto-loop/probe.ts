import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { signWebhookBody } from "./evaluate";
import {
  AdSenseMetricsSchema,
  ClusterMetricsSchema,
  MetricSnapshotSchema,
  SearchMetricsSchema,
  TrafficMetricsSchema,
  WebhookPayloadSchema,
  type ClusterMetrics,
  type MetricSnapshot,
  type WebhookPayload,
} from "./schema";

export const DEFAULT_WEBHOOK_ENV_FILE = join(homedir(), ".config", "blog-auto-loop", "webhook.env");
export const FULL_WP_MARKER = "===BLOG_LOOP_JSON===";

export const PUBLIC_CHECK_PATHS = [
  "/",
  "/housing-subscription-schedule/",
  "/housing-subscription-score/",
  "/loan-calculator/",
  "/ads.txt",
  "/wp-sitemap.xml",
  "/wp-login.php",
] as const;

export const BLOCKED_PHP_PATHS = [
  "/wp-settings.php",
  "/wp-config-sample.php",
  "/wp-config.php",
  "/wp-load.php",
  "/wp-blog-header.php",
] as const;

const FullWpMetricsSchema = z.strictObject({
  traffic: TrafficMetricsSchema,
  search: SearchMetricsSchema,
  adsense: AdSenseMetricsSchema,
  sitekitErrors: z.array(z.string().min(1).max(200)).readonly().optional(),
});

async function execText(
  argv: readonly string[],
  timeoutMs = 30_000,
  stdinText?: string,
): Promise<string> {
  const proc = Bun.spawn([...argv], {
    stdout: "pipe",
    stderr: "pipe",
    ...(stdinText !== undefined ? { stdin: new TextEncoder().encode(stdinText) } : {}),
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`command failed (${code}): ${argv[0] ?? "cmd"}: ${stderr.trim()}`);
    }
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}

export const REMOTE_CLUSTER_PYTHON = `
import json, re, sys, subprocess
from datetime import datetime, timezone

def must_run(cmd):
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        sys.stderr.write(f"kubectl failed ({res.returncode}): {' '.join(cmd)}: {res.stderr.strip()}\\n")
        sys.exit(1)
    return res.stdout

def must_json(cmd):
    raw = must_run(cmd)
    if not raw.strip():
        sys.stderr.write(f"empty json from {' '.join(cmd)}\\n")
        sys.exit(1)
    return json.loads(raw)

def parse_ts(s):
    if not s or not isinstance(s, str):
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None

now_utc = datetime.now(timezone.utc)
argo = must_json(["kubectl", "-n", "argocd", "get", "application", "blog", "-o", "json"])
argo_status = argo.get("status") or {}
argo_synced = (argo_status.get("sync") or {}).get("status") == "Synced"
raw_health = (argo_status.get("health") or {}).get("status", "Unknown")
valid_health = {"Healthy", "Progressing", "Degraded", "Suspended", "Missing", "Unknown"}
argo_health = raw_health if raw_health in valid_health else "Unknown"
op_state = argo_status.get("operationState") or {}
raw_op_phase = op_state.get("phase")
argo_op_phase = raw_op_phase.strip()[:40] if isinstance(raw_op_phase, str) and raw_op_phase.strip() else None
raw_op_started = op_state.get("startedAt")
argo_op_started = raw_op_started.strip()[:40] if isinstance(raw_op_started, str) and raw_op_started.strip() else None
raw_op_finished = op_state.get("finishedAt")
argo_op_finished = raw_op_finished.strip()[:40] if isinstance(raw_op_finished, str) and raw_op_finished.strip() else None
op_finished_ts = parse_ts(argo_op_finished)
argo_op_finished_age_sec = (
    max(0, int((now_utc - op_finished_ts).total_seconds())) if op_finished_ts is not None else None
)
argo_rev = ((argo_status.get("sync") or {}).get("revision") or "")[:12]

expected_sts = ["blog-cloudflared", "blog-db", "blog-runner", "blog-wordpress"]
sts_items = must_json(["kubectl", "-n", "blog", "get", "statefulsets", "-o", "json"]).get("items", [])
sts_by_name = {s.get("metadata", {}).get("name"): s for s in sts_items}
missing = [n for n in expected_sts if n not in sts_by_name]
ready = sum(
    1
    for n in expected_sts
    if n in sts_by_name and int(sts_by_name[n].get("status", {}).get("readyReplicas") or 0) >= 1
)
sts_updating = any(
    n in sts_by_name
    and bool((sts_by_name[n].get("status") or {}).get("updateRevision"))
    and (sts_by_name[n].get("status") or {}).get("currentRevision")
    != (sts_by_name[n].get("status") or {}).get("updateRevision")
    for n in expected_sts
)

pods = must_json(["kubectl", "-n", "blog", "get", "pods", "-o", "json"]).get("items", [])
expected_pods = {f"{n}-0" for n in expected_sts}
restarts_by_name = {}
wp_uid = ""
wp_pod_created_at = None
wp_pod_age_sec = None
for p in pods:
    pname = p.get("metadata", {}).get("name", "")
    if pname in expected_pods:
        restarts_by_name[pname] = sum(
            int(cs.get("restartCount") or 0)
            for cs in ((p.get("status") or {}).get("containerStatuses") or [])
        )
        if pname == "blog-wordpress-0":
            wp_uid = p.get("metadata", {}).get("uid", "")
            raw_created = p.get("metadata", {}).get("creationTimestamp")
            if isinstance(raw_created, str) and raw_created.strip():
                wp_pod_created_at = raw_created.strip()[:40]
            created_ts = parse_ts(wp_pod_created_at)
            if created_ts is not None:
                wp_pod_age_sec = max(0, int((now_utc - created_ts).total_seconds()))

cj = must_json(["kubectl", "-n", "blog", "get", "cronjob", "blog-feeds", "-o", "json"])
image = (
    cj.get("spec", {})
    .get("jobTemplate", {})
    .get("spec", {})
    .get("template", {})
    .get("spec", {})
    .get("containers", [{}])[0]
    .get("image", "")
)
m_tag = re.search(r":(src-[0-9a-f]{16})", image)
app_tag = m_tag.group(1) if m_tag else image

jobs = must_json(["kubectl", "-n", "blog", "get", "jobs", "-o", "json"]).get("items", [])

def terminal_state(job):
    for cond in job.get("status", {}).get("conditions", []):
        if cond.get("status") == "True" and cond.get("type") in ("Complete", "Failed"):
            return cond.get("type")
    return None

def latest_terminal(prefix):
    candidates = []
    for j in jobs:
        name = j.get("metadata", {}).get("name", "")
        if not name.startswith(prefix):
            continue
        state = terminal_state(j)
        ts = parse_ts(j.get("metadata", {}).get("creationTimestamp"))
        if state and ts:
            candidates.append((ts, name, state))
    if not candidates:
        return (None, None)
    candidates.sort(key=lambda x: x[0])
    _, name, state = candidates[-1]
    return (name, state)

daily_name, daily_state = latest_terminal("blog-daily-")
digest_name, digest_state = latest_terminal("blog-digest-")
feeds_name, feeds_state = latest_terminal("blog-feeds-")
opendata_name, opendata_state = latest_terminal("blog-opendata-")

log_errors = []
def parse_worker_result(job_name, state, container):
    if not job_name or state != "Complete":
        return None
    res = subprocess.run(
        ["kubectl", "-n", "blog", "logs", f"job/{job_name}", "-c", container],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        log_errors.append(f"logs:{job_name}:exit-{res.returncode}")
        return None
    for line in reversed(res.stdout.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                obj = json.loads(line)
                if isinstance(obj.get("result"), str):
                    return json.loads(obj["result"])
            except Exception:
                log_errors.append(f"logs:{job_name}:invalid-json")
                return None
    log_errors.append(f"logs:{job_name}:missing-result")
    return None

feeds_res = parse_worker_result(feeds_name, feeds_state, "feeds")
opendata_res = parse_worker_result(opendata_name, opendata_state, "opendata")

wp_logs_res = subprocess.run(
    ["kubectl", "-n", "blog", "logs", "blog-wordpress-0", "-c", "wordpress", "--since=30m"],
    capture_output=True,
    text=True,
    check=False,
)
if wp_logs_res.returncode == 0:
    origin_5xx_30m = len(re.findall(r'HTTP/1\\.[01]" 5\\d\\d ', wp_logs_res.stdout))
else:
    origin_5xx_30m = None
    err_lines = [line.strip() for line in (wp_logs_res.stderr or "").splitlines() if line.strip()]
    err_tail = err_lines[-1][:120] if err_lines else f"exit-{wp_logs_res.returncode}"
    log_errors.append(f"logs:blog-wordpress-0:{err_tail}")

print(json.dumps({
    "argoRevision": argo_rev,
    "argoSynced": argo_synced,
    "argoHealth": argo_health,
    "argoOperationPhase": argo_op_phase,
    "argoOperationStartedAt": argo_op_started,
    "argoOperationFinishedAt": argo_op_finished,
    "argoOperationFinishedAgeSeconds": argo_op_finished_age_sec,
    "statefulSetUpdating": sts_updating,
    "appImageTag": app_tag,
    "alwaysOnPodsReady": ready,
    "alwaysOnPodsExpected": len(expected_sts),
    "missingWorkloads": missing,
    "podRestartsByName": restarts_by_name,
    "wordpressPodUid": wp_uid,
    "wordpressPodCreatedAt": wp_pod_created_at,
    "wordpressPodAgeSeconds": wp_pod_age_sec,
    "origin5xx30m": origin_5xx_30m,
    "logErrors": log_errors,
    "cron": {
        "dailyLatestFailed": daily_state == "Failed",
        "digestLatestFailed": digest_state == "Failed",
        "feedsLatestFailed": feeds_state == "Failed",
        "opendataLatestFailed": opendata_state == "Failed",
        "feedsJobName": feeds_name,
        "feedsStaleCount": len(feeds_res.get("stale", [])) if isinstance(feeds_res, dict) else None,
        "feedsFailedCount": len(feeds_res.get("failed", [])) if isinstance(feeds_res, dict) else None,
        "opendataFailedCount": len(opendata_res.get("failed", [])) if isinstance(opendata_res, dict) else None,
    },
}))
`;

export const FULL_WP_PHP = `<?php
$GLOBALS["wp_filter"] = ["plugins_loaded" => [0 => [["function" => static function (): void { wp_set_current_user(1); }, "accepted_args" => 0]]]];
require "/var/www/html/wp-load.php";
$zone = new DateTimeZone("Asia/Seoul");
$now = new DateTimeImmutable("now", $zone);
$today = $now->format("Y-m-d");
$from7 = $now->modify("-6 days")->format("Y-m-d");
$errors = [];
$addErr = static function (string $msg) use (&$errors): void {
  $t = trim($msg);
  if ($t !== "") {
    $errors[] = function_exists("mb_substr") ? mb_substr($t, 0, 180, "UTF-8") : substr($t, 0, 180);
  }
};
$wpErrTag = static function ($err): string {
  $code = trim((string) $err->get_error_code()) ?: "error";
  $data = $err->get_error_data();
  $up = is_array($data) && isset($data["upstream"]) && is_scalar($data["upstream"])
    ? trim((string) $data["upstream"])
    : "";
  return $code . ($up !== "" ? ":" . $up : "");
};
$total = null; $bot = null; $human = null;
if (function_exists("blog_visitor_session_split")) {
  $split = blog_visitor_session_split($from7, $today);
  if (($split["status"] ?? "") === "ok") {
    $total = $split["total"];
    $human = $split["human"];
    $bot = $split["bot"];
  } else {
    $st = is_string($split["status"] ?? null) && $split["status"] !== "" ? $split["status"] : "unknown";
    $rc = isset($split["rowCount"]) ? "-" . (int) $split["rowCount"] : "";
    $addErr("sitekit:traffic:" . $st . $rc);
  }
} else {
  $limit = 500;
  $data = blog_sitekit_data("analytics-4", "report", [
    "startDate" => $from7, "endDate" => $today,
    "metrics" => [["name" => "sessions"]],
    "dimensions" => [
      ["name" => "sessionDefaultChannelGroup"], ["name" => "sessionSourceMedium"],
      ["name" => "country"], ["name" => "city"], ["name" => "browser"], ["name" => "operatingSystem"]
    ],
    "limit" => $limit,
  ]);
  if (is_wp_error($data)) {
    $addErr("sitekit:traffic:" . $wpErrTag($data));
  } else {
    $rows = is_array($data["rows"] ?? null) ? $data["rows"] : [];
    $rowCount = (int) ($data["rowCount"] ?? count($rows));
    if ($rowCount <= $limit) {
      $total = 0; $bot = 0; $human = 0;
      foreach ($rows as $r) {
        [$ch, $sm, $country, $city, $br, $os] = array_map(static fn ($d) => (string) $d["value"], $r["dimensionValues"]);
        $s = (int) $r["metricValues"][0]["value"];
        $total += $s;
        if (($city === "Incheon" && $os === "iOS" && $br === "Chrome" && ($ch === "Direct" || $ch === "Unassigned"))
          || ($country !== "South Korea" && $ch === "Direct")) {
          $bot += $s;
        } elseif ($country === "South Korea" && stripos($sm, "github") === false) {
          $human += $s;
        }
      }
    } else {
      $addErr("sitekit:traffic:truncated-" . $rowCount);
    }
  }
}
$final = blog_search_final_day($now);
$finalStr = is_wp_error($final) ? null : $final->format("Y-m-d");
$imp = null; $clicks = null; $toolClicks = null;
if (is_wp_error($final)) {
  $addErr("sitekit:search-final-day:" . $wpErrTag($final));
} else {
  $sc = blog_search_stats($final->modify("-6 days")->format("Y-m-d"), $finalStr);
  if (is_wp_error($sc)) {
    $addErr("sitekit:search-stats:" . $wpErrTag($sc));
  } else {
    $imp = (int) $sc["totals"]["impressions"];
    $clicks = (int) $sc["totals"]["clicks"];
  }
  $evFrom = max($final->modify("-27 days")->format("Y-m-d"), BLOG_TOOL_CLICK_START);
  $ev = $finalStr >= BLOG_TOOL_CLICK_START ? blog_tool_clicks($evFrom, $finalStr) : null;
  if (is_array($ev)) {
    $toolClicks = array_sum($ev);
  } elseif ($finalStr >= BLOG_TOOL_CLICK_START) {
    $addErr("sitekit:tool-clicks:unavailable");
  }
}
$idx = blog_index_stats(10);
if (is_wp_error($idx)) {
  $addErr("sitekit:index-sample:" . $wpErrTag($idx));
}
$fixedUrls = [
  home_url("/gochang-desian-regional-apartments/"),
  home_url("/jamsil-raemian-ipark-resupply/"),
  home_url("/housing-subscription-schedule/"),
  home_url("/housing-subscription-score/"),
  home_url("/loan-calculator/"),
];
$fixedRes = blog_inspect_urls($fixedUrls);
$fixedPass = null;
if (is_wp_error($fixedRes)) {
  $addErr("sitekit:fixed-index:" . $wpErrTag($fixedRes));
} elseif (count($fixedRes) !== count($fixedUrls)) {
  $missing = [];
  foreach ($fixedUrls as $u) {
    if (!isset($fixedRes[$u])) {
      $path = parse_url($u, PHP_URL_PATH);
      $missing[] = is_string($path) && $path !== "" ? $path : $u;
    }
  }
  $addErr(
    "sitekit:fixed-index:partial-" .
      count($fixedRes) .
      "/" .
      count($fixedUrls) .
      (count($missing) > 0 ? ":" . implode(",", $missing) : ""),
  );
} else {
  $fixedPass = 0;
  foreach ($fixedRes as $item) {
    if (($item["verdict"] ?? "") === "PASS") $fixedPass++;
  }
}
$accList = blog_sitekit_data("adsense", "accounts", []);
if (is_wp_error($accList)) {
  $addErr("sitekit:adsense-accounts:" . $wpErrTag($accList));
}
$accState = !is_wp_error($accList) && isset($accList[0]["state"]) ? (string) $accList[0]["state"] : null;
$accId = get_option("googlesitekit_adsense_settings")["accountID"] ?? "";
$siteState = null;
$onboardingAlert = null;
if ($accId) {
  $sites = blog_sitekit_data("adsense", "sites", ["accountID" => $accId]);
  if (is_wp_error($sites)) {
    $addErr("sitekit:adsense-sites:" . $wpErrTag($sites));
  } elseif (isset($sites[0]["state"])) {
    $siteState = (string) $sites[0]["state"];
  }
  $alerts = blog_sitekit_data("adsense", "alerts", ["accountID" => $accId]);
  if (is_wp_error($alerts)) {
    $addErr("sitekit:adsense-alerts:" . $wpErrTag($alerts));
  } else {
    $onboardingAlert = false;
    foreach ($alerts as $a) {
      if (($a["type"] ?? "") === "adsense-onboarding-incomplete") $onboardingAlert = true;
    }
  }
}
echo "\\n${FULL_WP_MARKER}\\n", json_encode([
  "traffic" => ["ga4TotalSessions7d" => $total, "ga4HumanSessions7d" => $human, "ga4BotSessions7d" => $bot],
  "search" => [
    "finalDay" => $finalStr,
    "impressions7d" => $imp,
    "clicks7d" => $clicks,
    "indexedSampleCount" => is_wp_error($idx) ? null : (int) $idx["indexed"],
    "indexedSampleChecked" => is_wp_error($idx) ? null : (int) $idx["checked"],
    "fixedIndexedCount" => $fixedPass,
    "fixedTotalCount" => count($fixedUrls),
    "toolClicks28d" => $toolClicks,
  ],
  "adsense" => ["accountState" => $accState, "siteState" => $siteState, "onboardingAlertActive" => $onboardingAlert],
  "sitekitErrors" => $errors,
], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), "\\n";
`;

export function parseClusterProbe(rawJson: string): ClusterMetrics {
  return ClusterMetricsSchema.parse(JSON.parse(rawJson));
}

export function parseFullWpProbe(rawStdout: string): z.infer<typeof FullWpMetricsSchema> {
  const idx = rawStdout.lastIndexOf(FULL_WP_MARKER);
  if (idx < 0) {
    throw new Error("missing full WP probe marker");
  }
  const jsonText = rawStdout.slice(idx + FULL_WP_MARKER.length).trim();
  return FullWpMetricsSchema.parse(JSON.parse(jsonText));
}

async function fetchWithRetry(
  url: string,
  expectedStatus: number,
  attempts = 2,
): Promise<{ readonly status: number | null; readonly ms: number }> {
  let lastStatus: number | null = null;
  let lastMs = 0;
  for (let i = 0; i < attempts; i++) {
    const started = performance.now();
    try {
      const res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(6_000),
      });
      lastStatus = res.status;
      lastMs = performance.now() - started;
      if (res.status === expectedStatus) {
        return { status: lastStatus, ms: lastMs };
      }
    } catch {
      lastStatus = null;
      lastMs = performance.now() - started;
    }
    if (i + 1 < attempts) await Bun.sleep(400);
  }
  return { status: lastStatus, ms: lastMs };
}

export async function probeHttp(siteUrl: string): Promise<{
  readonly publicOkRatio: number;
  readonly maxLatencyMs: number;
  readonly blockedPhp403Ratio: number;
  readonly publicPathStatuses: Record<string, number | null>;
  readonly blockedPhpStatuses: Record<string, number | null>;
}> {
  const base = siteUrl.replace(/\/$/, "");
  const [publicResults, blockedResults] = await Promise.all([
    Promise.all(
      PUBLIC_CHECK_PATHS.map(async (path) => ({
        path,
        ...(await fetchWithRetry(`${base}${path}`, 200)),
      })),
    ),
    Promise.all(
      BLOCKED_PHP_PATHS.map(async (path) => ({
        path,
        ...(await fetchWithRetry(`${base}${path}`, 403)),
      })),
    ),
  ]);

  const publicPathStatuses: Record<string, number | null> = {};
  let publicOk = 0;
  let maxLatencyMs = 0;
  for (const r of publicResults) {
    publicPathStatuses[r.path] = r.status;
    if (r.ms > maxLatencyMs) maxLatencyMs = r.ms;
    if (r.status === 200) publicOk++;
  }
  const blockedPhpStatuses: Record<string, number | null> = {};
  let blockedOk = 0;
  for (const r of blockedResults) {
    blockedPhpStatuses[r.path] = r.status;
    if (r.status === 403) blockedOk++;
  }
  return {
    publicOkRatio: publicOk / PUBLIC_CHECK_PATHS.length,
    maxLatencyMs: Math.round(maxLatencyMs),
    blockedPhp403Ratio: blockedOk / BLOCKED_PHP_PATHS.length,
    publicPathStatuses,
    blockedPhpStatuses,
  };
}

export async function collectSnapshot(
  options: {
    readonly mode?: "fast" | "full";
    readonly sshHost?: string;
    readonly siteUrl?: string;
  } = {},
): Promise<MetricSnapshot> {
  const mode = options.mode ?? "fast";
  const sshHost = options.sshHost ?? "youtube";
  const siteUrl = options.siteUrl ?? "https://blog.jclee.me";
  const probeErrors: string[] = [];

  const [gitRes, clusterRes, http] = await Promise.all([
    execText(["git", "rev-parse", "--short", "HEAD"], 10_000).catch(() => "installed"),
    execText(["ssh", sshHost, "python3 -"], 30_000, REMOTE_CLUSTER_PYTHON)
      .then((raw) => ({ ok: true as const, value: parseClusterProbe(raw) }))
      .catch((err: unknown) => ({
        ok: false as const,
        message: err instanceof Error ? err.message : String(err),
      })),
    probeHttp(siteUrl),
  ]);

  const cluster = clusterRes.ok ? clusterRes.value : null;
  if (!clusterRes.ok) {
    probeErrors.push(`cluster:${clusterRes.message.slice(0, 180)}`);
  } else if (cluster?.logErrors && cluster.logErrors.length > 0) {
    probeErrors.push(...cluster.logErrors);
  }

  let full: z.infer<typeof FullWpMetricsSchema> | undefined;
  if (mode === "full" && cluster !== null) {
    try {
      const wpRaw = await execText(
        ["ssh", sshHost, "kubectl -n blog exec -i blog-wordpress-0 -c wordpress -- php"],
        240_000,
        FULL_WP_PHP,
      );
      full = parseFullWpProbe(wpRaw);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      probeErrors.push(`sitekit:${msg.slice(0, 180)}`);
    }
  }

  return MetricSnapshotSchema.parse({
    capturedAt: new Date().toISOString(),
    mode,
    gitSha: gitRes || "installed",
    probeErrors,
    cluster,
    http,
    ...(full
      ? {
          traffic: full.traffic,
          search: full.search,
          adsense: full.adsense,
          ...(full.sitekitErrors !== undefined ? { sitekitErrors: full.sitekitErrors } : {}),
        }
      : {}),
  });
}

export type WebhookConfig = {
  readonly url: string;
  readonly secret: string;
};

function stripMatchingQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function loadWebhookConfig(
  envFile = DEFAULT_WEBHOOK_ENV_FILE,
  env: NodeJS.ProcessEnv = process.env,
): WebhookConfig | null {
  let url = env["BLOG_LOOP_WEBHOOK_URL"]?.trim() ?? "";
  let secret = env["BLOG_LOOP_WEBHOOK_SECRET"]?.trim() ?? "";
  if ((!url || !secret) && existsSync(envFile)) {
    for (const rawLine of readFileSync(envFile, "utf8").split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const value = stripMatchingQuotes(line.slice(eq + 1).trim());
      if (key === "BLOG_LOOP_WEBHOOK_URL" && !url) url = value;
      if (key === "BLOG_LOOP_WEBHOOK_SECRET" && !secret) secret = value;
    }
  }
  return url && secret ? { url, secret } : null;
}

export async function sendSignedWebhook(
  config: WebhookConfig,
  payload: WebhookPayload,
): Promise<{ readonly status: number; readonly ok: boolean }> {
  const validated = WebhookPayloadSchema.parse(payload);
  const rawBody = JSON.stringify(validated);
  const signature = signWebhookBody(rawBody, config.secret);
  const res = await fetch(config.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      "x-blog-loop-signature": signature,
    },
    body: rawBody,
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, ok: res.status >= 200 && res.status < 300 };
}
