import { z } from "zod";

const BatchSchema = z.tuple([z.tuple([z.tuple([z.literal("Fbv4je"), z.string()])])]);
const ArgsSchema = z.tuple([
  z.literal("garturlreq"),
  z.array(z.unknown()),
  z.string(),
  z.literal(123),
  z.string(),
]);

export function googleNewsFixture() {
  const state = {
    feed: "<rss><channel><title>Google News</title></channel></rss>",
    sections: [] as string[],
    articles: [] as string[],
    decodes: [] as string[],
    articlePages: {} as Record<string, string | number>,
    publishers: {} as Record<string, string | number>,
    malformed: [] as string[],
  };
  return {
    state,
    async handle(req: Request): Promise<Response | null> {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/rss/headlines/section/topic/")) {
        state.sections.push(path);
        return new Response(state.feed, { headers: { "content-type": "text/xml" } });
      }
      if (path.startsWith("/rss/articles/")) {
        const id = path.slice("/rss/articles/".length);
        state.articles.push(id);
        if (req.headers.get("user-agent") !== "Mozilla/5.0")
          return new Response(null, { status: 400 });
        const page =
          state.articlePages[id] ?? `<div data-n-a-sg="signature:${id}" data-n-a-ts="123"></div>`;
        return typeof page === "number"
          ? new Response("unavailable", { status: page })
          : new Response(page);
      }
      if (path === "/_/DotsSplashUi/data/batchexecute") {
        if (
          req.method !== "POST" ||
          !req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
        )
          return new Response(null, { status: 400 });
        const form = new URLSearchParams(await req.text());
        const [[[rpc, input]]] = BatchSchema.parse(JSON.parse(z.string().parse(form.get("f.req"))));
        const [, , id, , signature] = ArgsSchema.parse(JSON.parse(input));
        state.decodes.push(id);
        if (signature !== `signature:${id}`) return new Response(null, { status: 400 });
        const publisher = state.publishers[id] ?? 404;
        if (typeof publisher === "number")
          return new Response("unavailable", { status: publisher });
        const payload = state.malformed.includes(id)
          ? ["not-a-publisher-url", publisher]
          : ["garturlres", publisher, null];
        const rows = [
          ["wrb.fr", "other-rpc", JSON.stringify(["garturlres", "https://example.org/wrong"])],
          ["wrb.fr", rpc, JSON.stringify(payload), null, null, null, "generic"],
        ];
        const frame = JSON.stringify(rows);
        return new Response(`)]}'\n\n${frame.length}\n${frame}\n25\n[["e",4,null,null,0]]\n`);
      }
      return null;
    },
  };
}
