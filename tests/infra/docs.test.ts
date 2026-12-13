import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ENV_KEYS } from "../../automation/config";
import { root, shSync } from "../ci/sh";

function gitFiles(patterns: readonly string[]): string[] {
  const result = shSync(["git", "ls-files", ...patterns]);
  expect(result.code, result.err).toBe(0);
  return result.out
    .trim()
    .split("\n")
    .filter(Boolean)
    .filter((file) => existsSync(join(root, file)));
}

function renderManifests() {
  const result = shSync(["kubectl", "kustomize", "deploy/k3s"]);
  expect(result.code, result.err).toBe(0);
  const parsed: unknown = Bun.YAML.parse(result.out);
  return z
    .array(z.looseObject({ kind: z.string(), metadata: z.looseObject({ name: z.string() }) }))
    .parse(Array.isArray(parsed) ? parsed : [parsed]);
}

function section(markdown: string, heading: string): string {
  const escaped = RegExp.escape(heading);
  const match = new RegExp(`^## ${escaped}\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))`, "m").exec(
    markdown,
  );
  if (!match?.[1]) throw new Error(`section "## ${heading}" not found`);
  return match[1];
}

function tableRows(block: string): string[][] {
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
}

const docs = gitFiles(["*.md"])
  .filter((file) => !file.startsWith("prompts/"))
  .map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
const manifests = renderManifests();

