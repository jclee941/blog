import type { Env } from "./types";
import { handleAdminRequest } from "./automation/admin";
import { DailyArticleWorkflow } from "./automation/daily-workflow";
import { publishDigest } from "./automation/digest";
import { parseSettings } from "./automation/env";
import { collectFeeds } from "./automation/feeds";
import { publishOpenData } from "./automation/opendata";
import { WriterLockDO } from "./automation/storage";
import { VisitorsReportWorkflow } from "./automation/visitors-workflow";
import { handlePublicRequest } from "./web/routes";

export { WriterLockDO, DailyArticleWorkflow, VisitorsReportWorkflow };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdminRequest(request, env, ctx);
    }
    return handlePublicRequest(request, env, ctx);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (env.STAGING_MODE === "true") {
      return;
    }

    const work = async (): Promise<void> => {
      const settings = parseSettings(env);
      switch (controller.cron) {
        case "*/15 * * * *":
          await collectFeeds(env.DB, settings, AbortSignal.timeout(120_000));
          break;
        case "40 21,11 * * *":
          await publishOpenData(env, AbortSignal.timeout(120_000));
          break;
        case "10 22 * * *":
          await env.DAILY_WORKFLOW.create({ params: {} });
          break;
        case "30 12 * * *":
          await publishDigest(env, undefined, AbortSignal.timeout(120_000));
          break;
        case "0 13 * * *":
          await env.VISITORS_WORKFLOW.create({ params: {} });
          break;
        default:
          console.warn(`Unhandled cron expression: ${controller.cron}`);
      }
    };

    ctx.waitUntil(work());
  },
} satisfies ExportedHandler<Env>;
