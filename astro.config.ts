import { defineConfig } from "astro/config";
import { resolve } from "node:path";

export default defineConfig({
  site: process.env["SITE_URL"] ?? "https://blog.jclee.me",
  output: "static",
  outDir: resolve(process.env["BLOG_BUILD_OUT"] ?? "dist"),
  cacheDir: process.env["BLOG_BUILD_CACHE"] ?? "./.astro",
  trailingSlash: "always",
  build: { format: "directory" },
  server: { host: "0.0.0.0", port: 4321 },
});
