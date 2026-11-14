import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "bun:test";
import { z } from "zod";
import { ArticleSchema } from "../../src/core";
import { settings } from "../../automation/config";

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blog-worker-"));
  const state = {
    model: "valid",
    source: "valid",
    generationCount: 0,
    markdown: "",
    revision: "first",
    google: "valid",
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (path === "/source") {
        if (state.source === "rate-after-refresh" && state.generationCount >= 2) {
          return new Response("limited", { status: 429 });
        }
        if (state.source === "rate") return new Response("limited", { status: 429 });
        if (state.source === "redirect") return Response.redirect(`${server.url}private`, 302);
        if (state.source === "large") return new Response("x".repeat(10000));
        return new Response(
          `Official source ${state.revision}: scheduled jobs require concurrency control.`,
        );
      }
      if (path === "/chat/completions") {
        state.generationCount++;
        if (state.model === "rate") return new Response("limited", { status: 429 });
        if (state.model === "invalid") return Response.json({ choices: [] });
        if (state.model === "timeout") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{"));
              },
            }),
          );
        }
        const input = z
          .object({ messages: z.array(z.object({ content: z.string() })) })
          .parse(await req.json());
        const content = input.messages[1]?.content;
        if (!content) return new Response(null, { status: 400 });
        const template = z.object({ template: ArticleSchema }).parse(JSON.parse(content)).template;
        const url = template.sources[0]?.url;
        const article = {
          ...template,
          title: `자동화 실행 ${state.revision}`,
          description: "실제 출처를 바탕으로 예약 작업을 설명합니다.",
          markdown:
            state.markdown ||
            `## 실행 정책\n${state.revision} 예약 작업은 동시 실행을 제어해야 합니다. [공식 문서](${url})`,
        };
        if (state.model === "unsupported") {
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    outline: ["실행 정책"],
                    article: {
                      ...article,
                      sources: article.sources.map((s) => ({
                        ...s,
                        url: "https://example.com/unsupported",
                      })),
                    },
                  }),
                },
                finish_reason: "stop",
              },
            ],
          });
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  outline: ["실행 정책"],
                  article,
                }),
              },
              finish_reason: "stop",
            },
          ],
        });
      }
      if (path === "/token") return Response.json({ access_token: "fixture-only-token" });
      if (path.includes("/searchAnalytics/query"))
        return Response.json({
          rows: [
            {
              keys: ["2026-11-10", "https://blog.jclee.me/articles/cron/"],
              clicks: 2,
              impressions: 10,
              ctr: 0.2,
              position: 3,
            },
          ],
        });
      if (path.endsWith("/reports:generate")) {
        if (state.google === "invalid")
          return Response.json({ headers: [], rows: [{ cells: [{ value: "NaN" }] }] });
        return Response.json({
          headers: [
            { name: "DATE", type: "DIMENSION" },
            { name: "ESTIMATED_EARNINGS", type: "METRIC_CURRENCY" },
          ],
          rows: [{ cells: [{ value: "2026-11-10" }, { value: "1.25" }] }],
        });
      }
      return new Response("private endpoint", { status: 404 });
    },
  });
  const config = join(root, "sources.json");
  await Bun.write(
    config,
    JSON.stringify({
      sources: [
        {
          url: `${server.url}source`,
          title: "Fixture official source",
          format: "text",
        },
      ],
    }),
  );
  const env = settings({
    BLOG_DATA_DIR: join(root, "data"),
    SOURCE_CONFIG_PATH: config,
    LLM_BASE_URL: server.url.toString().replace(/\/$/, ""),
    LLM_API_KEY: "fixture-only-key",
    BLOG_INITIAL_SITE: join(root, "initial"),
    PORT: "0",
    GOOGLE_TOKEN_URL: `${server.url}token`,
    GOOGLE_SEARCH_BASE_URL: server.url.toString().replace(/\/$/, ""),
    GOOGLE_ADSENSE_BASE_URL: server.url.toString().replace(/\/$/, ""),
  });
  onTestFinished(async () => {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  });
  return { root, env, state, server };
}
