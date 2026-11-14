import { SourceInputSchema } from "../src/core";
import type { Settings, SourceConfig } from "./config";
import { request } from "./http";

export async function collect(config: SourceConfig, env: Settings, signal: AbortSignal) {
  const sources = [];
  for (const source of config.sources) {
    const body = await request(source.url, {
      timeout: env.HTTP_TIMEOUT_MS,
      maxBytes: env.SOURCE_MAX_BYTES,
      signal,
    });
    let content = body;
    if (source.format === "html") {
      const text: string[] = [];
      await new HTMLRewriter()
        .on("main, article", {
          text(chunk) {
            text.push(chunk.text);
          },
        })
        .transform(new Response(body))
        .text();
      content = text.join("").replace(/\s+/g, " ").trim();
    }
    sources.push(
      SourceInputSchema.parse({
        url: source.url,
        title: source.title,
        fetchedAt: new Date().toISOString(),
        publishedAt: null,
        content,
      }),
    );
  }
  return sources;
}
