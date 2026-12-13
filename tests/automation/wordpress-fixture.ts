import { readFileSync } from "node:fs";
import { z } from "zod";

export type FixturePost = {
  id: number;
  slug: string;
  author: number;
  title: string;
  excerpt: string;
  content: string;
  status: string;
  categories: readonly number[];
  tags: readonly number[];
  date_gmt: string | null;
  featured_media?: number;
};
type Term = { readonly id: number; readonly name: string; readonly slug: string };
type Media = {
  readonly id: number;
  readonly slug: string;
  readonly source_url: string;
  readonly alt_text: string;
  readonly caption: string;
  readonly file: Blob;
};

const WRITER_ID = 2;
const PostInputSchema = z.object({
  title: z.string(),
  excerpt: z.string(),
  content: z.string(),
  status: z.literal("publish"),
  categories: z.array(z.number().int()),
  tags: z.array(z.number().int()),
  slug: z.string().optional(),
  date_gmt: z.string().optional(),
  featured_media: z.number().int().positive().optional(),
});
const TermInputSchema = z.object({ name: z.string().min(1), slug: z.string().optional() });
const DataInputSchema = z.object({ html: z.string() });
// The block names WordPress accepts, read from the plugin so this fake cannot drift from it.
const DATA_BLOCKS: readonly string[] =
  /const BLOG_DATA_BLOCKS = \[(?<names>[^\]]*)\]/
    .exec(
      readFileSync(
        new URL("../../deploy/k3s/wordpress/blog-opendata.php", import.meta.url),
        "utf8",
      ),
    )
    ?.groups?.["names"]?.match(/[a-z-]+/g) ?? [];

const SEED_CATEGORIES: readonly Term[] = (() => {
  const php = readFileSync(
    new URL("../../deploy/k3s/wordpress/blog-hardening.php", import.meta.url),
    "utf8",
  );
  const block = /const BLOG_CATEGORIES = \[([\s\S]*?)\n\];/.exec(php)?.[1] ?? "";
  const categories = [...block.matchAll(/'([a-z-]+)'\s*=>\s*\[\s*'name'\s*=>\s*'([^']+)'/g)].map(
    ([, slug = "", name = ""], index) => ({ id: index + 1, name, slug }),
  );
  if (categories.length === 0) throw new Error("BLOG_CATEGORIES not found in blog-hardening.php");
  return categories;
})();

/**
 * In-memory WordPress REST subset behind Basic auth: wp/v2 posts, categories, tags, users/me and the
 * site's own blog/v1 data blocks.
 */
export function wordpressFixture(credentials: {
  readonly user: string;
  readonly password: string;
}) {
  const state = {
    authorized: true,
    // Store the next created post, then answer 500 as if the response were lost.
    loseNextCreateResponse: false,
    failMediaLookup: false,
    failMediaUpload: false,
    loseNextMediaResponse: false,
    media: [] as Media[],
    posts: [] as FixturePost[],
    // HTML of every stored data block, by name.
    data: {} as Record<string, string>,
    categories: SEED_CATEGORIES.map((c) => ({ ...c })),
    tags: [{ id: 3, name: "Kubernetes", slug: "kubernetes" }] as Term[],
    nextId: 100,
  };
  const expected = `Basic ${btoa(`${credentials.user}:${credentials.password}`)}`;
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/wp-json\/wp\/v2/, "");
    if (!state.authorized || req.headers.get("authorization") !== expected) {
      return json({ code: "rest_not_logged_in" }, 401);
    }
    const block = /^\/wp-json\/blog\/v1\/data\/([a-z-]+)$/.exec(url.pathname)?.[1];
    if (block !== undefined && req.method === "POST") {
      if (!DATA_BLOCKS.includes(block)) return json({ code: "rest_invalid_param" }, 400);
      state.data[block] = DataInputSchema.parse(await req.json()).html;
      return json({ name: block });
    }
    if (path === "/users/me") return json({ id: WRITER_ID });
    if (path === "/media" && req.method === "GET") {
      if (state.failMediaLookup) return json({ code: "unavailable" }, 503);
      return json(state.media.filter((m) => m.slug === url.searchParams.get("slug")));
    }
    if (path === "/media" && req.method === "POST") {
      if (state.failMediaUpload) return json({ code: "upload_failed" }, 500);
      const form = await req.formData();
      const fields = z
        .object({
          slug: z.string(),
          alt_text: z.string(),
          caption: z.string(),
          file: z.instanceof(Blob),
        })
        .parse(Object.fromEntries(form));
      const media = {
        ...fields,
        id: state.nextId++,
        source_url: `${url.origin}/uploads/${fields.slug}.webp`,
      };
      state.media.push(media);
      if (state.loseNextMediaResponse) {
        state.loseNextMediaResponse = false;
        return json({ code: "lost_upload_response" }, 500);
      }
      return json(media, 201);
    }
    const taxonomy = /^\/(categories|tags)$/.exec(path)?.[1];
    if (taxonomy === "categories" || taxonomy === "tags") {
      const terms = taxonomy === "categories" ? state.categories : state.tags;
      if (req.method === "GET") {
        const search = url.searchParams.get("search")?.toLowerCase() ?? "";
        return json(terms.filter((t) => t.name.toLowerCase().includes(search)));
      }
      if (taxonomy === "categories") {
        return json({ code: "rest_cannot_create" }, 403);
      }
      const input = TermInputSchema.parse(await req.json());
      if (terms.some((t) => t.name.toLowerCase() === input.name.toLowerCase())) {
        return json({ code: "term_exists" }, 400);
      }
      const term = { id: state.nextId++, name: input.name, slug: input.slug ?? input.name };
      terms.push(term);
      return json(term, 201);
    }
    if (path === "/posts" && req.method === "GET") {
      return json(state.posts.filter((p) => p.slug === url.searchParams.get("slug")));
    }
    if (path === "/posts") {
      const { featured_media, ...input } = PostInputSchema.parse(await req.json());
      const slug = input.slug ?? "untitled";
      const post: FixturePost = {
        ...input,
        ...(featured_media && { featured_media }),
        id: state.nextId++,
        author: WRITER_ID,
        slug: state.posts.some((p) => p.slug === slug) ? `${slug}-2` : slug,
        date_gmt: input.date_gmt ?? null,
      };
      state.posts.push(post);
      if (state.loseNextCreateResponse) {
        state.loseNextCreateResponse = false;
        return json({ code: "internal_server_error" }, 500);
      }
      return json(post, 201);
    }
    const update = /^\/posts\/(\d+)$/.exec(path)?.[1];
    const post = state.posts.find((p) => String(p.id) === update);
    if (post && req.method === "GET") return json({ ...post, link: `${url.origin}/${post.slug}/` });
    if (post && req.method === "POST") {
      const input = PostInputSchema.parse(await req.json());
      Object.assign(post, {
        title: input.title,
        excerpt: input.excerpt,
        content: input.content,
        categories: input.categories,
        tags: input.tags,
        ...(input.featured_media && { featured_media: input.featured_media }),
      });
      return json(post);
    }
    return json({ code: "rest_no_route" }, 404);
  }

  return { state, handle, writerId: WRITER_ID };
}
