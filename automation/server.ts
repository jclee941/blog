import { access, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve, sep } from "node:path";
import { currentRelease } from "../src/core/releases";
import { settings } from "./config";
import type { Settings } from "./config";

export function serve(env: Settings) {
  return Bun.serve({
    hostname: "0.0.0.0",
    port: env.PORT,
    async fetch(req) {
      if (!["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 405 });
      const pathname = new URL(req.url).pathname;
      if (pathname === "/healthz") return new Response(req.method === "HEAD" ? null : "ok");
      let root: string | undefined;
      try {
        root = currentRelease(env.BLOG_DATA_DIR)?.directory ?? env.BLOG_INITIAL_SITE;
        if (pathname === "/readyz") {
          const path = join(root, "index.html");
          if (!(await Bun.file(path).exists()) || !(await lstat(path)).isFile()) {
            return new Response(null, { status: 503 });
          }
          await access(path, constants.R_OK);
          return new Response(null, { status: 200 });
        }
        const decoded = decodeURIComponent(pathname);
        if (decoded.includes("\0")) return new Response(null, { status: 400 });
        const parts = decoded.split("/").filter(Boolean);
        if (
          parts.some(
            (p) =>
              p.startsWith(".") ||
              ["sources", "drafts", "approved", "backups", "work", "releases"].includes(p),
          ) ||
          /(?:\.sqlite(?:-wal|-shm)?|\.json|\.env|\.md)$/i.test(decoded)
        ) {
          return new Response(null, { status: 404 });
        }
        const candidate = resolve(root, `.${decoded}`);
        if (!candidate.startsWith(`${resolve(root)}${sep}`) && candidate !== resolve(root)) {
          return new Response(null, { status: 404 });
        }
        let path = candidate;
        for (let depth = 0; depth < parts.length; depth++) {
          // Check each path component: realpath alone would allow symlinks inside public.
          const component = join(root, ...parts.slice(0, depth + 1));
          if ((await lstat(component)).isSymbolicLink()) return new Response(null, { status: 404 });
        }
        if ((await lstat(path)).isDirectory()) path = join(path, "index.html");
        if ((await lstat(path)).isSymbolicLink()) return new Response(null, { status: 404 });
        const canonical = await realpath(path);
        if (!canonical.startsWith(`${await realpath(root)}${sep}`)) {
          return new Response(null, { status: 404 });
        }
        const file = Bun.file(path);
        if (!(await file.exists())) return new Response(null, { status: 404 });
        return new Response(req.method === "HEAD" ? null : file, {
          headers: {
            "Content-Type": file.type,
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch (error) {
        if (error instanceof URIError) return new Response(null, { status: 400 });
        if (root && error instanceof Error && "code" in error && error.code === "ENOENT") {
          const fallback = Bun.file(join(root, "404.html"));
          return new Response(
            req.method === "HEAD" ? null : (await fallback.exists()) ? fallback : "Not found",
            { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
        console.error(JSON.stringify({ event: "http-failed", code: "public-root-unavailable" }));
        return new Response(null, { status: 503 });
      }
    },
  });
}
if (import.meta.main) serve(settings());
