import { onTestFinished } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { settings } from "../../automation/config";
import { REQUIRED_ENV } from "./fixture";

const MessageSchema = z.strictObject({
  channel: z.string(),
  text: z.string(),
  mrkdwn: z.literal(false),
  unfurl_links: z.literal(false),
  unfurl_media: z.literal(false),
  thread_ts: z.string().optional(),
});

export async function slack(options: {
  files: boolean;
  thread?: boolean;
  status?: number;
  ok?: boolean;
  error?: string;
}) {
  const root = await mkdtemp(join(tmpdir(), "blog-alerts-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const secrets = join(root, "slack");
  await mkdir(secrets);
  if (options.files) {
    await writeFile(join(secrets, "SLACK_BOT_TOKEN"), "fixture-token\n");
    await writeFile(join(secrets, "SLACK_CHANNEL_ID"), "C0123456789\n");
    if (options.thread !== false) {
      await writeFile(join(secrets, "SLACK_THREAD_TS"), "1700000000.000100\n");
    }
  }
  const messages: z.infer<typeof MessageSchema>[] = [];
  const paths: string[] = [];
  const authorizations: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      authorizations.push(req.headers.get("authorization"));
      messages.push(MessageSchema.parse(await req.json()));
      const ok = options.ok ?? true;
      return Response.json(
        ok ? { ok: true } : { ok: false, error: options.error ?? "channel_not_found" },
        { status: options.status ?? 200 },
      );
    },
  });
  onTestFinished(() => void server.stop(true));
  const env = settings({
    ...REQUIRED_ENV,
    BLOG_DATA_DIR: root,
    SLACK_DIR: secrets,
    SLACK_API_URL: `${server.url.href}api`,
  });
  return { env, messages, paths, authorizations, dailyState: join(root, "alerts-daily.json") };
}
