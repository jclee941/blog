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
};
type Term = { readonly id: number; readonly name: string; readonly slug: string };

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
});
const TermInputSchema = z.object({ name: z.string().min(1), slug: z.string().optional() });

/** In-memory WordPress REST subset (wp/v2 posts, categories, tags, users/me) behind Basic auth. */
export function wordpressFixture(credentials: {
  readonly user: string;
  readonly password: string;
}) {
  const state = {
    authorized: true,
    // An author-role account may not create categories.
    forbidCategoryCreate: false,
    // Store the next created post, then answer 500 as if the response were lost.
    loseNextCreateResponse: false,
    posts: [] as FixturePost[],
    categories: [{ id: 7, name: "자동화", slug: "jadonghwa" }] as Term[],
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
    if (path === "/users/me") return json({ id: WRITER_ID });
    const taxonomy = /^\/(categories|tags)$/.exec(path)?.[1];
    if (taxonomy === "categories" || taxonomy === "tags") {
      const terms = taxonomy === "categories" ? state.categories : state.tags;
      if (req.method === "GET") {
        const search = url.searchParams.get("search")?.toLowerCase() ?? "";
        return json(terms.filter((t) => t.name.toLowerCase().includes(search)));
      }
      if (taxonomy === "categories" && state.forbidCategoryCreate) {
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
      const input = PostInputSchema.parse(await req.json());
      const slug = input.slug ?? "untitled";
      const post: FixturePost = {
        ...input,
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
    if (post && req.method === "POST") {
      const input = PostInputSchema.parse(await req.json());
      Object.assign(post, {
        title: input.title,
        excerpt: input.excerpt,
        content: input.content,
        categories: input.categories,
        tags: input.tags,
      });
      return json(post);
    }
    return json({ code: "rest_no_route" }, 404);
  }

  return { state, handle, writerId: WRITER_ID };
}
