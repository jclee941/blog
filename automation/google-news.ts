import { z } from "zod";
import { HttpUrlSchema } from "../src/core";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";
import { many } from "./rss";

export const MAX_GOOGLE_NEWS_CLUSTERS = 6;
const SECTIONS = [
  "BUSINESS",
  "SPORTS",
  "ENTERTAINMENT",
  "TECHNOLOGY",
  "SCIENCE",
  "HEALTH",
] as const;
const ItemSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string(),
});
const FeedSchema = z.object({ rss: z.object({ channel: z.object({ item: many(ItemSchema) }) }) });
const LinkSchema = z.object({
  url: HttpUrlSchema,
  title: z.string().trim().min(1).max(300),
  outlet: z.string().trim().min(1),
});
const SignatureSchema = z.object({
  signature: z.string().min(1),
  timestamp: z.coerce.number().int().positive(),
});
const RpcRowSchema = z
  .tuple([z.literal("wrb.fr"), z.literal("Fbv4je"), z.string()])
  .rest(z.unknown());
const PublisherSchema = z.tuple([z.literal("garturlres"), HttpUrlSchema]).rest(z.unknown());
export type GoogleNewsCluster = {
  readonly kind: "google-news";
  readonly keyword: string;
  readonly traffic: null;
  readonly news: readonly z.infer<typeof LinkSchema>[];
};

/** Rotate section priority, then interleave their stories; publisher decoding stays lazy. */
export async function* googleNews(env: Settings, signal: AbortSignal) {
  const start = Math.floor(Math.random() * SECTIONS.length);
  const feeds: z.infer<typeof ItemSchema>[][] = [];
  let failure: WorkerError | z.ZodError | SyntaxError | undefined;
  for (const section of [...SECTIONS.slice(start), ...SECTIONS.slice(0, start)]) {
    // Section URLs now redirect within news.google.com to /rss/topics/<id>. A section that still
    // fails is skipped: the fallback works from whatever sections answer.
    try {
      const body = await request(
        `${env.GOOGLE_NEWS_BASE_URL.replace(/\/$/, "")}/rss/headlines/section/topic/${section}?hl=ko&gl=KR&ceid=KR:ko`,
        {
          timeout: env.HTTP_TIMEOUT_MS,
          maxBytes: env.NEWS_MAX_BYTES,
          signal,
          redirects: "same-domain",
        },
      );
      feeds.push(FeedSchema.parse(Bun.XML.parse(body)).rss.channel.item);
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(
          error instanceof WorkerError ||
          error instanceof z.ZodError ||
          error instanceof SyntaxError
        )
      )
        throw error;
      failure ??= error;
    }
  }
  // An empty healthy feed is valid, but no readable feeds means discovery failed.
  if (!feeds.length && failure) throw failure;
  for (let index = 0; index < Math.max(...feeds.map((feed) => feed.length)); index++) {
    for (const feed of feeds) {
      const item = feed[index];
      if (!item) continue;
      const links: z.infer<typeof LinkSchema>[] = [];
      // One list item is one outlet's version of the story.
      let url = "";
      let title = "";
      let outlet = "";
      await new HTMLRewriter()
        .on("li", {
          element(element) {
            url = "";
            title = "";
            outlet = "";
            element.onEndTag(() => {
              const link = LinkSchema.safeParse({ url, title, outlet });
              if (link.success) links.push(link.data);
            });
          },
        })
        .on("li a", {
          element(element) {
            url = element.getAttribute("href") ?? "";
          },
          text(chunk) {
            title += chunk.text;
          },
        })
        .on("li font", {
          text(chunk) {
            outlet += chunk.text;
          },
        })
        .transform(new Response(item.description))
        .text();
      yield {
        kind: "google-news",
        keyword: item.title,
        traffic: null,
        news: [
          ...new Map(
            links.map((link) => [link.outlet.normalize("NFKC").toLowerCase(), link]),
          ).values(),
        ],
      } satisfies GoogleNewsCluster;
    }
  }
}

/** Google's two-request handshake resolves only the expected typed RPC row. */
export async function decodePublisher(url: string, env: Settings, signal: AbortSignal) {
  const base = new URL(env.GOOGLE_NEWS_BASE_URL);
  const link = new URL(url);
  if (link.origin !== base.origin || !link.pathname.startsWith("/rss/articles/"))
    throw new WorkerError("google-news-invalid-link");
  const id = link.pathname.slice("/rss/articles/".length);
  if (!id || id.includes("/")) throw new WorkerError("google-news-invalid-link");
  const policy = { timeout: env.HTTP_TIMEOUT_MS, maxBytes: env.NEWS_MAX_BYTES, signal };
  // Without locale parameters the article page now redirects (same host) to add them.
  const page = new URL(`/rss/articles/${id}`, base);
  page.search = "hl=ko&gl=KR&ceid=KR:ko";
  const html = await request(
    page.href,
    { ...policy, redirects: "same-domain" },
    {
      headers: { "User-Agent": "Mozilla/5.0" },
    },
  );
  let signature: string | null = null;
  let timestamp: string | null = null;
  await new HTMLRewriter()
    .on("[data-n-a-sg][data-n-a-ts]", {
      element(element) {
        signature = element.getAttribute("data-n-a-sg");
        timestamp = element.getAttribute("data-n-a-ts");
      },
    })
    .transform(new Response(html))
    .text();
  const signed = SignatureSchema.parse({ signature, timestamp });
  const args = [
    "garturlreq",
    [
      [
        "X",
        "X",
        ["X", "X"],
        null,
        null,
        1,
        1,
        "US:en",
        null,
        1,
        null,
        null,
        null,
        null,
        null,
        0,
        1,
      ],
      "X",
      "X",
      1,
      [1, 1, 1],
      1,
      1,
      null,
      0,
      0,
      null,
      0,
    ],
    id,
    signed.timestamp,
    signed.signature,
  ];
  const response = await request(new URL("/_/DotsSplashUi/data/batchexecute", base).href, policy, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: `f.req=${encodeURIComponent(JSON.stringify([[["Fbv4je", JSON.stringify(args)]]]))}`,
  });
  if (!response.startsWith(")]}'")) throw new WorkerError("google-news-invalid-response");
  // Frames have a length line followed by a JSON array; the payload is itself encoded JSON.
  for (const line of response
    .slice(4)
    .split("\n")
    .map((part) => part.trim())) {
    if (!line.startsWith("[")) continue;
    for (const row of z.array(z.unknown()).parse(JSON.parse(line))) {
      const rpc = RpcRowSchema.safeParse(row);
      if (rpc.success) return PublisherSchema.parse(JSON.parse(rpc.data[2]))[1];
    }
  }
  throw new WorkerError("google-news-missing-publisher");
}
