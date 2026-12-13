// What production runs from deploy/k3s/wordpress, read from the rendered root so that
// .cicd/wordpress-check.sh checks each file inside the image, user and mounts of the containers
// that run it, with the interpreter their command names:
//   bun tests/wordpress/plan.ts <dir>
// writes the ConfigMaps generated from deploy/k3s/wordpress under <dir> as the kubelet mounts them
// (0644 files) and prints one target per image as JSON.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { must } from "../ci/sh";

// The ConfigMaps generated from deploy/k3s/wordpress (kustomization.yaml).
const ASSETS = /^blog-wordpress-/;
// The image's wp-config-docker.php evaluates this blog-wordpress-env value as PHP code.
const CONFIG_EXTRA = "WORDPRESS_CONFIG_EXTRA";

const Container = z.looseObject({
  image: z.string(),
  command: z.array(z.string()).optional(),
  envFrom: z
    .array(z.looseObject({ configMapRef: z.looseObject({ name: z.string() }).optional() }))
    .default([]),
  volumeMounts: z
    .array(
      z.looseObject({ name: z.string(), mountPath: z.string(), subPath: z.string().optional() }),
    )
    .default([]),
});
const Pod = z.looseObject({
  securityContext: z
    .looseObject({
      runAsUser: z.number().optional(),
      runAsGroup: z.number().optional(),
      sysctls: z.array(z.strictObject({ name: z.string(), value: z.string() })).default([]),
    })
    .default({ sysctls: [] }),
  initContainers: z.array(Container).default([]),
  containers: z.array(Container),
  volumes: z
    .array(
      z.looseObject({
        name: z.string(),
        configMap: z
          .looseObject({ name: z.string(), items: z.array(z.unknown()).optional() })
          .optional(),
        emptyDir: z.looseObject({}).optional(),
        persistentVolumeClaim: z.looseObject({}).optional(),
      }),
    )
    .default([]),
});
const Template = z.looseObject({ spec: Pod });
const Doc = z.looseObject({ kind: z.string(), metadata: z.looseObject({ name: z.string() }) });
const ConfigMap = Doc.extend({ data: z.record(z.string(), z.string()).default({}) });
const Workload = Doc.extend({ spec: z.looseObject({ template: Template }) });
const CronJob = Doc.extend({
  spec: z.looseObject({
    jobTemplate: z.looseObject({ spec: z.looseObject({ template: Template }) }),
  }),
});

type Pod = z.infer<typeof Pod>;
type Container = z.infer<typeof Container>;

export type Target = {
  readonly image: string;
  // `docker run` options that give a container the pods' user, sysctls, ConfigMap files and
  // scratch volumes (emptyDir and claims, empty here).
  readonly run: readonly string[];
  readonly mounts: readonly { readonly source: string; readonly target: string }[];
  // Container paths of every mounted PHP file, every script a container runs with php, and
  // php.ini; host paths of evaluated PHP code.
  readonly php: readonly string[];
  readonly ini: readonly string[];
  readonly evals: readonly string[];
  // [interpreter, script] of every other container command that runs a mounted file.
  readonly scripts: readonly (readonly [string, string])[];
  // The mounted mu-plugins directory, which WordPress loads on every request.
  readonly plugins: string | null;
  // When a container runs the image's own command (Apache): the MaxRequestWorkers in force.
  readonly apache: number | null;
};

type Draft = {
  readonly user: string;
  readonly run: Set<string>;
  readonly mounts: Map<string, string>;
  readonly files: Map<string, string>;
  readonly evals: Set<string>;
  readonly scripts: Map<string, readonly [string, string]>;
  apache: boolean;
};

function pods(docs: readonly unknown[]): Pod[] {
  return docs.flatMap((doc) => {
    const { kind } = Doc.parse(doc);
    if (kind === "CronJob") return [CronJob.parse(doc).spec.jobTemplate.spec.template.spec];
    if (["StatefulSet", "Deployment", "Job"].includes(kind))
      return [Workload.parse(doc).spec.template.spec];
    return [];
  });
}

// Values of an Apache directive in file order; comments and indentation are ignored.
export function directive(conf: string, name: string): string[] {
  return [...conf.matchAll(new RegExp(`^[ \\t]*${name}[ \\t]+(.+?)[ \\t]*$`, "gm"))].map(
    (m) => m[1] ?? "",
  );
}

