import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ArticlesSchema, HashSchema, ReleaseIdSchema } from "./schema";
import type { Article, Lease, ReleaseId } from "./schema";
import type { State } from "./state";
import type { ContentStore } from "./content";
import { dataPaths, digest, durableWrite, readJson, syncPath, treeHash } from "./files";
import { StorageError } from "./errors";

const ManifestSchema = z
  .strictObject({
    id: ReleaseIdSchema,
    articlesHash: HashSchema,
    publicHash: HashSchema,
  })
  .readonly();
const ReleaseRowSchema = z
  .object({
    id: ReleaseIdSchema,
    status: z.enum(["building", "prepared", "active", "retired", "aborted"]),
    created_at: z.number(),
    manifest: z.string().nullable(),
    articles_hash: HashSchema,
  })
  .readonly();
export type Release = z.infer<typeof ReleaseRowSchema>;
export type Build = {
  readonly id: ReleaseId;
  readonly directory: string;
  readonly articlesPath: string;
  readonly outputDir: string;
};

/** No database or secret access is needed by the HTTP server. */
export function currentRelease(
  root: string,
): { readonly id: ReleaseId; readonly directory: string } | null {
  const paths = dataPaths(root);
  let pointer: string;
  try {
    pointer = readlinkSync(paths.current);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const parsed = ReleaseIdSchema.safeParse(pointer.replace(/^releases\//, ""));
  if (!parsed.success || pointer !== `releases/${parsed.data}`) {
    throw new StorageError("corrupt-release", "Current pointer is not a relative release path");
  }
  const directory = join(paths.releases, parsed.data, "public");
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    throw new StorageError("corrupt-release", "Current public release is missing");
  }
  return { id: parsed.data, directory };
}

/** An absent build snapshot intentionally produces an editorial-only initial site. */
export function loadBuildArticles(path = process.env["BLOG_ARTICLES_FILE"]): readonly Article[] {
  return path ? ArticlesSchema.parse(readJson(path)) : [];
}

export class ReleaseStore {
  constructor(
    private readonly state: State,
    private readonly content: ContentStore,
  ) {}

  get(id: ReleaseId): Release | null {
    const row = this.state.db.query("SELECT * FROM releases WHERE id = ?").get(id);
    return row ? ReleaseRowSchema.parse(row) : null;
  }

  active(): Release | null {
    const row = this.state.db.query("SELECT * FROM releases WHERE status = 'active'").get();
    return row ? ReleaseRowSchema.parse(row) : null;
  }

  begin(lease: Lease): Build {
    return this.state.write(lease, () => {
      const id = ReleaseIdSchema.parse(randomUUID());
      const directory = join(this.state.paths.work, id);
      mkdirSync(directory);
      const articlesPath = join(directory, "articles.json");
      const outputDir = join(directory, "public");
      const document = JSON.stringify(this.content.listApproved());
      durableWrite(articlesPath, document);
      syncPath(this.state.paths.work);
      this.state.db
        .query("INSERT INTO releases VALUES (?, 'building', ?, NULL, ?)")
        .run(id, this.state.now(), digest(document));
      return { id, directory, articlesPath, outputDir };
    });
  }

  prepare(lease: Lease, id: ReleaseId): Release {
    return this.state.write(lease, () => {
      const release = this.get(id);
      if (!release) throw new StorageError("missing", "Release does not exist");
      switch (release.status) {
        case "prepared":
          this.verify(id);
          return release;
        case "building":
          break;
        case "active":
        case "retired":
        case "aborted":
          throw new StorageError("invalid-transition", "Only a built release can be prepared");
        default:
          return assertNever(release.status);
      }
      const directory = join(this.state.paths.work, id);
      const articlesFile = join(directory, "articles.json");
      if (digest(readFileSync(articlesFile)) !== release.articles_hash) {
        throw new StorageError("corrupt-release", "Build changed its approved article snapshot");
      }
      const articles = loadBuildArticles(articlesFile);
      const output = join(directory, "public");
      const required = [
        "index.html",
        "404.html",
        "about/index.html",
        "privacy/index.html",
        "rss.xml",
        "sitemap.xml",
        "robots.txt",
        ...["developer-tools", "server-operation", "automation"].map(
          (category) => `category/${category}/index.html`,
        ),
        ...articles.map((article) => `articles/${article.slug}/index.html`),
      ];
      for (const path of required) {
        const full = join(output, path);
        if (!existsSync(full) || !lstatSync(full).isFile() || lstatSync(full).size === 0) {
          throw new StorageError(
            "corrupt-release",
            `Required public file is missing or empty: ${path}`,
          );
        }
      }
      const manifest = ManifestSchema.parse({
        id,
        articlesHash: digest(readFileSync(articlesFile)),
        publicHash: treeHash(output),
      });
      durableWrite(join(directory, "manifest.json"), JSON.stringify(manifest));
      syncPath(directory);
      renameSync(directory, join(this.state.paths.releases, id));
      syncPath(this.state.paths.work);
      syncPath(this.state.paths.releases);
      this.state.db
        .query("UPDATE releases SET status='prepared', manifest=? WHERE id=?")
        .run(JSON.stringify(manifest), id);
      return ReleaseRowSchema.parse(
        this.state.db.query("SELECT * FROM releases WHERE id=?").get(id),
      );
    });
  }

  private verify(id: ReleaseId): void {
    const release = this.get(id);
    if (!release?.manifest)
      throw new StorageError("corrupt-release", "Release has no committed manifest");
    const directory = join(this.state.paths.releases, id);
    const manifest = ManifestSchema.parse(readJson(join(directory, "manifest.json")));
    if (
      JSON.stringify(manifest) !== release.manifest ||
      manifest.id !== id ||
      manifest.articlesHash !== digest(readFileSync(join(directory, "articles.json"))) ||
      manifest.publicHash !== treeHash(join(directory, "public"))
    ) {
      throw new StorageError("corrupt-release", "Release integrity failed");
    }
  }

  promote(lease: Lease, id: ReleaseId): Release {
    return this.state.write(lease, () => {
      const release = this.get(id);
      if (!release) throw new StorageError("missing", "Release does not exist");
      switch (release.status) {
        case "active":
          if (currentRelease(this.state.paths.root)?.id !== id) {
            throw new StorageError("corrupt-release", "Active row and current pointer disagree");
          }
          return release;
        case "prepared":
          break;
        case "building":
        case "retired":
        case "aborted":
          throw new StorageError("invalid-transition", "Only a prepared release can be promoted");
        default:
          return assertNever(release.status);
      }
      this.verify(id);
      const temporary = join(this.state.paths.root, `current.${id}.tmp`);
      if (existsSync(temporary)) unlinkSync(temporary);
      symlinkSync(`releases/${id}`, temporary);
      renameSync(temporary, this.state.paths.current);
      syncPath(this.state.paths.root);
      // Pointer durability precedes SQLite commit. Recovery rolls SQLite forward after a crash.
      this.state.db.query("UPDATE releases SET status='retired' WHERE status='active'").run();
      this.state.db.query("UPDATE releases SET status='active' WHERE id=?").run(id);
      return ReleaseRowSchema.parse(
        this.state.db.query("SELECT * FROM releases WHERE id=?").get(id),
      );
    });
  }

  recover(lease: Lease): Release | null {
    return this.state.write(lease, () => {
      const pointer = currentRelease(this.state.paths.root);
      if (pointer) {
        this.verify(pointer.id);
        const release = this.get(pointer.id);
        if (!release) {
          throw new StorageError("corrupt-release", "Pointer does not name a recoverable release");
        }
        switch (release.status) {
          case "prepared":
          case "active":
            break;
          case "building":
          case "retired":
          case "aborted":
            throw new StorageError(
              "corrupt-release",
              "Pointer does not name a recoverable release",
            );
          default:
            return assertNever(release.status);
        }
        this.state.db
          .query("UPDATE releases SET status='retired' WHERE status='active' AND id != ?")
          .run(pointer.id);
        this.state.db.query("UPDATE releases SET status='active' WHERE id=?").run(pointer.id);
      } else if (this.active()) {
        throw new StorageError("corrupt-release", "Active release lost its current pointer");
      }
      this.state.db
        .query("UPDATE releases SET status='aborted' WHERE status IN ('building','prepared')")
        .run();
      return this.active();
    });
  }
}

function assertNever(value: never): never {
  throw new StorageError("invalid-transition", `Unknown release variant: ${String(value)}`);
}
