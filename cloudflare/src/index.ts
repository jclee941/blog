import { z } from "zod";
import type { Env } from "./types";
import { handleAdminRequest } from "./automation/admin";
import { kstDay } from "./automation/alerts";
import { classifyFailureCode, DailyArticleWorkflow } from "./automation/daily-workflow";
import { publishDigest } from "./automation/digest";
import { parseSettings } from "./automation/env";
import type { WorkerSettings } from "./automation/env";
import { collectFeeds } from "./automation/feeds";
import { concatBytes, WorkerError } from "./automation/http";
import { publishOpenData } from "./automation/opendata";
import { bindRunCollector } from "./automation/runlog";
import { WriterLockDO } from "./automation/storage";
import {
  emitDefectWebhook,
  emitSustainedFeedDefects,
  sanitizeKeyToken,
} from "./automation/t3-defect-webhook";
import { VisitorsReportWorkflow } from "./automation/visitors-workflow";
import { handlePublicRequest } from "./web/routes";

export { WriterLockDO, DailyArticleWorkflow, VisitorsReportWorkflow };

export const INTERNAL_CRON_HOST = "cron.internal";
export const INTERNAL_CRON_PATH = "/__scheduled";
const INTERNAL_CRON_URL = `https://${INTERNAL_CRON_HOST}${INTERNAL_CRON_PATH}`;
const INTERNAL_CRON_SIG_HEADER = "x-internal-cron-signature";
const INTERNAL_CRON_HANDLED_HEADER = "x-internal-cron-handled";
const INTERNAL_CRON_CODE_HEADER = "x-internal-cron-code";
const INTERNAL_CRON_MAX_BODY_BYTES = 4_096;
const INTERNAL_CRON_DOMAIN = "blog-internal-cron-v1";

const InternalCronPayloadSchema = z
  .strictObject({
    cron: z.string().min(1).max(64),
    scheduledTime: z.number().int().nonnegative(),
  })
  .readonly();

function resolveCronCommand(cron: string): string {
  switch (cron) {
    case "*/15 * * * *":
      return "feeds";
    case "40 21,11 * * *":
      return "opendata";
    case "10 22 * * *":
      return "daily";
    case "30 12 * * *":
      return "digest";
    case "0 13 * * *":
      return "visitors";
    default:
      return "scheduled";
  }
}

function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...extraHeaders },
  });
}

