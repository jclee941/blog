import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ArticleSchema,
  HashSchema,
  SourceIdSchema,
  SourceInputSchema,
  SourceSchema,
  IntegrationSchema,
  ReportSchema,
} from "./schema";
import type { Article, ArticleId, Integration, Lease, Report, Source, SourceId } from "./schema";
import { digest, durableWrite, readJson } from "./files";
import { StorageError } from "./errors";
import type { State } from "./state";

const RevisionSchema = z.object({ revision: HashSchema });

export class ContentStore {
  constructor(private readonly state: State) {}

  saveSource(lease: Lease, input: unknown) {
    const source = SourceInputSchema.parse(input);
    const contentHash = digest(source.content);
    const id = SourceIdSchema.parse(digest(`${source.url}\n${contentHash}`));
    return this.state.write(lease, () => {
      const existing = this.getSource(id);
      if (existing) return existing;
      const snapshot = SourceSchema.parse({ ...source, id, contentHash });
      durableWrite(join(this.state.paths.sources, `${id}.json`), JSON.stringify(snapshot));
      this.state.db
        .query("INSERT INTO sources VALUES (?, ?, ?, ?)")
        .run(id, source.url, contentHash, source.fetchedAt);
      return snapshot;
    });
  }

  getSource(id: SourceId) {
    const row = this.state.db.query("SELECT id FROM sources WHERE id = ?").get(id);
    if (!row) return null;
    const source = SourceSchema.parse(readJson(join(this.state.paths.sources, `${id}.json`)));
    if (
      source.id !== id ||
      digest(source.content) !== source.contentHash ||
      SourceIdSchema.parse(digest(`${source.url}\n${source.contentHash}`)) !== id
    ) {
      throw new StorageError("provenance", "Source snapshot integrity failed");
    }
    return source;
  }

  listSources(): readonly Source[] {
    return this.state.db
      .query("SELECT id FROM sources ORDER BY fetched_at DESC, id")
      .all()
      .map((row) => {
        const { id } = z.object({ id: SourceIdSchema }).parse(row);
        const source = this.getSource(id);
        if (!source) throw new StorageError("missing", "Source disappeared");
        return source;
      });
  }

  saveDraft(lease: Lease, input: unknown): Article {
    const article = ArticleSchema.parse(input);
    this.state.write(lease, () => {
      const document = JSON.stringify(article);
      const revision = digest(document);
      durableWrite(join(this.state.paths.drafts, `${revision}.json`), document);
      this.state.db
        .query(
          "INSERT INTO drafts VALUES (?, ?) ON CONFLICT(article_id) DO UPDATE SET revision=excluded.revision",
        )
        .run(article.id, revision);
    });
    return article;
  }

  getDraft(id: ArticleId): Article | null {
    const row = this.state.db.query("SELECT revision FROM drafts WHERE article_id = ?").get(id);
    if (!row) return null;
    return this.readArticle(this.state.paths.drafts, RevisionSchema.parse(row).revision);
  }

  approve(lease: Lease, input: unknown): Article {
    const article = ArticleSchema.parse(input);
    return this.state.write(lease, () => {
      this.checkProvenance(article);
      const previous = this.getArticle(article.id);
      if (
        previous &&
        (previous.slug !== article.slug ||
          previous.publishedAt !== article.publishedAt ||
          Date.parse(previous.updatedAt) > Date.parse(article.updatedAt))
      ) {
        throw new StorageError(
          "conflict",
          "An update must preserve its URL and original publication date",
        );
      }
      const bodyHash = digest(article.markdown);
      const collision = this.state.db
        .query("SELECT id FROM articles WHERE (slug = ? OR body_hash = ?) AND id != ?")
        .get(article.slug, bodyHash, article.id);
      if (collision) throw new StorageError("conflict", "Duplicate slug or article body");
      const document = JSON.stringify(article);
      const revision = digest(document);
      durableWrite(join(this.state.paths.approved, `${revision}.json`), document);
      this.state.db
        .query(
          "INSERT INTO articles VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, body_hash=excluded.body_hash, updated_at=excluded.updated_at",
        )
        .run(article.id, article.slug, revision, bodyHash, article.publishedAt, article.updatedAt);
      return article;
    });
  }

