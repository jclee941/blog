import type { APIRoute } from "astro";
import { canonicalUrl } from "../components/site-data";

export const GET: APIRoute = () => {
  const sitemapUrl = canonicalUrl("/sitemap.xml");
  const body = ["User-agent: *", "Allow: /", `Sitemap: ${sitemapUrl}`, ""].join("\n");

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
};