export async function plan(dir: string): Promise<Target[]> {
  const parsed: unknown = Bun.YAML.parse(await must(["kubectl", "kustomize", "deploy/k3s"]));
  const docs = Array.isArray(parsed) ? parsed : [parsed];
  const maps = new Map(
    docs
      .filter((d) => Doc.parse(d).kind === "ConfigMap")
      .map((d) => ConfigMap.parse(d))
      .filter((c) => ASSETS.test(c.metadata.name))
      .map((c) => [c.metadata.name, c.data]),
  );
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  for (const [name, data] of maps) {
    mkdirSync(join(dir, name));
    chmodSync(join(dir, name), 0o755);
    for (const [key, value] of Object.entries(data)) {
      writeFileSync(join(dir, name, key), value);
      chmodSync(join(dir, name, key), 0o644);
    }
  }

  const drafts = new Map<string, Draft>();
  const add = (pod: Pod, c: Container) => {
    const assets = c.volumeMounts.flatMap((m) => {
      const map = pod.volumes.find((v) => v.name === m.name)?.configMap;
      return map !== undefined && ASSETS.test(map.name) ? [{ ...m, map }] : [];
    });
    const evaluated = c.envFrom.flatMap((e) => {
      const name = e.configMapRef?.name ?? "";
      return CONFIG_EXTRA in (maps.get(name) ?? {}) ? [join(dir, name, CONFIG_EXTRA)] : [];
    });
    if (assets.length === 0 && evaluated.length === 0) return;

    const { runAsUser, runAsGroup, sysctls } = pod.securityContext;
    if (runAsUser === undefined || runAsGroup === undefined)
      throw new Error(`${c.image} runs WordPress files without a fixed user and group`);
    const user = `${runAsUser}:${runAsGroup}`;
    const d = drafts.get(c.image) ?? {
      user,
      run: new Set<string>(),
      mounts: new Map<string, string>(),
      files: new Map<string, string>(),
      evals: new Set<string>(),
      scripts: new Map<string, readonly [string, string]>(),
      apache: false,
    };
    if (d.user !== user) throw new Error(`${c.image} runs as both ${d.user} and ${user}`);
    drafts.set(c.image, d);
    for (const s of sysctls) d.run.add(`--sysctl=${s.name}=${s.value}`);
    for (const m of c.volumeMounts) {
      const volume = pod.volumes.find((v) => v.name === m.name);
      if (volume?.emptyDir !== undefined || volume?.persistentVolumeClaim !== undefined)
        d.run.add(`--tmpfs=${m.mountPath}:uid=${runAsUser},gid=${runAsGroup}`);
    }
    const files = new Map<string, string>();
    for (const m of assets) {
      if (m.map.items !== undefined) throw new Error(`${m.map.name}: items are not supported`);
      const data = maps.get(m.map.name);
      if (data === undefined) throw new Error(`ConfigMap ${m.map.name} is not rendered`);
      const source = join(dir, m.map.name, m.subPath ?? "");
      const known = d.mounts.get(m.mountPath);
      if (known !== undefined && known !== source)
        throw new Error(`${c.image} mounts both ${known} and ${source} at ${m.mountPath}`);
      d.mounts.set(m.mountPath, source);
      for (const [key, text] of Object.entries(data)) {
        if (m.subPath === undefined) files.set(`${m.mountPath}/${key}`, text);
        else if (m.subPath === key) files.set(m.mountPath, text);
      }
    }
    for (const [path, text] of files) d.files.set(path, text);
    for (const path of evaluated) d.evals.add(path);
    if (c.command === undefined) {
      d.apache = true;
      return;
    }
    const [interpreter, script, ...rest] = c.command;
    if (interpreter !== undefined && script !== undefined && files.has(script)) {
      if (rest.length > 0) throw new Error(`${c.command.join(" ")}: arguments are not supported`);
      d.scripts.set(`${interpreter} ${script}`, [interpreter, script]);
    }
  };
  for (const pod of pods(docs))
    for (const c of [...pod.initContainers, ...pod.containers]) add(pod, c);

  return [...drafts].map(([image, d]) => {
    const paths = [...d.files.keys()].toSorted();
    const scripts = [...d.scripts.values()];
    const runByPhp = ([interpreter]: readonly [string, string]) => basename(interpreter) === "php";
    // Apache reads conf-enabled in file name order, so the last MaxRequestWorkers is in force.
    const workers = paths
      .filter((p) => p.startsWith("/etc/apache2/"))
      .flatMap((p) => directive(d.files.get(p) ?? "", "MaxRequestWorkers"))
      .at(-1);
    if (d.apache && !/^[1-9]\d*$/.test(workers ?? ""))
      throw new Error(`${image} serves WordPress without a MaxRequestWorkers in its configuration`);
    return {
      image,
      run: [
        `--user=${d.user}`,
        ...d.run,
        ...[...d.mounts].map(([target, source]) => `--volume=${source}:${target}:ro`),
      ],
      mounts: [...d.mounts].map(([target, source]) => ({ source, target })),
      php: [
        ...new Set([
          ...paths.filter((p) => p.endsWith(".php")),
          ...scripts.filter(runByPhp).map(([, script]) => script),
        ]),
      ].toSorted(),
      ini: paths.filter((p) => p.endsWith(".ini")),
      evals: [...d.evals].toSorted(),
      scripts: scripts.filter((s) => !runByPhp(s)),
      plugins: [...d.mounts.keys()].find((p) => p.endsWith("/wp-content/mu-plugins")) ?? null,
      apache: d.apache ? Number(workers) : null,
    };
  });
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error("usage: bun tests/wordpress/plan.ts <dir>");
  console.log(JSON.stringify(await plan(dir), null, 2));
}
