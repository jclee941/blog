import { readFileSync } from "node:fs";
import { z } from "zod";
import { detectAnomalies, evaluateExperiment, shouldTriggerIncident } from "./evaluate";
import {
  appendKnowledgeLesson,
  appendSnapshot,
  DEFAULT_KNOWLEDGE_FILE,
  getExperiment,
  latestSnapshot,
  loadIncidentState,
  loadWatchSnapshot,
  readExperiments,
  saveIncidentState,
  saveWatchSnapshot,
  upsertExperiment,
} from "./ledger";
import { collectSnapshot, loadWebhookConfig, sendSignedWebhook } from "./probe";
import {
  ExperimentIdSchema,
  FULL_ONLY_METRICS,
  MetricSnapshotSchema,
  ReviewVerdictSchema,
  TargetCriterionSchema,
  type ExperimentRecord,
  type MetricSnapshot,
  type WebhookPayload,
} from "./schema";

const MAX_BASELINE_AGE_MS = 2 * 3_600_000;

function argValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readSnapshotFile(path: string): MetricSnapshot {
  return MetricSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

function requireArg(args: readonly string[], flag: string): string {
  const value = argValue(args, flag);
  if (!value) throw new Error(`missing required flag: ${flag}`);
  return value;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "";
  const args = process.argv.slice(3);
  switch (command) {
    case "snapshot": {
      const mode = hasFlag(args, "--full") ? "full" : "fast";
      const snap = await collectSnapshot({ mode });
      if (!hasFlag(args, "--no-save")) appendSnapshot(snap);
      console.log(JSON.stringify(snap, null, 2));
      return;
    }

    case "status": {
      const experiments = readExperiments();
      const snapshot = latestSnapshot() ?? null;
      const watchSnapshot = loadWatchSnapshot() ?? null;
      const incidents = loadIncidentState();
      const allIncidents = Object.values(incidents.entries);
      const activeIncidents = allIncidents
        .filter((entry) => entry.resolvedAt === null)
        .toSorted((a, b) => b.lastSeenAt - a.lastSeenAt || a.key.localeCompare(b.key));
      const recentResolvedIncidents = allIncidents
        .filter((entry) => entry.resolvedAt !== null)
        .toSorted(
          (a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0) || a.key.localeCompare(b.key),
        );
      console.log(
        JSON.stringify(
          {
            latestSnapshot: snapshot,
            latestWatchSnapshot: watchSnapshot,
            experimentsTotal: experiments.length,
            recentExperiments: experiments.slice(-5).map((e) => ({
              id: e.id,
              status: e.status,
              prNumber: e.prNumber ?? null,
              revertPrNumber: e.revertPrNumber ?? null,
              hypothesis: e.hypothesis,
              antiPattern: e.antiPattern ?? false,
              updatedAt: e.updatedAt,
            })),
            pendingRollbacks: experiments
              .filter((e) => e.status === "rollback_required")
              .map((e) => ({ id: e.id, prNumber: e.prNumber ?? null, reasons: e.verdictReasons })),
            antiPatterns: experiments
              .filter((e) => e.antiPattern)
              .map((e) => ({ id: e.id, hypothesis: e.hypothesis, lesson: e.lesson ?? "" })),
            activeIncidents,
            recentResolvedIncidents,
          },
          null,
          2,
        ),
      );
      return;
    }

    case "propose": {
      const pendingRollback = readExperiments().find((e) => e.status === "rollback_required");
      if (pendingRollback) {
        throw new Error(
          `pending rollback must be resolved before proposing a new experiment: ${pendingRollback.id}`,
        );
      }
      const id = ExperimentIdSchema.parse(requireArg(args, "--id"));
      const hypothesis = requireArg(args, "--hypothesis");
      const criteria = z
        .array(TargetCriterionSchema)
        .min(1)
        .parse(JSON.parse(requireArg(args, "--criteria")));
      const needsFull = criteria.some((c) => FULL_ONLY_METRICS.has(c.metric));
      const baselineFile = argValue(args, "--baseline-file");
      let baseline: MetricSnapshot;
      if (baselineFile) {
        baseline = readSnapshotFile(baselineFile);
        if (needsFull && baseline.mode !== "full") {
          throw new Error("criteria require a full baseline snapshot");
        }
      } else {
        const cached = latestSnapshot(undefined, needsFull ? "full" : undefined);
        const fresh =
          cached !== undefined &&
          cached.cluster !== null &&
          cached.probeErrors.length === 0 &&
          Date.now() - Date.parse(cached.capturedAt) <= MAX_BASELINE_AGE_MS;
        if (fresh && cached) {
          baseline = cached;
        } else {
          baseline = await collectSnapshot({ mode: needsFull ? "full" : "fast" });
          appendSnapshot(baseline);
        }
      }
      if (baseline.cluster === null || baseline.probeErrors.length > 0) {
        throw new Error(
          `cannot propose experiment with incomplete baseline: ${baseline.probeErrors.join(", ") || "cluster unavailable"}`,
        );
      }
      const prRaw = argValue(args, "--pr");
      const prNumber = prRaw ? z.coerce.number().int().positive().parse(prRaw) : undefined;
      const now = new Date().toISOString();
      const record: ExperimentRecord = upsertExperiment({
        id,
        createdAt: now,
        updatedAt: now,
        status: "proposed",
        hypothesis,
        criteria,
        ...(prNumber !== undefined ? { prNumber } : {}),
        reviews: [],
        baseline,
        verdictReasons: [],
      });
      console.log(JSON.stringify(record, null, 2));
      return;
    }

    case "record-deploy": {
      const id = ExperimentIdSchema.parse(requireArg(args, "--id"));
      const existing = getExperiment(id);
      if (!existing) throw new Error(`experiment not found: ${id}`);
      const prNumber = z.coerce.number().int().positive().parse(requireArg(args, "--pr"));
      const mergeCommitSha = requireArg(args, "--sha");
      const expectedArgoRevision = argValue(args, "--argo-revision");
      const reviewsRaw = argValue(args, "--reviews");
      const reviews = reviewsRaw
        ? z.array(ReviewVerdictSchema).parse(JSON.parse(reviewsRaw))
        : existing.reviews;
      if (reviews.length === 0) {
        throw new Error("cannot record deploy without at least one cross-provider review verdict");
      }
      const unresolved = reviews.filter((r) => !r.resolved || r.verdict === "request-changes");
      if (unresolved.length > 0) {
        throw new Error(
          `cannot record deploy with unresolved review findings: ${unresolved.map((r) => r.reviewer).join(", ")}`,
        );
      }
      const updated = upsertExperiment({
        ...existing,
        updatedAt: new Date().toISOString(),
        status: "deployed",
        prNumber,
        mergeCommitSha,
        ...(expectedArgoRevision ? { expectedArgoRevision } : {}),
        reviews,
      });
      console.log(JSON.stringify(updated, null, 2));
      return;
    }

    case "evaluate": {
      const id = ExperimentIdSchema.parse(requireArg(args, "--id"));
      const existing = getExperiment(id);
      if (!existing) throw new Error(`experiment not found: ${id}`);
      if (existing.status !== "deployed" && existing.status !== "inconclusive") {
        throw new Error(`cannot evaluate experiment in status: ${existing.status}`);
      }
      const needsFull = existing.criteria.some((c) => FULL_ONLY_METRICS.has(c.metric));
      const postFile = argValue(args, "--post-file");
      const post = postFile
        ? readSnapshotFile(postFile)
        : await collectSnapshot({ mode: hasFlag(args, "--full") || needsFull ? "full" : "fast" });
      if (!postFile) appendSnapshot(post);
      const expectedRevision = hasFlag(args, "--skip-revision-check")
        ? undefined
        : (argValue(args, "--expect-revision") ??
          existing.expectedArgoRevision ??
          existing.mergeCommitSha);
      const evaluation = evaluateExperiment(existing.baseline, post, existing.criteria, {
        ...(expectedRevision ? { expectedRevision } : {}),
      });
      const lesson = argValue(args, "--lesson") ?? existing.lesson;
      const nextStatus: ExperimentRecord["status"] =
        evaluation.verdict === "verified"
          ? "verified"
          : evaluation.verdict === "rollback_required"
            ? "rollback_required"
            : "inconclusive";
      const updated = upsertExperiment({
        ...existing,
        updatedAt: new Date().toISOString(),
        status: nextStatus,
        post,
        verdictReasons: evaluation.reasons,
        ...(lesson ? { lesson } : {}),
      });
      let knowledge: { readonly appended: boolean; readonly line: string } | null = null;
      if (hasFlag(args, "--append-knowledge") && evaluation.verdict === "verified") {
        knowledge = appendKnowledgeLesson(
          updated,
          argValue(args, "--knowledge-file") ?? DEFAULT_KNOWLEDGE_FILE,
        );
      }
      console.log(JSON.stringify({ experiment: updated, evaluation, knowledge }, null, 2));
      if (evaluation.verdict === "rollback_required") process.exit(2);
      return;
    }

    case "record-rollback": {
      const id = ExperimentIdSchema.parse(requireArg(args, "--id"));
      const existing = getExperiment(id);
      if (!existing) throw new Error(`experiment not found: ${id}`);
      if (existing.status === "verified" && !hasFlag(args, "--force")) {
        throw new Error(`refusing to roll back verified experiment without --force: ${id}`);
      }
      const revertPrNumber = z.coerce
        .number()
        .int()
        .positive()
        .parse(requireArg(args, "--revert-pr"));
      const lesson = requireArg(args, "--lesson");
      const updated = upsertExperiment({
        ...existing,
        updatedAt: new Date().toISOString(),
        status: "rolled_back",
        revertPrNumber,
        lesson,
        antiPattern: true,
      });
      const knowledge = hasFlag(args, "--append-knowledge")
        ? appendKnowledgeLesson(
            updated,
            argValue(args, "--knowledge-file") ?? DEFAULT_KNOWLEDGE_FILE,
          )
        : null;
      console.log(JSON.stringify({ experiment: updated, knowledge }, null, 2));
      return;
    }

    case "check-incidents": {
      const dryRun = hasFlag(args, "--dry-run");
      const notify = hasFlag(args, "--notify-webhook") && !dryRun;
      const previous = loadWatchSnapshot();
      const snapshotFile = argValue(args, "--snapshot-file");
      const current = snapshotFile
        ? readSnapshotFile(snapshotFile)
        : await collectSnapshot({ mode: hasFlag(args, "--full") ? "full" : "fast" });
      const anomalies = detectAnomalies(current, previous);
      const state = loadIncidentState();
      const nowMs = Date.now();
      const { trigger, nextState } = shouldTriggerIncident(anomalies, state, nowMs, {
        recordNotifications: notify,
      });

      let webhook: { readonly sent: boolean; readonly status?: number; readonly reason?: string } =
        {
          sent: false,
        };
      if (trigger.length > 0 && notify) {
        const config = loadWebhookConfig();
        if (!config) {
          console.log(
            JSON.stringify(
              {
                checkedAt: current.capturedAt,
                anomaliesCount: anomalies.length,
                triggeredCount: trigger.length,
                triggered: trigger,
                webhook: { sent: false, reason: "webhook-not-configured" },
              },
              null,
              2,
            ),
          );
          process.exit(3);
        }
        const severity = trigger.some((a) => a.severity === "critical") ? "critical" : "warning";
        const payload: WebhookPayload = {
          event: "blog.incident",
          triggeredAt: new Date(nowMs).toISOString(),
          incidentKey: trigger
            .map((a) => a.key)
            .toSorted()
            .join("+"),
          severity,
          anomalies: trigger,
          snapshot: current,
        };
        let reply: { readonly status: number; readonly ok: boolean };
        try {
          reply = await sendSignedWebhook(config, payload);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`check-incidents: webhook request failed: ${msg}`);
          process.exit(1);
        }
        webhook = { sent: reply.ok, status: reply.status };
        if (!reply.ok) {
          console.error(`check-incidents: webhook returned HTTP ${reply.status}`);
          process.exit(1);
        }
      }
      if (!dryRun) {
        saveIncidentState(nextState);
        if (notify) saveWatchSnapshot(current);
        if (!snapshotFile) appendSnapshot(current);
      }
      console.log(
        JSON.stringify(
          {
            checkedAt: current.capturedAt,
            anomaliesCount: anomalies.length,
            triggeredCount: trigger.length,
            triggered: trigger,
            webhook,
          },
          null,
          2,
        ),
      );
      return;
    }

    default: {
      console.error(
        "Usage: bun ops/auto-loop/cli.ts <snapshot|status|propose|record-deploy|evaluate|record-rollback|check-incidents>",
      );
      process.exit(1);
    }
  }
}

await main();
