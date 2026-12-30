import type { Env } from "./types";
import { handleAdminRequest } from "./automation/admin";
import { kstDay } from "./automation/alerts";
import { classifyFailureCode, DailyArticleWorkflow } from "./automation/daily-workflow";
import { publishDigest } from "./automation/digest";
import { parseSettings } from "./automation/env";
import { collectFeeds } from "./automation/feeds";
import { publishOpenData } from "./automation/opendata";
import { bindRunCollector } from "./automation/runlog";
import { WriterLockDO } from "./automation/storage";
import { emitDefectWebhook, emitSustainedFeedDefects } from "./automation/t3-defect-webhook";
import { VisitorsReportWorkflow } from "./automation/visitors-workflow";
import { handlePublicRequest } from "./web/routes";

export { WriterLockDO, DailyArticleWorkflow, VisitorsReportWorkflow };

async function createWorkflowIdempotent(
  workflow: Workflow,
  id: string,
  params: Record<string, unknown>,
): Promise<void> {
  try {
    await workflow.create({ id, params });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already[_\s]exists|duplicate|\b10405\b/i.test(message)) {
      console.log(JSON.stringify({ status: "info", code: "workflow-already-scheduled", id }));
      return;
    }
    throw error;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdminRequest(request, env, ctx);
    }
    return handlePublicRequest(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (env.STAGING_MODE === "true") {
      return;
    }

    const work = async (): Promise<void> => {
      const settings = parseSettings(env);
      const cronCommand =
        controller.cron === "*/15 * * * *"
          ? "feeds"
          : controller.cron === "40 21,11 * * *"
            ? "opendata"
            : controller.cron === "10 22 * * *"
              ? "daily"
              : controller.cron === "30 12 * * *"
                ? "digest"
                : controller.cron === "0 13 * * *"
                  ? "visitors"
                  : "scheduled";
      try {
        switch (controller.cron) {
          case "*/15 * * * *": {
            const feedSignal = AbortSignal.timeout(120_000);
            await collectFeeds(env.DB, settings, feedSignal);
            await emitSustainedFeedDefects(env.DB, settings, feedSignal);
            break;
          }
          case "40 21,11 * * *": {
            const opendataSignal = AbortSignal.timeout(180_000);
            bindRunCollector(opendataSignal);
            await publishOpenData(env, opendataSignal);
            break;
          }
          case "10 22 * * *":
            await createWorkflowIdempotent(
              env.DAILY_WORKFLOW,
              `daily-${kstDay(controller.scheduledTime)}-${controller.scheduledTime}`,
              {},
            );
            break;
          case "30 12 * * *":
            await publishDigest(env, undefined, AbortSignal.timeout(120_000));
            break;
          case "0 13 * * *":
            await createWorkflowIdempotent(
              env.VISITORS_WORKFLOW,
              `visitors-${kstDay(controller.scheduledTime)}-${controller.scheduledTime}`,
              {},
            );
            break;
          default:
            console.warn(`Unhandled cron expression: ${controller.cron}`);
        }
      } catch (error) {
        const code = classifyFailureCode(error);
        if (
          cronCommand !== "digest" &&
          !(cronCommand === "opendata" && code === "opendata-unavailable")
        ) {
          await emitDefectWebhook(env.DB, settings, {
            source: "scheduled",
            severity: "critical",
            command: cronCommand,
            code,
            defectKey: `${cronCommand}:scheduled:${code}`,
            summary: `크론 작업 ${cronCommand} 실행 실패 (${code})`,
            findings: [
              {
                scope: cronCommand,
                stage: "scheduled",
                code,
                detail: `cron "${controller.cron}" failed: ${code}`,
              },
            ],
          }).catch(() => undefined);
        }
        throw error;
      }
    };

    ctx.waitUntil(work());
  },
} satisfies ExportedHandler<Env>;