describe("documentation single source of truth", () => {
  test("AGENTS.md SCHEDULED JOBS is the sole cron and deadline table and matches jobs.yaml", () => {
    const agents = docs.find((d) => d.file === "AGENTS.md");
    expect(agents).toBeDefined();
    const cronBody = section(agents?.text ?? "", "SCHEDULED JOBS");
    const documented = tableRows(cronBody).map((cells) => ({
      name: (cells[0] ?? "").replaceAll("`", ""),
      schedule: (cells[1] ?? "").replaceAll("`", ""),
      deadline: (cells[2] ?? "").replaceAll("`", ""),
    }));
    expect(documented.length).toBeGreaterThan(0);

    const CronJob = z.looseObject({
      kind: z.literal("CronJob"),
      metadata: z.looseObject({ name: z.string() }),
      spec: z.looseObject({
        schedule: z.string(),
        jobTemplate: z.looseObject({
          spec: z.looseObject({ activeDeadlineSeconds: z.number().int().positive() }),
        }),
      }),
    });
    const rendered = manifests
      .filter((d) => d.kind === "CronJob")
      .map((d) => CronJob.parse(d))
      .map((c) => ({
        name: c.metadata.name,
        schedule: c.spec.schedule,
        deadline: `${c.spec.jobTemplate.spec.activeDeadlineSeconds}s`,
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));

    expect(documented.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual(rendered);

    // No cron expression or job deadline literal may appear in any other doc or section.
    const cronExpr =
      /(?:^|[\s`(])(?:\*(?:\/\d+)?|\d+(?:[-,]\d+)*(?:\/\d+)?)\s+(?:\*(?:\/\d+)?|\d+(?:[-,]\d+)*(?:\/\d+)?)\s+\*\s+\*\s+(?:\*(?:\/\d+)?|\d+(?:[-,]\d+)*(?:\/\d+)?)(?=$|[\s`),.])/m;
    const deadlineExpr = /(?:active deadline|Job deadline)\s+\d+|\d+-second\s+(?:Job\s+)?deadline/i;
    for (const { file, text } of docs) {
      const target = file === "AGENTS.md" ? text.replace(cronBody, "") : text;
      expect(target, `${file} copied cron expression`).not.toMatch(cronExpr);
      expect(target, `${file} copied deadline literal`).not.toMatch(deadlineExpr);
    }
  });

  test("no tracked documentation names a concrete LLM or image model id", () => {
    const modelId =
      /\b(?:gemini-[a-z0-9.-]+|gpt-[0-9][a-z0-9.-]*|claude-(?:[0-9]|opus|sonnet|haiku|instant)[a-z0-9.-]*)\b/i;
    for (const { file, text } of docs) {
      // License / attribution repo links may include "claude-skills"; allow URL paths only.
      const withoutUrls = text.replace(/https?:\/\/\S+/g, "");
      expect(withoutUrls, `${file} names a model id`).not.toMatch(modelId);
    }
  });

  test("feed and outlet counts in documentation match config/feeds.json", () => {
    const { feeds } = z
      .object({ feeds: z.array(z.object({ outlet: z.string() })) })
      .parse(JSON.parse(readFileSync(join(root, "config/feeds.json"), "utf8")));
    const outlets = new Set(feeds.map((feed) => feed.outlet)).size;
    for (const { file, text } of docs) {
      for (const [, count = "0"] of text.matchAll(/\b(\d+)\s+feeds\b/g)) {
        expect(Number(count), `${file} feeds count`).toBe(feeds.length);
      }
      for (const [, feedCount = "0", outletCount = "0"] of text.matchAll(
        /\b(\d+)\s+feeds\s+across\s+(\d+)\s+outlets\b/g,
      )) {
        expect(Number(feedCount), `${file} feeds count`).toBe(feeds.length);
        expect(Number(outletCount), `${file} outlets count`).toBe(outlets);
      }
    }
  });

  test("ops/README.md Secrets table matches secretKeyRef, volumes, and imagePullSecrets in manifests", () => {
    const Pod = z.looseObject({
      imagePullSecrets: z.array(z.looseObject({ name: z.string() })).default([]),
      volumes: z
        .array(
          z.looseObject({
            secret: z.looseObject({ secretName: z.string() }).optional(),
          }),
        )
        .default([]),
      initContainers: z.array(z.unknown()).default([]),
      containers: z.array(z.unknown()),
    });
    const ContainerEnv = z.looseObject({
      env: z
        .array(
          z.looseObject({
            valueFrom: z
              .looseObject({
                secretKeyRef: z.looseObject({ name: z.string(), key: z.string() }).optional(),
              })
              .optional(),
          }),
        )
        .default([]),
    });

    const consumers = new Map<string, Set<string>>();
    const secretKeys = new Map<string, Set<string>>();
    const addConsumer = (secret: string, owner: string) => {
      const set = consumers.get(secret) ?? new Set<string>();
      set.add(owner);
      consumers.set(secret, set);
    };
    const addKey = (secret: string, key: string) => {
      const set = secretKeys.get(secret) ?? new Set<string>();
      set.add(key);
      secretKeys.set(secret, set);
    };

    const podFor = (doc: (typeof manifests)[number]) => {
      if (doc.kind === "CronJob") {
        return Pod.parse(
          z
            .looseObject({
              spec: z.looseObject({
                jobTemplate: z.looseObject({
                  spec: z.looseObject({ template: z.looseObject({ spec: z.unknown() }) }),
                }),
              }),
            })
            .parse(doc).spec.jobTemplate.spec.template.spec,
        );
      }
      if (["Deployment", "StatefulSet", "Job"].includes(doc.kind)) {
        return Pod.parse(
          z
            .looseObject({
              spec: z.looseObject({ template: z.looseObject({ spec: z.unknown() }) }),
            })
            .parse(doc).spec.template.spec,
        );
      }
      return null;
    };

    for (const doc of manifests) {
      const pod = podFor(doc);
      if (!pod) continue;
      const owner = doc.metadata.name;
      for (const s of pod.imagePullSecrets) addConsumer(s.name, owner);
      for (const v of pod.volumes) {
        if (v.secret) addConsumer(v.secret.secretName, owner);
      }
      for (const rawContainer of [...pod.initContainers, ...pod.containers]) {
        const container = ContainerEnv.parse(rawContainer);
        for (const e of container.env) {
          const ref = e.valueFrom?.secretKeyRef;
          if (ref) {
            addConsumer(ref.name, owner);
            addKey(ref.name, ref.key);
          }
        }
      }
    }

    const opsReadme = docs.find((d) => d.file === "ops/README.md");
    expect(opsReadme).toBeDefined();
    const secretsBlock = section(opsReadme?.text ?? "", "Operator-created Secrets (never in Git)");
    const rows = new Map<string, { keysCell: string; neededBy: Set<string> }>();
    for (const cells of tableRows(secretsBlock)) {
      const ns = (cells[0] ?? "").replaceAll("`", "");
      if (ns !== "blog") continue;
      const name = /^`([a-z0-9-]+)`/.exec(cells[1] ?? "")?.[1] ?? "";
      const keysCell = cells[2] ?? "";
      const neededBy = new Set(
        [...(cells[3] ?? "").matchAll(/`(blog-[a-z0-9-]+)`/g)].map((m) => m[1] ?? ""),
      );
      if (name) rows.set(name, { keysCell, neededBy });
    }

    for (const [secret, expectedConsumers] of consumers) {
      const row = rows.get(secret);
      expect(row, `missing secret ${secret} in ops/README.md`).toBeDefined();
      expect([...(row?.neededBy ?? [])].toSorted(), `consumers of ${secret}`).toEqual(
        [...expectedConsumers].toSorted(),
      );
      for (const key of secretKeys.get(secret) ?? []) {
        expect(row?.keysCell, `key ${key} of ${secret}`).toContain(`\`${key}\``);
      }
    }
    for (const [secret, row] of rows) {
      if (row.neededBy.size > 0) {
        expect(consumers.has(secret), `stale consumers on ${secret}`).toBe(true);
      }
    }
  });

  test("automation/README.md owns the sole ENV_KEYS table and references real failure codes", () => {
    const readme = docs.find((d) => d.file === "automation/README.md");
    expect(readme).toBeDefined();
    const configSection = section(readme?.text ?? "", "Configuration");
    const keys = tableRows(configSection).map((cells) => (cells[0] ?? "").replaceAll("`", ""));
    expect(new Set(keys).size, "duplicate keys in automation/README.md").toBe(keys.length);
    expect(keys.toSorted()).toEqual([...ENV_KEYS].toSorted());

    const envKeySet = new Set(ENV_KEYS);
    for (const { file, text } of docs) {
      if (file === "automation/README.md") continue;
      for (const line of text.split("\n")) {
        const key = /^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/.exec(line)?.[1];
        if (key !== undefined) {
          expect(envKeySet.has(key), `${file} duplicates env table row ${key}`).toBe(false);
        }
      }
    }

    const codeFiles = gitFiles([
      "automation/**",
      "src/core/**",
      "deploy/**",
      "config/**",
      "package.json",
    ]);
    const corpus = codeFiles.map((f) => readFileSync(join(root, f), "utf8")).join("\n");
    const placeholders = new Set(["article-id", "job-key", "unique-job-key", "force-new"]);
    for (const [, code = ""] of (readme?.text ?? "").matchAll(/`([a-z]+(?:-[a-z0-9]+)+)`/g)) {
      if (placeholders.has(code)) continue;
      if (
        /^(?:wordpress-|article-image-|opendata-|daily-limit|too-few-|no-eligible|all-candidates|service-key|candidate-rejected|source-broadening)/.test(
          code,
        )
      ) {
        expect(corpus, `code "${code}" in automation/README.md`).toContain(code);
      }
    }
  });

  test("AGENTS.md hierarchy stays timeless, CODE MAP symbols are exported, and file lists are complete", () => {
    const agentDocs = docs.filter((d) => d.file === "AGENTS.md" || d.file.endsWith("/AGENTS.md"));
    for (const { file, text } of agentDocs) {
      expect(text, `${file} generator date/commit header`).not.toMatch(
        /^\*\*(?:Generated|Commit|Branch):/m,
      );
      expect(text, `${file} ref count`).not.toMatch(/referenced \d+x/);
      expect(text, `${file} module count`).not.toMatch(/\d+ modules\b/);
      expect(text, `${file} complexity score`).not.toMatch(/\bscore ~?\d+\b/);
      expect(text, `${file} Refs column`).not.toContain("| Refs |");
    }

    const rootAgents = agentDocs.find((d) => d.file === "AGENTS.md");
    expect(rootAgents).toBeDefined();
    for (const cells of tableRows(section(rootAgents?.text ?? "", "CODE MAP"))) {
      const symbol = (cells[0] ?? "").replaceAll("`", "");
      const location = (cells[2] ?? "").replaceAll("`", "");
      const source = readFileSync(join(root, location), "utf8");
      expect(source, `exported ${symbol} in ${location}`).toMatch(
        new RegExp(
          `\\bexport\\s+(?:async\\s+)?(?:function|class|const|type)\\s+${RegExp.escape(symbol)}\\b`,
        ),
      );
    }

    const automationAgents = agentDocs.find((d) => d.file === "automation/AGENTS.md")?.text ?? "";
    for (const file of gitFiles(["automation/*.ts"])) {
      expect(automationAgents, file).toContain(basename(file));
    }
    const coreAgents = agentDocs.find((d) => d.file === "src/core/AGENTS.md")?.text ?? "";
    for (const file of gitFiles(["src/core/*.ts"])) {
      expect(coreAgents, file).toContain(basename(file));
    }
    const testsAgents = agentDocs.find((d) => d.file === "tests/AGENTS.md")?.text ?? "";
    for (const file of gitFiles([
      "tests/automation/*fixture*.ts",
      "tests/automation/cli-process.ts",
      "tests/automation/opendata-samples.ts",
    ])) {
      expect(testsAgents, file).toContain(basename(file));
    }
    const cicdAgents = agentDocs.find((d) => d.file === ".cicd/AGENTS.md")?.text ?? "";
    for (const file of gitFiles([".cicd/*.sh", ".cicd/*.ts"])) {
      expect(cicdAgents, file).toContain(basename(file));
    }
    const k3sAgents = agentDocs.find((d) => d.file === "deploy/k3s/AGENTS.md")?.text ?? "";
    for (const file of gitFiles(["deploy/k3s/*.yaml"])) {
      expect(k3sAgents, file).toContain(basename(file));
    }
  });
});
