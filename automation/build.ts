import { cp, mkdir, rm, stat, symlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { dataPaths } from "../src/core";
import type { Build, ReleaseId } from "../src/core";
import { WorkerError } from "./http";

const PROJECT_FILES = ["astro.config.ts", "package.json", "tsconfig.json", "src", "public", "db"];
// Build-time environment that changes public output (astro.config.ts and src/components/site-data.ts).
const SITE_ENV = [
  "SITE_URL",
  "ADSENSE_ENABLED",
  "ADSENSE_PUBLISHER_ID",
  "GOOGLE_SITE_VERIFICATION",
];
// Written beside articles.json, outside public/, so prepare moves it into releases/<id>/ unserved.
const IDENTITY_FILE = "build-identity";

/** sha256 of the copied site project, the dependency lockfile and the site-affecting environment. */
export async function buildIdentity(): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for (const path of [...PROJECT_FILES, "bun.lock"]) {
    const files = (await stat(resolve(path))).isDirectory()
      ? (await Array.fromAsync(new Bun.Glob("**").scan({ cwd: resolve(path), dot: true })))
          .map((file) => join(path, file))
          .sort()
      : [path];
    for (const file of files) {
      hash
        .update(`${file}\0`)
        .update(await Bun.file(resolve(file)).bytes())
        .update("\0");
    }
  }
  hash.update(JSON.stringify(SITE_ENV.map((name) => process.env[name] ?? "")));
  return hash.digest("hex");
}

/** Identity recorded by the build that produced a release; null for releases built before it existed. */
export async function releaseIdentity(root: string, id: ReleaseId): Promise<string | null> {
  const file = Bun.file(join(dataPaths(root).releases, id, IDENTITY_FILE));
  return (await file.exists()) ? await file.text() : null;
}

export async function buildSite(build: Build, signal: AbortSignal) {
  const project = `${build.directory}.project`;
  const identity = await buildIdentity();
  await mkdir(project, { recursive: true });
  try {
    for (const path of PROJECT_FILES) {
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
    await Bun.write(join(build.directory, IDENTITY_FILE), identity);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}
