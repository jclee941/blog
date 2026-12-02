import { onTestFinished } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { settings } from "../../automation/config";

const MessageSchema = z.strictObject({
  chat_id: z.string(),
  text: z.string(),
  disable_web_page_preview: z.literal(true),
  message_thread_id: z.number().optional(),
});

export async function telegram(options: { files: boolean; status?: number; ok?: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "blog-alerts-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const secrets = join(root, "telegram");
  await mkdir(secrets);
  if (options.files) {
    await writeFile(join(secrets, "TELEGRAM_BOT_TOKEN"), "fixture-token\n");
    await writeFile(join(secrets, "TELEGRAM_CHAT_ID"), "-100200\n");
    await writeFile(join(secrets, "TELEGRAM_THREAD_ID"), "7\n");
  }
  const messages: z.infer<typeof MessageSchema>[] = [];
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      messages.push(MessageSchema.parse(await req.json()));
      return Response.json({ ok: options.ok ?? true }, { status: options.status ?? 200 });
    },
  });
  onTestFinished(() => void server.stop(true));
  const env = settings({
    BLOG_DATA_DIR: root,
    TELEGRAM_DIR: secrets,
    TELEGRAM_API_URL: server.url.href,
  });
  return { env, messages, paths, dailyState: join(root, "alerts-daily.json") };
}
