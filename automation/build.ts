import { cp, mkdir, rm, symlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { Build } from "../src/core";
import { WorkerError } from "./http";

export async function buildSite(build: Build, signal: AbortSignal) {
  const project = `${build.directory}.project`;
  await mkdir(project, { recursive: true });
  try {
    for (const path of [
      "astro.config.ts",
      "package.json",
      "tsconfig.json",
      "src",
      "public",
      "db",
    ]) {
      await cp(resolve(path), join(project, path), { recursive: true });
    }
    await symlink(resolve("node_modules"), join(project, "node_modules"));
    const child = Bun.spawn([process.execPath, "run", "build"], {
      cwd: project,
      env: {
        ...process.env,
        BLOG_ARTICLES_FILE: build.articlesPath,
        BLOG_BUILD_OUT: build.outputDir,
        BLOG_BUILD_CACHE: join(project, ".astro"),
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      signal,
      timeout: 300000,
    });
    const code = await child.exited;
    if (code !== 0) throw new WorkerError("static-build-failed");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}
