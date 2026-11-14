import type { APIRoute, GetStaticPaths } from "astro";
import { resolveAdsTxt } from "../components/site-data";

// A static endpoint cannot return a conditional 404, so the only root file served from this
// dynamic route is ads.txt, and it is generated only when a valid publisher ID is configured.
export const getStaticPaths = (() =>
  resolveAdsTxt() === null ? [] : [{ params: { file: "ads.txt" } }]) satisfies GetStaticPaths;

export const GET: APIRoute = () =>
  new Response(resolveAdsTxt(), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