async function signInternalCronBody(secret: string, bodyBytes: Uint8Array): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`${INTERNAL_CRON_DOMAIN}\0${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const ownedBytes = new Uint8Array(bodyBytes);
  const sigBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, ownedBytes));
  let hex = "";
  for (const byte of sigBytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `sha256=${hex}`;
}

async function verifyInternalCronSignature(
  secret: string,
  bodyBytes: Uint8Array,
  provided: string,
): Promise<boolean> {
  const expected = await signInternalCronBody(secret, bodyBytes);
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks, total);
}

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

async function reportScheduledFailure(
  cron: string,
  cronCommand: string,
  code: string,
  env: Env,
  options: { readonly innerExecution: boolean; readonly settings?: WorkerSettings },
): Promise<void> {
  if (
    options.innerExecution &&
    (cronCommand === "digest" || (cronCommand === "opendata" && code === "opendata-unavailable"))
  ) {
    return;
  }
  let settings: WorkerSettings;
  try {
    settings = options.settings ?? parseSettings(env);
  } catch {
    return;
  }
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
        detail: `cron "${cron}" failed: ${code}`,
      },
    ],
  }).catch(() => undefined);
}

async function runScheduledCron(cron: string, scheduledTime: number, env: Env): Promise<void> {
  const cronCommand = resolveCronCommand(cron);
  let settings: WorkerSettings | undefined;
  try {
    settings = parseSettings(env);
    switch (cron) {
      case "*/15 * * * *": {
        const feedSignal = AbortSignal.timeout(120_000);
        const started = performance.now();
        const result = await collectFeeds(env.DB, settings, feedSignal);
        const summary = {
          status: result.failed.length > 0 ? "warning" : "info",
          code: result.failed.length > 0 ? "feeds-collected-with-failures" : "feeds-collected",
          feeds: result.feeds,
          ok: result.ok,
          failedCount: result.failed.length,
          staleCount: result.stale.length,
          inserted: result.inserted,
          pruned: result.pruned,
          ms: Math.round(performance.now() - started),
          ...(result.failed.length > 0 ? { failed: result.failed } : {}),
          ...(result.stale.length > 0 ? { stale: result.stale } : {}),
        };
        if (result.failed.length > 0) {
          console.warn(JSON.stringify(summary));
        } else {
          console.log(JSON.stringify(summary));
        }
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
          `daily-${kstDay(scheduledTime)}-${scheduledTime}`,
          {},
        );
        break;
      case "30 12 * * *":
        await publishDigest(env, undefined, AbortSignal.timeout(120_000));
        break;
      case "0 13 * * *":
        await createWorkflowIdempotent(
          env.VISITORS_WORKFLOW,
          `visitors-${kstDay(scheduledTime)}-${scheduledTime}`,
          {},
        );
        break;
      default:
        console.warn(JSON.stringify({ status: "warning", code: "unhandled-cron", cron }));
    }
  } catch (error) {
    const code = classifyFailureCode(error);
    await reportScheduledFailure(cron, cronCommand, code, env, {
      innerExecution: true,
      ...(settings ? { settings } : {}),
    });
    throw error;
  }
}

async function handleInternalCronRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.pathname !== INTERNAL_CRON_PATH) {
    return jsonNoStore({ error: "not-found" }, 404);
  }
  if (request.method.toUpperCase() !== "POST") {
    return jsonNoStore({ error: "method-not-allowed" }, 405, { Allow: "POST" });
  }

  const secret = env.ADMIN_TOKEN?.trim();
  if (!secret) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }
  const providedSig = request.headers.get(INTERNAL_CRON_SIG_HEADER)?.trim() ?? "";
  if (!providedSig) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }

  const bodyBytes = await readBoundedBytes(request, INTERNAL_CRON_MAX_BODY_BYTES);
  if (bodyBytes === null) {
    return jsonNoStore({ error: "payload-too-large" }, 413);
  }
  if (!(await verifyInternalCronSignature(secret, bodyBytes, providedSig))) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return jsonNoStore({ error: "invalid-json" }, 400);
  }
  const parsed = InternalCronPayloadSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return jsonNoStore({ error: "invalid-request" }, 400);
  }
  if (env.STAGING_MODE === "true") {
    return jsonNoStore({ ok: true, skipped: "staging-mode" }, 200);
  }

  const { cron, scheduledTime } = parsed.data;
  const command = resolveCronCommand(cron);
  const started = performance.now();
  try {
    await runScheduledCron(cron, scheduledTime, env);
    return jsonNoStore({
      ok: true,
      cron,
      command,
      ms: Math.round(performance.now() - started),
    });
  } catch (error) {
    const code = sanitizeKeyToken(classifyFailureCode(error), 80);
    const ms = Math.round(performance.now() - started);
    console.error(
      JSON.stringify({
        status: "error",
        code: "scheduled-cron-failed",
        cron,
        command,
        cause: code,
        ms,
      }),
    );
    return jsonNoStore({ ok: false, cron, command, code, ms }, 500, {
      [INTERNAL_CRON_HANDLED_HEADER]: "1",
      [INTERNAL_CRON_CODE_HEADER]: code,
    });
  }
}

async function dispatchScheduledViaSelf(
  selfBinding: Fetcher,
  controller: ScheduledController,
  env: Env,
  secret: string,
): Promise<void> {
  const cronCommand = resolveCronCommand(controller.cron);
  const started = performance.now();
  const payload = JSON.stringify({
    cron: controller.cron,
    scheduledTime: controller.scheduledTime,
  });
  const bodyBytes = new TextEncoder().encode(payload);
  const signature = await signInternalCronBody(secret, bodyBytes);

  let response: Response;
  try {
    response = await selfBinding.fetch(INTERNAL_CRON_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        [INTERNAL_CRON_SIG_HEADER]: signature,
      },
      body: bodyBytes,
    });
  } catch (error) {
    const code = classifyFailureCode(error);
    console.error(
      JSON.stringify({
        status: "error",
        code: "scheduled-dispatch-error",
        cron: controller.cron,
        command: cronCommand,
        cause: code,
        ms: Math.round(performance.now() - started),
      }),
    );
    await reportScheduledFailure(controller.cron, cronCommand, code, env, {
      innerExecution: false,
    });
    throw error;
  }

  const placement = response.headers.get("cf-placement") ?? "unknown";
  const handled = response.headers.get(INTERNAL_CRON_HANDLED_HEADER) === "1";
  const remoteCode = response.headers.get(INTERNAL_CRON_CODE_HEADER)?.trim() ?? "";
  await response.body?.cancel().catch(() => undefined);

  if (!response.ok) {
    const code = remoteCode || `cron-dispatch-http-${response.status}`;
    console.error(
      JSON.stringify({
        status: "error",
        code: "scheduled-dispatch-failed",
        cron: controller.cron,
        command: cronCommand,
        cause: code,
        placement,
        httpStatus: response.status,
        handled,
        ms: Math.round(performance.now() - started),
      }),
    );
    if (!handled) {
      await reportScheduledFailure(controller.cron, cronCommand, code, env, {
        innerExecution: false,
      });
    }
    throw new WorkerError(code, response.status >= 500);
  }

  console.log(
    JSON.stringify({
      status: "info",
      code: "scheduled-dispatched",
      cron: controller.cron,
      command: cronCommand,
      placement,
      httpStatus: response.status,
      ms: Math.round(performance.now() - started),
    }),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === INTERNAL_CRON_HOST) {
      return handleInternalCronRequest(request, env);
    }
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
      const cronSecret = env.ADMIN_TOKEN?.trim();
      if (env.SELF && cronSecret) {
        await dispatchScheduledViaSelf(env.SELF, controller, env, cronSecret);
        return;
      }
      if (env.SELF && !cronSecret) {
        console.warn(
          JSON.stringify({
            status: "warning",
            code: "scheduled-self-dispatch-skipped",
            reason: "admin-token-missing",
            cron: controller.cron,
            command: resolveCronCommand(controller.cron),
          }),
        );
      }
      await runScheduledCron(controller.cron, controller.scheduledTime, env);
    };

    ctx.waitUntil(work());
  },
} satisfies ExportedHandler<Env>;