  private checkProvenance(article: Article): void {
    if (Date.parse(article.updatedAt) > this.state.now()) {
      throw new StorageError("provenance", "Article dates cannot be in the future");
    }
    // Rendering forbids raw HTML. Network link/factual checks belong to the publication lane.
    if (/<\/?[a-z][^>]*>|<!--|!\[|(?:javascript|data|vbscript)\s*:/i.test(article.markdown)) {
      throw new StorageError(
        "unsafe-content",
        "Raw HTML, images and unsafe URL schemes are forbidden",
      );
    }
    const citations = new Set<SourceId>();
    for (const citation of article.sources) {
      const source = this.getSource(citation.sourceId);
      if (
        !source ||
        source.url !== citation.url ||
        source.contentHash !== citation.contentHash ||
        source.title !== citation.title ||
        source.fetchedAt !== citation.fetchedAt ||
        citations.has(source.id)
      ) {
        throw new StorageError("provenance", "Citation does not match a unique stored source");
      }
      citations.add(source.id);
    }
    const evidenced = new Set<SourceId>();
    for (const evidence of article.evidence) {
      const source = this.getSource(evidence.sourceId);
      if (
        !source ||
        !citations.has(evidence.sourceId) ||
        !source.content.includes(evidence.quote)
      ) {
        throw new StorageError("provenance", "Evidence must quote a cited snapshot verbatim");
      }
      evidenced.add(evidence.sourceId);
    }
    if (evidenced.size !== citations.size)
      throw new StorageError("provenance", "Every citation needs evidence");
  }

  private readArticle(directory: string, revision: string): Article {
    const path = join(directory, `${revision}.json`);
    if (!existsSync(path)) throw new StorageError("missing", "Article revision is absent");
    const raw = readFileSync(path, "utf8");
    if (digest(raw) !== revision)
      throw new StorageError("provenance", "Article revision integrity failed");
    return ArticleSchema.parse(JSON.parse(raw));
  }

  getArticle(id: ArticleId): Article | null {
    const row = this.state.db.query("SELECT revision FROM articles WHERE id = ?").get(id);
    return row
      ? this.readArticle(this.state.paths.approved, RevisionSchema.parse(row).revision)
      : null;
  }

  listApproved(): readonly Article[] {
    return this.state.db
      .query("SELECT revision FROM articles ORDER BY published_at DESC, id")
      .all()
      .map((row) =>
        this.readArticle(this.state.paths.approved, RevisionSchema.parse(row).revision),
      );
  }

  saveIntegration(lease: Lease, input: unknown): void {
    const integration = IntegrationSchema.parse(input);
    this.state.write(lease, () => {
      this.state.db
        .query(
          "INSERT INTO integrations VALUES (?, ?) ON CONFLICT(provider) DO UPDATE SET document=excluded.document",
        )
        .run(integration.provider, JSON.stringify(integration));
    });
  }

  listIntegrations(): readonly Integration[] {
    return this.state.db
      .query("SELECT document FROM integrations ORDER BY provider")
      .all()
      .map((row) =>
        IntegrationSchema.parse(JSON.parse(z.object({ document: z.string() }).parse(row).document)),
      );
  }

  saveReport(lease: Lease, input: unknown) {
    const report = ReportSchema.parse(input);
    const id = digest(
      JSON.stringify([
        report.provider,
        report.periodStart,
        report.periodEnd,
        Object.entries(report.dimensions).sort(([left], [right]) => left.localeCompare(right)),
      ]),
    );
    this.state.write(lease, () => {
      this.state.db
        .query(
          "INSERT INTO reports VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
        )
        .run(id, JSON.stringify(report));
    });
    return id;
  }

  listReports(): readonly Report[] {
    return this.state.db
      .query("SELECT document FROM reports ORDER BY id")
      .all()
      .map((row) =>
        ReportSchema.parse(JSON.parse(z.object({ document: z.string() }).parse(row).document)),
      );
  }
}
