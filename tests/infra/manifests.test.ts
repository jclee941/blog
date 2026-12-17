import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CATEGORY_NAMES } from "../../automation/wordpress";
import { CategorySchema, TopicCategorySchema } from "../../src/core/schema";
import { shSync } from "../ci/sh";

const root = new URL("../..", import.meta.url).pathname;

const Quantity = z.record(z.string(), z.union([z.string(), z.number()]));
const Container = z.looseObject({
  name: z.string(),
  image: z.string(),
  command: z.array(z.string()).optional(),
  env: z
    .array(
      z.looseObject({
        name: z.string(),
        value: z.string().optional(),
        valueFrom: z
          .looseObject({
            secretKeyRef: z.looseObject({ optional: z.boolean().optional() }).optional(),
          })
          .optional(),
      }),
    )
    .default([]),
  resources: z
    .looseObject({ requests: Quantity.optional(), limits: Quantity.optional() })
    .default({}),
  securityContext: z
    .looseObject({
      privileged: z.boolean().optional(),
      readOnlyRootFilesystem: z.boolean().optional(),
      allowPrivilegeEscalation: z.boolean().optional(),
      capabilities: z.looseObject({ drop: z.array(z.string()).optional() }).optional(),
    })
    .default({}),
  ports: z
    .array(z.looseObject({ name: z.string().optional(), containerPort: z.number() }))
    .default([]),
  livenessProbe: z
    .looseObject({ httpGet: z.looseObject({ path: z.string() }).optional() })
    .optional(),
  readinessProbe: z
    .looseObject({ httpGet: z.looseObject({ path: z.string() }).optional() })
    .optional(),
  volumeMounts: z
    .array(
      z.looseObject({ name: z.string(), mountPath: z.string(), readOnly: z.boolean().optional() }),
    )
    .default([]),
});
const Volume = z.looseObject({
  name: z.string(),
  secret: z
    .looseObject({
      secretName: z.string(),
      defaultMode: z.number().optional(),
      optional: z.boolean().optional(),
    })
    .optional(),
  hostPath: z.looseObject({ path: z.string() }).optional(),
  persistentVolumeClaim: z
    .looseObject({ claimName: z.string(), readOnly: z.boolean().optional() })
    .optional(),
  projected: z.looseObject({ sources: z.array(z.record(z.string(), z.unknown())) }).optional(),
  configMap: z.looseObject({ name: z.string() }).optional(),
});
const Pod = z.looseObject({
  containers: z.array(Container),
  initContainers: z.array(Container).default([]),
  serviceAccountName: z.string().optional(),
  automountServiceAccountToken: z.boolean().optional(),
  nodeSelector: z.record(z.string(), z.string()).default({}),
  imagePullSecrets: z.array(z.looseObject({ name: z.string() })).default([]),
  securityContext: z
    .looseObject({
      runAsNonRoot: z.boolean().optional(),
      seccompProfile: z.looseObject({ type: z.string() }).optional(),
      sysctls: z.array(z.looseObject({ name: z.string(), value: z.string() })).optional(),
    })
    .default({}),
  volumes: z.array(Volume).default([]),
});
const Template = z.looseObject({
  metadata: z.looseObject({ labels: z.record(z.string(), z.string()) }).optional(),
  spec: Pod,
});

const Doc = z.looseObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.looseObject({
    name: z.string(),
    namespace: z.string().optional(),
    labels: z.record(z.string(), z.string()).optional(),
    annotations: z.record(z.string(), z.string()).optional(),
    finalizers: z.array(z.string()).optional(),
  }),
});
type Doc = z.infer<typeof Doc>;

const Deployment = Doc.extend({
  spec: z.looseObject({
    replicas: z.number(),
    strategy: z.looseObject({ type: z.string() }).optional(),
    template: Template,
  }),
});
const StatefulSet = Doc.extend({
  spec: z.looseObject({
    replicas: z.number(),
    serviceName: z.string(),
    podManagementPolicy: z.string().optional(),
    updateStrategy: z.looseObject({ type: z.string() }).optional(),
    template: Template,
    persistentVolumeClaimRetentionPolicy: z.record(z.string(), z.string()).optional(),
    volumeClaimTemplates: z
      .array(
        z.looseObject({
          metadata: z.looseObject({ name: z.string() }),
          spec: z.looseObject({
            storageClassName: z.string(),
            resources: z.looseObject({ requests: z.looseObject({ storage: z.string() }) }),
          }),
        }),
      )
      .default([]),
  }),
});
const CronJob = Doc.extend({
  spec: z.looseObject({
    concurrencyPolicy: z.string(),
    timeZone: z.string(),
    suspend: z.boolean().optional(),
    jobTemplate: z.looseObject({ spec: z.looseObject({ template: Template }) }),
  }),
});
const Job = Doc.extend({
  metadata: Doc.shape.metadata.extend({ labels: z.record(z.string(), z.string()) }),
  spec: z.looseObject({ backoffLimit: z.number(), template: Template }),
});
const Service = Doc.extend({
  spec: z.looseObject({
    type: z.string().default("ClusterIP"),
    ports: z.array(
      z.looseObject({
        port: z.number(),
        targetPort: z.union([z.string(), z.number()]).optional(),
        nodePort: z.number().optional(),
      }),
    ),
  }),
});
const Claim = Doc.extend({ spec: z.looseObject({ storageClassName: z.string() }) });
const ConfigMap = Doc.extend({ data: z.record(z.string(), z.string()) });
const Peer = z.looseObject({
  podSelector: z.looseObject({ matchLabels: z.record(z.string(), z.string()) }).optional(),
  ipBlock: z.looseObject({ cidr: z.string() }).optional(),
});
const PolicyRule = z.looseObject({
  from: z.array(Peer).default([]),
  to: z.array(Peer).default([]),
  ports: z.array(z.looseObject({ port: z.number() })).default([]),
});
const NetworkPolicy = Doc.extend({
  spec: z.looseObject({
    podSelector: z.record(z.string(), z.unknown()),
    policyTypes: z.array(z.string()),
    ingress: z.array(PolicyRule).default([]),
    egress: z.array(PolicyRule).default([]),
  }),
});
const Rule = z.looseObject({
  apiGroups: z.array(z.string()),
  resources: z.array(z.string()),
  resourceNames: z.array(z.string()).optional(),
  verbs: z.array(z.string()),
});
type Rule = z.infer<typeof Rule>;
const Role = Doc.extend({ rules: z.array(Rule) });
const RoleBinding = Doc.extend({
  subjects: z.array(z.looseObject({ kind: z.string(), name: z.string(), namespace: z.string() })),
});
const AppProject = Doc.extend({
  spec: z.looseObject({
    sourceRepos: z.array(z.string()),
    destinations: z.array(z.looseObject({ namespace: z.string() })),
    clusterResourceWhitelist: z.unknown().optional(),
    namespaceResourceWhitelist: z.array(z.looseObject({ kind: z.string() })),
  }),
});
const Application = Doc.extend({
  spec: z.looseObject({
    project: z.string(),
    source: z.looseObject({ repoURL: z.string(), targetRevision: z.string(), path: z.string() }),
    destination: z.looseObject({ namespace: z.string() }),
    ignoreDifferences: z.array(z.unknown()),
    syncPolicy: z.looseObject({
      automated: z.looseObject({ prune: z.boolean(), selfHeal: z.boolean() }),
      syncOptions: z.array(z.string()),
    }),
  }),
});

function parseDocs(yaml: string): Doc[] {
  const parsed: unknown = Bun.YAML.parse(yaml);
  return z.array(Doc).parse(Array.isArray(parsed) ? parsed : [parsed]);
}

function render(path: string): Doc[] {
  const result = shSync(["kubectl", "kustomize", path], { cwd: root });
  expect(result.code, result.err).toBe(0);
  return parseDocs(result.out);
}

function select<T extends z.ZodType>(docs: Doc[], kind: string, schema: T): z.output<T>[] {
  return docs.filter((d) => d.kind === kind).map((d) => schema.parse(d));
}

function only<T>(items: T[], what: string): T {
  const [first, ...rest] = items;
  if (first === undefined || rest.length > 0)
    throw new Error(`expected exactly one ${what}, found ${items.length}`);
  return first;
}

function named<T extends { metadata: { name: string } }>(items: T[], name: string): T {
  return only(
    items.filter((i) => i.metadata.name === name),
    name,
  );
}

type Volume = z.infer<typeof Volume>;

function volumeNamed(volumes: Volume[], name: string): Volume {
  return only(
    volumes.filter((v) => v.name === name),
    `volume ${name}`,
  );
}

const blog = render("deploy/k3s");

function podSpecs(docs: Doc[]) {
  return [
    ...docs
      .filter((d) => d.kind === "Pod")
      .map((d) => ({
        kind: d.kind,
        name: d.metadata.name,
        labels: d.metadata.labels,
        pod: Pod.parse(d["spec"]),
      })),
    ...select(docs, "Deployment", Deployment).map((d) => ({
      kind: d.kind,
      name: d.metadata.name,
      labels: d.spec.template.metadata?.labels,
      pod: d.spec.template.spec,
    })),
    ...select(docs, "StatefulSet", StatefulSet).map((d) => ({
      kind: d.kind,
      name: d.metadata.name,
      labels: d.spec.template.metadata?.labels,
      pod: d.spec.template.spec,
    })),
    ...select(docs, "CronJob", CronJob).map((d) => ({
      kind: d.kind,
      name: d.metadata.name,
      labels: d.spec.jobTemplate.spec.template.metadata?.labels,
      pod: d.spec.jobTemplate.spec.template.spec,
    })),
    ...select(docs, "Job", Job).map((d) => ({
      kind: d.kind,
      name: d.metadata.name,
      labels: d.spec.template.metadata?.labels,
      pod: d.spec.template.spec,
    })),
  ];
}

function allContainers(pod: z.infer<typeof Pod>) {
  return [...pod.initContainers, ...pod.containers];
}

describe("every root", () => {
  test("names its namespace explicitly and never ships cluster-scoped kinds or Secret values", () => {
    const clusterScoped = new Set([
      "Namespace",
      "ClusterRole",
      "ClusterRoleBinding",
      "PersistentVolume",
      "CustomResourceDefinition",
    ]);
    for (const d of blog) {
      expect(clusterScoped.has(d.kind), `${d.kind}/${d.metadata.name}`).toBe(false);
      expect(d.kind).not.toBe("Secret");
      expect(d.metadata.namespace, `${d.kind}/${d.metadata.name}`).toBeDefined();
    }
    expect(new Set(blog.map((d) => d.metadata.namespace))).toEqual(new Set(["blog"]));
  });

  test("names every object blog or blog-<component>, except the data claim that predates the rule", () => {
    for (const d of blog) {
      if (d.kind === "PersistentVolumeClaim" && d.metadata.name === "wp-content") continue;
      expect(d.metadata.name, `${d.kind}/${d.metadata.name}`).toMatch(/^blog(-|$)/);
    }
  });

  test("every pod is named after a blog-<component> workload and carries the name and component labels", () => {
    const word = "[a-z0-9]+(-[a-z0-9]+)*";
    for (const { kind, name, labels } of podSpecs(blog)) {
      expect(name, kind).toMatch(new RegExp(`^blog-${word}$`));
      expect(labels?.["app.kubernetes.io/name"], name).toBe("blog");
      expect(labels?.["app.kubernetes.io/component"] ?? "", name).toMatch(new RegExp(`^${word}$`));
    }
  });

  test("the operator-managed blog namespace makes the runner exception visible", () => {
    const ns = only(
      parseDocs(readFileSync(`${root}ops/namespaces/blog.yaml`, "utf8")),
      "Namespace",
    );
    expect(ns.kind).toBe("Namespace");
    expect(ns.metadata.name).toBe("blog");
    expect(ns.metadata.labels).toMatchObject({
      "pod-security.kubernetes.io/enforce": "privileged",
      "pod-security.kubernetes.io/warn": "restricted",
      "pod-security.kubernetes.io/audit": "restricted",
    });
  });
});

describe("blog runtime", () => {
  const deployments = select(blog, "Deployment", Deployment);
  const statefulSets = select(blog, "StatefulSet", StatefulSet);
  const cronJobs = select(blog, "CronJob", CronJob);
  const policies = select(blog, "NetworkPolicy", NetworkPolicy);
  const db = named(statefulSets, "blog-db");
  const wordpress = named(statefulSets, "blog-wordpress");
  const cloudflared = named(statefulSets, "blog-cloudflared");
  const setup = only(select(blog, "Job", Job), "Job");
  const cronPod = (n: string) => named(cronJobs, n).spec.jobTemplate.spec.template.spec;
  const configMap = (prefix: string) =>
    only(
      select(blog, "ConfigMap", ConfigMap).filter((c) => c.metadata.name.startsWith(`${prefix}-`)),
      prefix,
    );
  const policy = (n: string) => named(policies, n).spec;
  const peers = (rules: z.infer<typeof PolicyRule>[], port: number, side: "from" | "to") =>
    rules
      .filter((r) => r.ports.some((p) => p.port === port))
      .flatMap((r) => r[side])
      .map(
        (p) =>
          p.podSelector?.matchLabels["app.kubernetes.io/component"] ?? p.ipBlock?.cidr ?? "any",
      )
      .toSorted();

  test("every container has requests, limits and a pinned image", () => {
    for (const { name, pod } of podSpecs(blog)) {
      for (const c of allContainers(pod)) {
        const id = `${name}/${c.name}`;
        expect(c.resources.requests?.["cpu"], id).toBeDefined();
        expect(c.resources.requests?.["memory"], id).toBeDefined();
        expect(c.resources.limits?.["cpu"], id).toBeDefined();
        expect(c.resources.limits?.["memory"], id).toBeDefined();
        expect(c.image, id).not.toMatch(/:latest($|@)/);
        // The worker image is pinned by the kustomization images entry; every other one by digest.
        if (c.image.startsWith("ghcr.io/jclee941/"))
          expect(c.image, id).toMatch(/@sha256:[0-9a-f]{64}$/);
        else expect(c.image, id).toMatch(/^[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
      }
    }
  });

  test("every pod that pulls this repository's private GHCR images names the pull secret", () => {
    for (const { name, pod } of podSpecs(blog)) {
      if (!allContainers(pod).some((c) => c.image.startsWith("ghcr.io/jclee941/"))) continue;
      expect(pod.imagePullSecrets, name).toEqual([{ name: "blog-registry-auth" }]);
    }
  });

  test("workloads are non-root, read-only, unprivileged and use no default account or token", () => {
    for (const { kind, name, pod } of podSpecs(blog)) {
      // The runner needs root and the host Docker socket; namespace enforcement permits both.
      if (kind === "StatefulSet" && name === "blog-runner") continue;
      expect(pod.securityContext.runAsNonRoot, name).toBe(true);
      expect(pod.securityContext.seccompProfile?.type, name).toBe("RuntimeDefault");
      expect(pod.serviceAccountName, name).toMatch(/^blog-/);
      expect(pod.automountServiceAccountToken, name).toBe(false);
      for (const volume of pod.volumes) expect(volume.hostPath, name).toBeUndefined();
      for (const field of ["hostNetwork", "hostPID", "hostIPC"])
        expect(pod[field], name).not.toBe(true);
      for (const c of allContainers(pod)) {
        expect(c.securityContext.privileged, name).not.toBe(true);
        expect(c.securityContext.readOnlyRootFilesystem, name).toBe(true);
        expect(c.securityContext.allowPrivilegeEscalation, name).toBe(false);
        expect(c.securityContext.capabilities?.drop, name).toEqual(["ALL"]);
      }
    }
  });

  test("every always-on workload is a StatefulSet and the retired static web server is gone", () => {
    expect(deployments).toEqual([]);
    expect(statefulSets.map((s) => s.metadata.name).toSorted()).toEqual([
      "blog-cloudflared",
      "blog-db",
      "blog-runner",
      "blog-wordpress",
    ]);
    expect(setup.metadata.name).toBe("blog-wp-setup");
  });

  // #173 gave every always-on pod a fixed name; with a single replica each config rollout was then
  // an outage (seven in the week to 2026-12-12). Only a workload with its own volumeClaimTemplates
  // data may run alone, and a replicated pod that mounts a ReadWriteOnce claim stays on one node.
  test("stateless always-on workloads keep a Ready pod through a rolling update", () => {
    for (const s of statefulSets) {
      const name = s.metadata.name;
      if (s.spec.volumeClaimTemplates.length > 0) continue;
      expect(s.spec.replicas, name).toBeGreaterThanOrEqual(2);
      expect(s.spec.updateStrategy?.type, name).toBe("RollingUpdate");
      const pod = s.spec.template.spec;
      if (pod.volumes.some((v) => v.persistentVolumeClaim !== undefined))
        expect(pod.nodeSelector["kubernetes.io/hostname"], name).toBeDefined();
    }
  });

  test("WordPress is a StatefulSet on port 80 with probes and only the port sysctl", () => {
    expect(wordpress.spec.serviceName).toBe("blog-wordpress");
    expect(wordpress.spec.podManagementPolicy).toBe("Parallel");
    expect(wordpress.spec.updateStrategy?.type).toBe("RollingUpdate");
    const pod = wordpress.spec.template.spec;
    const c = only(pod.containers, "wordpress container");
    expect(c.image).toStartWith("docker.io/library/wordpress:");
    expect(c.image).toContain("-apache@sha256:");
    expect(c.ports).toEqual([{ name: "http", containerPort: 80 }]);
    expect(c.livenessProbe?.httpGet?.path).toBeDefined();
    expect(c.readinessProbe?.httpGet?.path).toBe("/");
    expect(pod.securityContext.sysctls).toEqual([
      { name: "net.ipv4.ip_unprivileged_port_start", value: "0" },
    ]);
    expect(volumeNamed(pod.volumes, "wp-content").persistentVolumeClaim?.claimName).toBe(
      "wp-content",
    );
    const assetsVolume = volumeNamed(pod.volumes, "assets");
    expect(assetsVolume.configMap?.name).toStartWith("blog-wordpress-assets-");
    expect(c.volumeMounts.find((m) => m.name === assetsVolume.name)).toMatchObject({
      mountPath: "/var/www/html/wp-content/blog-assets",
      readOnly: true,
    });
    expect(configMap("blog-wordpress-apache").data["apache-blog.conf"]).toContain(
      "Alias /wp-content/mu-plugins/blog-magazine.css /var/www/html/wp-content/blog-assets/blog-magazine.css",
    );
    expect(configMap("blog-wordpress-mu-plugins").data["blog-magazine.php"]).toContain(
      "WP_CONTENT_DIR . '/blog-assets/blog-magazine.css'",
    );
    expect(only(pod.initContainers, "core init").image).toBe(c.image);
  });

  test("every ConfigMap fits inside Kubernetes's 256 KiB last-applied-configuration limit", () => {
    const LAST_APPLIED_KEY = "kubectl.kubernetes.io/last-applied-configuration";
    const ANNOTATION_LIMIT_BYTES = 262_144;
    for (const cm of select(blog, "ConfigMap", ConfigMap)) {
      const goJson = JSON.stringify(cm)
        .replaceAll("<", "\\u003c")
        .replaceAll(">", "\\u003e")
        .replaceAll("&", "\\u0026");
      const totalBytes = Buffer.byteLength(LAST_APPLIED_KEY) + Buffer.byteLength(goJson);
      expect(totalBytes, cm.metadata.name).toBeLessThanOrEqual(ANNOTATION_LIMIT_BYTES);
    }
  });

  test("Apache refuses dotfile probes and direct access to WordPress internal PHP files", () => {
    const conf = configMap("blog-wordpress-apache").data["apache-blog.conf"] ?? "";
    const denied = [
      ...conf.matchAll(/<LocationMatch\s+"([^"]+)">\s*Require all denied\s*<\/LocationMatch>/g),
    ].map((m) => new RegExp(m[1] ?? ""));
    expect(denied.length).toBeGreaterThanOrEqual(2);
    const isDenied = (path: string) => denied.some((re) => re.test(path));
    for (const path of [
      "/.env",
      "/api/.env",
      "/.git/config",
      "/wp-config.php",
      "/wp-config-sample.php",
      "/wp-config-docker.php",
      "/wp-settings.php",
      "/wp-settings.php/extra",
      "/wp-load.php",
      "/wp-blog-header.php",
    ]) {
      expect(isDenied(path), path).toBe(true);
    }
    for (const path of [
      "/",
      "/.well-known/acme-challenge/token",
      "/index.php",
      "/wp-login.php",
      "/wp-cron.php",
      "/wp-admin/admin-ajax.php",
      "/wp-includes/images/blank.gif",
      "/housing-subscription-schedule/",
    ]) {
      expect(isDenied(path), path).toBe(false);
    }
  });

  test("Apache runs no more workers than the WordPress memory limit holds", () => {
    // apache-blog.conf defines the worker and base budgets its bound was derived from.
    const conf = configMap("blog-wordpress-apache").data["apache-blog.conf"] ?? "";
    const values = (name: string) =>
      [...conf.matchAll(new RegExp(`^[ \\t]*${name}[ \\t]+(.+?)[ \\t]*$`, "gm"))].map(
        (m) => m[1] ?? "",
      );
    const number = (name: string) => Number(only(values(name), name));
    const defined = (name: string) =>
      Number(
        only(
          values("Define").filter((v) => v.startsWith(`${name} `)),
          name,
        ).slice(name.length + 1),
      );
    const workers = number("MaxRequestWorkers");
    const perWorker = defined("BLOG_WORKER_MIB");
    const base = defined("BLOG_BASE_MIB");
    for (const n of [workers, perWorker, base]) expect(Number.isInteger(n) && n > 0).toBe(true);
    // ServerLimit caps MaxRequestWorkers; keeping them equal makes a raise touch both.
    expect(number("ServerLimit")).toBe(workers);
    const c = only(wordpress.spec.template.spec.containers, "wordpress container");
    const limit = String(c.resources.limits?.["memory"]);
    const quantity = /^(\d+)(Mi|Gi)$/.exec(limit);
    expect(quantity, `memory limit ${limit}`).not.toBeNull();
    const limitMiB = Number(quantity?.[1]) * (quantity?.[2] === "Gi" ? 1024 : 1);
    expect(workers * perWorker + base).toBeLessThanOrEqual(limitMiB);
  });

  // blog_public_cache_control() and its wp_headers filter run in
  // tests/wordpress/blog-hardening.test.php.
  test("the edge-cached pages are exactly the closed-comment pages wp-setup.sh manages", () => {
    const php = configMap("blog-wordpress-mu-plugins").data["blog-hardening.php"] ?? "";
    const setupSh = configMap("blog-wordpress-scripts").data["wp-setup.sh"] ?? "";
    const allowMatch = /const BLOG_CACHEABLE_PAGES = \[([\s\S]*?)\];/.exec(php);
    expect(allowMatch).not.toBeNull();
    const cacheablePages = [...(allowMatch?.[1] ?? "").matchAll(/'([a-z0-9-]+)'/g)].map(
      (m) => m[1] ?? "",
    );
    const setupClosedPages = [
      ...setupSh.matchAll(/^ensure_page\s+([a-z0-9-]+)\s+"[^"]+"(?:\s+([a-z]+))?$/gm),
    ]
      .filter((m) => (m[2] ?? "closed") === "closed")
      .map((m) => m[1] ?? "");
    expect(cacheablePages.toSorted()).toEqual(setupClosedPages.toSorted());
    expect(cacheablePages).not.toContain("contact");
  });

  test("WordPress SEO, sitemap, opendata IndexNow, and internal tool linking invariants stay intact", () => {
    const mu = configMap("blog-wordpress-mu-plugins").data;
    const hardening = mu["blog-hardening.php"] ?? "";
    const opendata = mu["blog-opendata.php"] ?? "";
    const magazine = mu["blog-magazine.php"] ?? "";
    const analytics = mu["blog-analytics.php"] ?? "";
    const discovery = mu["blog-discovery.php"] ?? "";
    const scripts = configMap("blog-wordpress-scripts").data;

    // Page JSON-LD emits specific schema types instead of falling back to WebSite, and excludes legacy trends archive.
    expect(hardening).toContain("function blog_page_data_blocks(");
    expect(hardening).toContain("get_shortcode_regex(['blog_data'])");
    expect(hardening).toContain("function blog_page_modified_timestamp(");
    expect(hardening).toContain("function blog_latest_taxonomy_modified_w3c(");
    expect(hardening).toContain("'@type' => 'WebApplication'");
    expect(hardening).toContain("'@type' => 'CollectionPage'");
    expect(hardening).toContain("'@type' => 'WebPage'");
    expect(hardening).toContain("elseif ($post !== null && !$front)");
    expect(hardening).toContain("blog_unindexed_categories()");
    expect(hardening).toContain("blog_unlisted_categories()");
    expect(hardening).toContain("is_category(blog_unindexed_categories())");
    expect(hardening).not.toContain("BLOG_UNINDEXED_CATEGORIES");
    expect(opendata).toContain("blog_unindexed_exclusion()");
    expect(hardening).toContain("$object_type === 'term'");
    expect(hardening).toContain("function blog_indexnow_ping(");
    expect(hardening).toContain("function blog_indexnow_queue(");
    expect(hardening).toContain(
      "wp_schedule_single_event($when ?? time(), 'blog_indexnow_ping_event', $args, true)",
    );
    expect(discovery).toContain("blog_indexnow_queue($changed, false, 'deployment', $scheduled)");
    expect(discovery).toContain("blog_gsc_sitemap_queue(BLOG_GSC_SITEMAP_PATHS, 'deployment')");
    expect(scripts["wp-setup.sh"]).toContain("blog_discovery_after_deploy(");
    expect(scripts["visitors.php"]).toContain("blog_discovery_reconcile($sitemaps)");
    expect(analytics).toContain("$manifest = blog_discovery_manifest()");
    expect(hardening).toContain("blog_sitemap_excluded_category_ids()");
    expect(hardening).toContain("blog_gsc_sitemap_queue(");
    expect(hardening).toContain("pre_post_update");
    expect(hardening).toContain("function blog_sitemap_paths_for_post(");
    expect(hardening).toContain("before_delete_post");
    expect(hardening).toContain("$post->post_password === ''");
    expect(hardening).toContain("if ($path === '/news-sitemap.xml')");
    expect(hardening).toContain("function blog_retired_slug_from_path(");
    expect(hardening).toContain("function blog_is_retired_post_request(");
    expect(hardening).toContain("post_status IN ('draft', 'trash')");
    expect(hardening).toContain("status_header(410)");
    const deleteHook =
      /add_action\('before_delete_post', function[\s\S]*?\n\}, 10, 2\);/.exec(hardening)?.[0] ?? "";
    expect(deleteHook).toContain("blog_gsc_sitemap_queue(");
    expect(deleteHook).not.toContain("blog_indexnow_ping(");

    // Official GSC Sitemaps API client binds Site Kit owner OAuth, host guard, and bounded coalesce/cooldown.
    expect(analytics).toContain("User_Options");
    expect(analytics).toContain("ownerID");
    expect(analytics).toContain("const BLOG_GSC_SITEMAP_PATHS = ['/wp-sitemap.xml'];");
    expect(analytics).toContain("BLOG_GSC_SITEMAP_DELAY = 310");
    expect(analytics).toContain("BLOG_GSC_SITEMAP_COOLDOWN = 600");
    expect(analytics).toContain("function blog_gsc_submit_sitemap(");
    expect(analytics).toContain("function blog_gsc_sitemap_queue(");
    expect(analytics).toContain("function blog_gsc_sitemaps_status(");
    expect(analytics).toContain("BLOG_GSC_SITEMAP_HOOK");
    expect(analytics).toContain("'blog.jclee.me'");
    expect(analytics).toContain("$itemPath !== home_url($path)");

    // Public data updates validate DB writes, queue IndexNow and GSC sitemap async, and home surfaces all three tools.
    expect(opendata).toContain("blog_data_save_failed");
    expect(opendata).toContain("blog_indexnow_queue(");
    expect(opendata).toContain("blog_gsc_sitemap_queue(['/wp-sitemap.xml']");
    expect(opendata).toContain("blog_page_data_blocks($post)");
    expect(opendata).toContain("blog_page_modified_timestamp($post)");
    expect(opendata).toContain('class="bm-home-tools"');
    expect(opendata).toContain("'housing-subscription-score'");
    expect(opendata).toContain("'loan-calculator'");

    // Related posts exclude noindex categories, tag titles use filtered found_posts, the tool CTA
    // and footer keep their markup (tests/wordpress/blog-magazine.test.php runs the CTA's story
    // classification).
    const relatedFn =
      /function bm_related_ids\(int \$current\): array \{([\s\S]*?)\n\}/.exec(magazine)?.[1] ?? "";
    expect(relatedFn).toContain("blog_unindexed_exclusion()");
    expect(magazine).toContain("if ($query->is_tag() || $query->is_search())");
    expect(magazine).toContain("$wp_query->found_posts");
    expect(magazine).toContain('class="bm-tool-cta"');
    expect(magazine).toContain('aria-label="청약·대출 도구"');
    expect(magazine).toContain("function bm_tool_intents(");
    expect(magazine).toContain("function bm_tool_related_posts(");
    expect(magazine).toContain("bm-tool-related");
    expect(magazine).toContain("add_action('generate_after_content'");
  });

  test("configured feeds omit every category excluded by TOPIC_EXCLUDE", () => {
    const excluded = new Set(
      (configMap("blog-env").data["TOPIC_EXCLUDE"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    expect(excluded.size).toBeGreaterThan(0);
    const { feeds } = z
      .object({ feeds: z.array(z.object({ url: z.string(), category: z.string() })) })
      .parse(JSON.parse(readFileSync(`${root}config/feeds.json`, "utf8")));
    expect(feeds.filter((feed) => excluded.has(feed.category))).toEqual([]);
  });

  test("BLOG_CATEGORIES is the single taxonomy registry aligned with TypeScript, prompts, and TOPIC_EXCLUDE", () => {
    const hardening = configMap("blog-wordpress-mu-plugins").data["blog-hardening.php"] ?? "";
    const setupSh = configMap("blog-wordpress-scripts").data["wp-setup.sh"] ?? "";
    const block = /const BLOG_CATEGORIES = \[([\s\S]*?)\n\];/.exec(hardening)?.[1];
    expect(block, "BLOG_CATEGORIES constant in blog-hardening.php").toBeDefined();

    const categories = new Map<
      string,
      { readonly name: string; readonly indexed: boolean; readonly listed: boolean }
    >();
    for (const match of (block ?? "").matchAll(/'([a-z-]+)'\s*=>\s*\[([^\]]*)\]/g)) {
      const slug = match[1] ?? "";
      const body = match[2] ?? "";
      const name = /'name'\s*=>\s*'([^']+)'/.exec(body)?.[1];
      const indexed = /'indexed'\s*=>\s*(true|false)/.exec(body)?.[1];
      const listed = /'listed'\s*=>\s*(true|false)/.exec(body)?.[1];
      expect(name, slug).toBeDefined();
      expect(indexed, slug).toBeDefined();
      expect(listed, slug).toBeDefined();
      categories.set(slug, {
        name: name ?? "",
        indexed: indexed === "true",
        listed: listed === "true",
      });
    }
    expect(categories.size).toBeGreaterThan(0);
    expect(setupSh).toContain("foreach (BLOG_CATEGORIES as $slug => $meta)");

    const excluded = new Set(
      (configMap("blog-env").data["TOPIC_EXCLUDE"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const activeTopics: ReadonlySet<string> = new Set(
      TopicCategorySchema.options.filter((s) => !excluded.has(s)),
    );
    const expectedUnindexed = [...categories.keys()]
      .filter(
        (slug) =>
          !activeTopics.has(slug) &&
          slug !== "developer-tools" &&
          slug !== "server-operation" &&
          slug !== "automation",
      )
      .toSorted();
    const actualUnindexed = [...categories.entries()]
      .filter(([, meta]) => !meta.indexed)
      .map(([slug]) => slug)
      .toSorted();
    expect(actualUnindexed).toEqual(expectedUnindexed);

    const expectedUnlisted = new Set([...expectedUnindexed, "automation"]);
    const actualUnlisted = [...categories.entries()]
      .filter(([, meta]) => !meta.listed)
      .map(([slug]) => slug)
      .toSorted();
    expect(actualUnlisted).toEqual([...expectedUnlisted].toSorted());

    for (const slug of [...CategorySchema.options, "digest"]) {
      expect(categories.has(slug), `missing category ${slug}`).toBe(true);
    }
    for (const [slug, name] of Object.entries(CATEGORY_NAMES)) {
      expect(categories.get(slug)?.name, slug).toBe(name);
    }
    const trendSafety = readFileSync(`${root}prompts/trend-safety.md`, "utf8");
    for (const slug of TopicCategorySchema.options) {
      expect(trendSafety).toContain(`"${slug}"`);
    }
  });

  test("IPO and housing intent regexes live only inside blog_is_ipo_text and blog_finance_intent", () => {
    const phpDir = `${root}deploy/k3s/wordpress`;
    const phpFiles = readdirSync(phpDir)
      .filter((name) => name.endsWith(".php"))
      .toSorted();
    expect(phpFiles).toContain("blog-hardening.php");

    const hardening = readFileSync(`${phpDir}/blog-hardening.php`, "utf8");
    expect(hardening).toContain("function blog_is_ipo_text(");
    expect(hardening).toContain("function blog_finance_intent(");
    const outsideClassifier = hardening
      .replace(/^function blog_is_ipo_text\b[\s\S]*?^\}/gm, "")
      .replace(/^function blog_finance_intent\b[\s\S]*?^\}/gm, "");

    const duplicateIntentPattern =
      /공모주|공모\\s\*청약|상장\\s\*청약|증거금|청약홈\|견본|보금자리론\|햇살론|청약\|아파트\|분양\|단지\|가점|대출\|금리\|상환\|이자/;
    for (const file of phpFiles) {
      const source =
        file === "blog-hardening.php"
          ? outsideClassifier
          : readFileSync(`${phpDir}/${file}`, "utf8");
      expect(source, `${file} duplicated IPO/housing regex`).not.toMatch(duplicateIntentPattern);
    }
  });

  test("every WordPress asset file is mounted once by Kustomize and pages match across PHP and setup", () => {
    const wpDir = `${root}deploy/k3s/wordpress`;
    const diskFiles = readdirSync(wpDir).toSorted();
    const kustomization = z
      .looseObject({
        configMapGenerator: z.array(
          z.looseObject({ name: z.string(), files: z.array(z.string()).default([]) }),
        ),
      })
      .parse(Bun.YAML.parse(readFileSync(`${root}deploy/k3s/kustomization.yaml`, "utf8")));
    const mountedFiles = kustomization.configMapGenerator
      .flatMap((gen) => gen.files)
      .map((entry) => {
        const eq = entry.indexOf("=");
        return eq >= 0 ? entry.slice(eq + 1) : entry;
      })
      .filter((path) => path.startsWith("wordpress/"))
      .map((path) => path.slice("wordpress/".length));
    expect(new Set(mountedFiles).size, "duplicate wordpress files in kustomization.yaml").toBe(
      mountedFiles.length,
    );
    expect(mountedFiles.toSorted()).toEqual(diskFiles);

    const setupSh = configMap("blog-wordpress-scripts").data["wp-setup.sh"] ?? "";
    const managedPages = new Map(
      [...setupSh.matchAll(/^ensure_page\s+([a-z0-9-]+)\s+"([^"]+)"(?:\s+([a-z]+))?$/gm)].map(
        ([, slug = "", title = ""]) => [slug, title],
      ),
    );
    expect(managedPages.size).toBeGreaterThan(0);

    const pageHtmlFiles = diskFiles.filter((f) => /^page-.+\.html$/.test(f));
    expect(pageHtmlFiles.map((f) => f.slice("page-".length, -".html".length)).toSorted()).toEqual(
      [...managedPages.keys()].toSorted(),
    );

    const menuSlugLists = [...setupSh.matchAll(/foreach\s*\(\[([^\]]+)\]\s+as\s+\$slug\)/g)];
    expect(menuSlugLists.length).toBeGreaterThanOrEqual(2);
    for (const [, list = ""] of menuSlugLists) {
      for (const [, slug = ""] of list.matchAll(/'([a-z0-9-]+)'/g)) {
        expect(managedPages.has(slug), `wp-setup menu slug ${slug}`).toBe(true);
      }
    }

    const mu = configMap("blog-wordpress-mu-plugins").data;
    const calculator = mu["blog-calculator.php"] ?? "";
    const calcBlock = /const BLOG_CALCULATORS = \[([^\]]+)\];/.exec(calculator)?.[1] ?? "";
    const calcSlugs = [...calcBlock.matchAll(/'([a-z0-9-]+)'\s*=>/g)].map((m) => m[1] ?? "");
    expect(calcSlugs.length).toBeGreaterThan(0);
    for (const slug of calcSlugs) {
      expect(managedPages.has(slug), `BLOG_CALCULATORS slug ${slug}`).toBe(true);
    }

    const hardening = mu["blog-hardening.php"] ?? "";
    const pageJsonLdBlock =
      /\$slug = \$post->post_name;([\s\S]*?)blog_breadcrumbs\(\[\['홈', \$home\]/.exec(
        hardening,
      )?.[1] ?? "";
    const jsonLdSlugs = [...pageJsonLdBlock.matchAll(/\$slug === '([a-z0-9-]+)'/g)].map(
      (m) => m[1] ?? "",
    );
    expect(jsonLdSlugs.length).toBeGreaterThan(0);
    for (const slug of jsonLdSlugs) {
      expect(managedPages.has(slug), `JSON-LD slug ${slug}`).toBe(true);
    }

    const magazine = mu["blog-magazine.php"] ?? "";
    const articleToolFn =
      /function bm_article_tool\(string \$subject\): \?array \{([\s\S]*?)\n\}/.exec(
        magazine,
      )?.[1] ?? "";
    const articleToolSlugs = [...articleToolFn.matchAll(/\['([a-z0-9-]+)',/g)].map(
      (m) => m[1] ?? "",
    );
    expect(articleToolSlugs.length).toBeGreaterThan(0);
    for (const slug of articleToolSlugs) {
      expect(managedPages.has(slug), `bm_article_tool slug ${slug}`).toBe(true);
    }

    const footerToolsBlock =
      /\$tools = \[\];\s*foreach \(\[([\s\S]*?)\] as \$slug => \$label\)/.exec(magazine)?.[1] ?? "";
    const footerTools = [...footerToolsBlock.matchAll(/'([a-z0-9-]+)'\s*=>\s*'([^']+)'/g)];
    expect(footerTools.length).toBeGreaterThan(0);
    for (const [, slug = "", label = ""] of footerTools) {
      expect(managedPages.get(slug), `footer tool ${slug}`).toBe(label);
    }

    const opendata = mu["blog-opendata.php"] ?? "";
    const homeToolsBlock =
      /foreach \(\[([\s\S]*?)\] as \$slug => \[\$title, \$hint\]\)/.exec(opendata)?.[1] ?? "";
    const homeTools = [...homeToolsBlock.matchAll(/'([a-z0-9-]+)'\s*=>\s*\[\s*'([^']+)'/g)];
    expect(homeTools.length).toBeGreaterThan(0);
    for (const [, slug = "", title = ""] of homeTools) {
      expect(managedPages.get(slug), `home tool ${slug}`).toBe(title);
    }

    for (const [name, content] of Object.entries(mu)) {
      for (const [, slug = ""] of content.matchAll(
        /(?:get_page_by_path|is_page|blog_data_search_page)\(\s*'([a-z0-9-]+)'/g,
      )) {
        expect(managedPages.has(slug), `${name} page slug ${slug}`).toBe(true);
      }
    }

    const blocksMatch = /const BLOG_DATA_BLOCKS = \[([^\]]+)\];/.exec(opendata)?.[1] ?? "";
    const declaredBlocks = [...blocksMatch.matchAll(/'([a-z-]+)'/g)].map((m) => m[1] ?? "");
    expect(declaredBlocks.length).toBeGreaterThan(0);
    const shortcodes = pageHtmlFiles.flatMap((file) => {
      const html = readFileSync(`${wpDir}/${file}`, "utf8");
      return [...html.matchAll(/\[blog_data name="([a-z-]+)"\]/g)].map((m) => m[1] ?? "");
    });
    expect(shortcodes.toSorted()).toEqual(declaredBlocks.toSorted());
  });

  test("every direct feed outlet in feeds.json matches bm_source_publisher host mapping", () => {
    const magazine = configMap("blog-wordpress-mu-plugins").data["blog-magazine.php"] ?? "";
    const mapBlock =
      /function bm_source_publisher[\s\S]*?\$publishers = \[([\s\S]*?)\];/.exec(magazine)?.[1] ??
      "";
    const publishers = new Map(
      [...mapBlock.matchAll(/'([a-z0-9.-]+)'\s*=>\s*'([^']+)'/g)].map(
        ([, domain = "", outlet = ""]) => [domain, outlet],
      ),
    );
    expect(publishers.size).toBeGreaterThan(0);

    const { feeds } = z
      .object({
        feeds: z.array(
          z.object({
            url: z.string(),
            outlet: z.string(),
            service: z.string().optional(),
          }),
        ),
      })
      .parse(JSON.parse(readFileSync(`${root}config/feeds.json`, "utf8")));

    for (const feed of feeds) {
      if (feed.service !== undefined) continue;
      const host = new URL(feed.url).hostname.toLowerCase().replace(/\.$/, "");
      let matched: string | undefined;
      for (
        let domain = host;
        domain.includes(".");
        domain = domain.slice(domain.indexOf(".") + 1)
      ) {
        matched = publishers.get(domain);
        if (matched !== undefined) break;
      }
      expect(matched, `${feed.outlet} (${feed.url})`).toBe(feed.outlet);
    }
  });

  test("Cloudflared is a StatefulSet on metrics port 2000", () => {
    expect(cloudflared.spec.serviceName).toBe("blog-cloudflared");
    expect(cloudflared.spec.podManagementPolicy).toBe("Parallel");
    expect(cloudflared.spec.updateStrategy?.type).toBe("RollingUpdate");
    const pod = cloudflared.spec.template.spec;
    const c = only(pod.containers, "cloudflared container");
    expect(c.ports).toEqual([{ name: "metrics", containerPort: 2000 }]);
  });

  test("Service blog keeps the tunnel origin port 8080 and targets WordPress", () => {
    const svc = named(select(blog, "Service", Service), "blog");
    expect(svc.spec.type).toBe("ClusterIP");
    expect(only(svc.spec.ports, "Service port")).toEqual({
      name: "http",
      port: 8080,
      targetPort: "http",
    });
  });

  test("MariaDB keeps its data on a retained local-path claim", () => {
    expect(only(db.spec.template.spec.containers, "mariadb container").image).toStartWith(
      "docker.io/library/mariadb:",
    );
    const claim = only(db.spec.volumeClaimTemplates, "volumeClaimTemplate");
    expect(claim.spec.storageClassName).toBe("local-path");
    expect(db.spec.persistentVolumeClaimRetentionPolicy).toEqual({
      whenDeleted: "Retain",
      whenScaled: "Retain",
    });
  });

  test("passwords and keys are only Secret files or Secret references, never values", () => {
    const secretish = /PASSWORD|_KEY|SALT|TOKEN|SECRET/;
    for (const { name, pod } of podSpecs(blog)) {
      for (const c of allContainers(pod)) {
        for (const e of c.env.filter((v) => secretish.test(v.name))) {
          if (e.name.endsWith("_FILE"))
            expect(e.value, `${name}/${e.name}`).toStartWith("/run/secrets/");
          else expect(e.valueFrom?.secretKeyRef, `${name}/${e.name}`).toBeDefined();
        }
      }
    }
    const wpEnv = configMap("blog-wordpress-env").data;
    for (const [k, v] of Object.entries(wpEnv).filter(([key]) => secretish.test(key))) {
      expect(k).toEndWith("_FILE");
      expect(v).toStartWith("/run/secrets/");
    }
    expect(wpEnv["WORDPRESS_CONFIG_EXTRA"]).toContain("FORCE_SSL_ADMIN");
    expect(JSON.stringify(configMap("blog-env").data)).not.toMatch(/API_KEY|SECRET|TOKEN/);
  });

  test("state lives on explicit classes and cannot be pruned by Argo CD", () => {
    const pvcs = select(blog, "PersistentVolumeClaim", Claim);
    expect(named(pvcs, "blog-data").spec.storageClassName).toBe("local-path");
    expect(named(pvcs, "wp-content").spec.storageClassName).toBe("local-path");
    for (const p of pvcs) {
      expect(p.metadata.annotations?.["argocd.argoproj.io/sync-options"]).toContain("Prune=false");
    }
  });

  test("scheduled jobs forbid overlap and stay on the data node", () => {
    expect(cronJobs.map((j) => j.metadata.name).toSorted()).toEqual([
      "blog-daily",
      "blog-digest",
      "blog-feeds",
      "blog-opendata",
      "blog-visitors",
    ]);
    // Completed pods do not pile up: each CronJob keeps only its newest successful Job so the
    // latest run log remains available for inspection.
    expect(cronJobs.map((j) => j.spec["successfulJobsHistoryLimit"])).toEqual([1, 1, 1, 1, 1]);
    // Schedules, deadlines, lease waits and the settings they depend on are related to each other
    // in config-contract.test.ts. The feed collector's one credential is optional: the data.go.kr
    // key serves the policy-news feed alone.
    expect(only(cronPod("blog-feeds").containers, "feeds").command).toEqual([
      "bun",
      "automation/cli.ts",
      "feeds",
    ]);
    expect(named(cronJobs, "blog-feeds").spec.suspend).toBeUndefined();
    expect(named(cronJobs, "blog-feeds").spec.jobTemplate.spec["backoffLimit"]).toBe(1);
    expect(only(cronPod("blog-feeds").initContainers, "wait").name).toBe("wait-network");
    const feedsContainer = only(cronPod("blog-feeds").containers, "feeds");
    expect(feedsContainer.env).toEqual([
      {
        name: "DATA_GO_KR_SERVICE_KEY",
        valueFrom: {
          secretKeyRef: { name: "blog-opendata", key: "DATA_GO_KR_SERVICE_KEY", optional: true },
        },
      },
    ]);
    expect(cronPod("blog-feeds").volumes.some((v) => v.secret !== undefined)).toBe(false);
    expect(only(cronPod("blog-daily").containers, "daily").command).toEqual([
      "bun",
      "automation/cli.ts",
      "daily",
    ]);
    expect(named(cronJobs, "blog-daily").spec.suspend).toBeUndefined();
    expect(named(cronJobs, "blog-daily").spec.jobTemplate.spec["backoffLimit"]).toBe(2);
    expect(named(cronJobs, "blog-daily").spec.jobTemplate.spec["podFailurePolicy"]).toEqual({
      rules: [
        {
          action: "FailJob",
          onExitCodes: { containerName: "daily", operator: "In", values: [42] },
        },
      ],
    });
    expect(only(cronPod("blog-digest").containers, "digest").command).toEqual([
      "bun",
      "automation/cli.ts",
      "digest",
    ]);
    expect(named(cronJobs, "blog-digest").spec.suspend).toBeUndefined();
    expect(named(cronJobs, "blog-digest").spec.jobTemplate.spec["backoffLimit"]).toBe(2);
    expect(named(cronJobs, "blog-digest").spec.jobTemplate.spec["podFailurePolicy"]).toEqual({
      rules: [
        {
          action: "FailJob",
          onExitCodes: { containerName: "digest", operator: "In", values: [42] },
        },
      ],
    });
    expect(only(cronPod("blog-digest").initContainers, "wait").name).toBe("wait-network");
    for (const j of cronJobs) {
      expect(j.spec.concurrencyPolicy).toBe("Forbid");
      expect(j.spec.timeZone).toBe("Asia/Seoul");
      expect(j.spec.jobTemplate.spec.template.spec.nodeSelector["kubernetes.io/hostname"]).toBe(
        "jclee-prd",
      );
    }
  });

  test("the public data job stores its blocks with the publisher credential and the data.go.kr key", () => {
    const pod = cronPod("blog-opendata");
    const c = only(pod.containers, "opendata container");
    expect(c.command).toEqual(["bun", "automation/cli.ts", "opendata"]);
    expect(only(pod.initContainers, "wait").name).toBe("wait-network");
    const ref = (n: string) =>
      only(
        c.env.filter((e) => e.name === n),
        n,
      ).valueFrom?.secretKeyRef;
    expect(ref("DATA_GO_KR_SERVICE_KEY")).toEqual({
      name: "blog-opendata",
      key: "DATA_GO_KR_SERVICE_KEY",
    });
    expect(ref("WP_USER")).toEqual({ name: "blog-wp-publisher", key: "WP_USER" });
    expect(ref("WP_APP_PASSWORD")).toEqual({ name: "blog-wp-publisher", key: "WP_APP_PASSWORD" });
    expect(volumeNamed(pod.volumes, "data").persistentVolumeClaim?.claimName).toBe("blog-data");
    expect(volumeNamed(pod.volumes, "slack").secret?.optional).toBe(true);
    // WordPress ships the route that stores a block and the page that shows the schedule.
    expect(configMap("blog-wordpress-mu-plugins").data?.["blog-opendata.php"]).toContain("blog/v1");
    expect(
      configMap("blog-wordpress-scripts").data?.["page-housing-subscription-schedule.html"],
    ).toContain('[blog_data name="housing-schedule"]');
  });

  test("the visitor report runs PHP against WordPress and reads Slack settings from files", () => {
    const pod = cronPod("blog-visitors");
    const c = only(pod.containers, "visitors container");
    expect(c.command).toEqual(["php", "/scripts/visitors.php"]);
    expect(only(pod.initContainers, "core").command).toEqual(["/bin/sh", "/scripts/core.sh"]);
    expect(volumeNamed(pod.volumes, "slack").secret?.secretName).toBe("blog-slack");
    expect(c.env.some((e) => e.name.startsWith("SLACK"))).toBe(false);
    expect(configMap("blog-wordpress-scripts").data?.["visitors.php"]).toContain("blog-slack");
    expect(configMap("blog-wordpress-scripts").data?.["visitors.php"]).toContain("sessionSplit");
    expect(configMap("blog-wordpress-scripts").data?.["visitors.php"]).toContain(
      "blog_gsc_sitemaps_status()",
    );
    expect(configMap("blog-wordpress-scripts").data?.["visitors.php"]).toContain(
      "sitemapSubmitState",
    );
    // The report's GA4 query and the admin REST route live in a mu-plugin the job also mounts.
    expect(configMap("blog-wordpress-mu-plugins").data?.["blog-analytics.php"]).toContain(
      "blog/v1",
    );
    expect(configMap("blog-wordpress-mu-plugins").data?.["blog-analytics.php"]).toContain(
      "function blog_visitor_session_split(",
    );
    expect(configMap("blog-wordpress-mu-plugins").data?.["blog-analytics.php"]).toContain(
      "rowCount",
    );
  });

  test("scheduled workers read the Slack Secret as files where they send alerts", () => {
    for (const name of ["daily", "digest", "opendata"]) {
      const pod = cronPod(`blog-${name}`);
      const c = only(pod.containers, `${name} container`);
      expect(volumeNamed(pod.volumes, "slack").secret?.secretName).toBe("blog-slack");
      // Mounted at SLACK_DIR (config-contract.test.ts).
      expect(c.volumeMounts.find((m) => m.name === "slack")).toMatchObject({ readOnly: true });
      expect(c.env.some((e) => e.name.startsWith("SLACK"))).toBe(false);
    }
  });

  test("writers require the publisher credential and only article writers get the model key", () => {
    for (const job of ["daily", "digest"]) {
      const env = only(cronPod(`blog-${job}`).containers, `${job} container`).env;
      const ref = (n: string) =>
        only(
          env.filter((e) => e.name === n),
          n,
        ).valueFrom?.secretKeyRef;
      if (job === "digest") {
        expect(env.some((e) => e.name === "LLM_API_KEY")).toBe(false);
      } else {
        expect(ref("LLM_API_KEY")).toEqual({ name: "blog-llm", key: "LLM_API_KEY" });
      }
      expect(ref("WP_USER")).toEqual({ name: "blog-wp-publisher", key: "WP_USER" });
      expect(ref("WP_APP_PASSWORD")).toEqual({ name: "blog-wp-publisher", key: "WP_APP_PASSWORD" });
    }
  });

  test("wp-setup is a PostSync hook with WP-CLI and a token only in its setup container", () => {
    expect(setup.metadata.annotations).toEqual({
      "argocd.argoproj.io/hook": "PostSync",
      "argocd.argoproj.io/hook-delete-policy": "BeforeHookCreation,HookSucceeded",
    });
    expect(setup.metadata.labels["app.kubernetes.io/component"]).toBe("wp-setup");
    const pod = setup.spec.template.spec;
    expect(pod.serviceAccountName).toBe("blog-wp-setup");
    const c = only(pod.containers, "setup container");
    expect(c.image).toStartWith("docker.io/library/wordpress:cli-");
    expect(volumeNamed(pod.volumes, "kube-api").projected).toBeDefined();
    const tokenUsers = allContainers(pod).filter((x) =>
      x.volumeMounts.some((m) => m.name === "kube-api"),
    );
    expect(tokenUsers.map((x) => x.name)).toEqual(["setup"]);
  });

  test("default deny covers both directions and each allowed flow is explicit", () => {
    const deny = policy("blog-default-deny");
    expect(deny.podSelector).toEqual({});
    expect(deny.policyTypes.toSorted()).toEqual(["Egress", "Ingress"]);
    expect(deny.ingress).toEqual([]);
    expect(deny.egress).toEqual([]);
    expect(peers(policy("blog-wordpress").ingress, 80, "from")).toEqual([
      "cloudflared",
      "worker",
      "wp-setup",
    ]);
    expect(peers(policy("blog-db").ingress, 3306, "from")).toEqual([
      "visitors",
      "wordpress",
      "wp-setup",
    ]);
    expect(peers(policy("blog-visitors").egress, 3306, "to")).toEqual(["mariadb"]);
    expect(peers(policy("blog-visitors").egress, 443, "to")).toEqual(["0.0.0.0/0"]);
    expect(peers(policy("blog-wordpress").egress, 3306, "to")).toEqual(["mariadb"]);
    expect(peers(policy("blog-wordpress").egress, 443, "to")).toEqual(["0.0.0.0/0"]);
    expect(peers(policy("blog-cloudflared").egress, 80, "to")).toEqual(["wordpress"]);
    expect(peers(policy("blog-worker").egress, 80, "to")).toEqual(["wordpress"]);
    expect(peers(policy("blog-wp-setup").egress, 3306, "to")).toEqual(["mariadb"]);
    expect(peers(policy("blog-wp-setup").egress, 6443, "to")).toEqual(["192.168.50.220/32"]);
    // Egress into another namespace names neither its ports nor, for the model proxy, its pods:
    // the pods behind LLM_BASE_URL moved from 8317 to 8316, then to cpa-admission on 8080
    // (2026-11-20/21), and each pinned rule stopped every daily run. Cluster DNS keeps 53, the
    // protocol's own port.
    const elsewhere = (rule: z.infer<typeof PolicyRule>) =>
      rule.to.some((peer) => peer["namespaceSelector"] !== undefined);
    for (const { metadata, spec } of policies) {
      for (const rule of spec.egress.filter(elsewhere)) {
        const dns = rule.to.every(
          (peer) => peer.podSelector?.matchLabels["k8s-app"] === "kube-dns",
        );
        expect(rule.ports, metadata.name).toEqual(
          dns
            ? [
                { protocol: "UDP", port: 53 },
                { protocol: "TCP", port: 53 },
              ]
            : [],
        );
      }
    }
    expect(policy("blog-worker").egress.filter(elsewhere)).toEqual([
      {
        from: [],
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "youtube" } } }],
        ports: [],
      },
    ]);
  });
});

describe("blog runner", () => {
  const sts = named(select(blog, "StatefulSet", StatefulSet), "blog-runner");
  const pod = sts.spec.template.spec;
  const c = only(pod.containers, "runner container");

  test("is bound to this repository only and uses the blog runner image (digest pinned at rollout)", () => {
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    expect(env["GITHUB_REPOSITORY"]).toBe("jclee941/blog");
    expect(env["RUNNER_LABELS"]).toBe("self-hosted,blog,k3s,docker");
    // The digest is appended after the authorized push (ops/README.md); until then the tag is the identity.
    expect(c.image).toMatch(
      /^ghcr\.io\/jclee941\/blog\/github-runner:src-[0-9a-f]{16}(@sha256:[0-9a-f]{64})?$/,
    );
    expect(c.securityContext.privileged).toBeUndefined();
    expect(c.resources.limits?.["memory"]).toBeDefined();
    expect(pod.serviceAccountName).toBe("blog-runner");
  });

  test("bootstraps from an optional one-time registration token and stores identity on a PVC, with no PAT", () => {
    expect(c.env.map((e) => e.name)).not.toContain("GITHUB_PAT_FILE");
    expect(pod.volumes.map((v) => v.name)).not.toContain("github-pat");
    const registration = volumeNamed(pod.volumes, "registration").secret;
    expect(registration?.secretName).toBe("blog-runner-registration");
    expect(registration?.optional).toBe(true);
    expect(registration?.defaultMode).toBe(0o400);
    const mount = (name: string) =>
      only(
        c.volumeMounts.filter((m) => m.name === name),
        name,
      );
    expect(mount("registration").mountPath).toBe("/var/run/secrets/github-runner");
    expect(mount("runner-state").mountPath).toBe("/runner-state");
    const claim = only(sts.spec.volumeClaimTemplates, "volumeClaimTemplate");
    expect(claim.metadata.name).toBe("runner-state");
    expect(claim.spec.storageClassName).toBe("local-path");
    expect(claim.spec.resources.requests.storage).toBe("64Mi");
  });

  test("uses the node's docker socket and mounts no registry credential", () => {
    expect(volumeNamed(pod.volumes, "docker-socket").hostPath?.path).toBe("/var/run/docker.sock");
    // release.yml logs in to ghcr.io with its job token; the registration token is the only Secret.
    expect(pod.volumes.flatMap((v) => v.secret?.secretName ?? [])).toEqual([
      "blog-runner-registration",
    ]);
  });

  test("only the default deny, shared DNS and runner policy select the runner", () => {
    const labels = sts.spec.template.metadata?.labels;
    expect(labels).toEqual({
      "app.kubernetes.io/name": "blog",
      "app.kubernetes.io/component": "runner",
    });
    const policies = select(blog, "NetworkPolicy", NetworkPolicy);
    const runner = named(policies, "blog-runner").spec;
    expect(runner.podSelector).toEqual({
      matchLabels: { "app.kubernetes.io/name": "blog", "app.kubernetes.io/component": "runner" },
    });
    expect(runner.policyTypes.toSorted()).toEqual(["Egress", "Ingress"]);
    expect(runner.ingress).toEqual([]);
    // Exactly the documented egress, the API server and public port 443 (release pins go over
    // ssh.github.com:443): a further port must name its consumer here.
    expect(runner.egress).toEqual([
      {
        from: [],
        to: [{ ipBlock: { cidr: "192.168.50.220/32" } }],
        ports: [{ protocol: "TCP", port: 6443 }],
      },
      {
        from: [],
        to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.42.0.0/16", "10.43.0.0/16"] } }],
        ports: [{ protocol: "TCP", port: 443 }],
      },
    ]);
    const dns = named(policies, "blog-allow-dns").spec;
    expect(dns.podSelector).toEqual({});
    expect(dns.policyTypes).toEqual(["Egress"]);
    expect(dns.egress).toEqual([
      {
        from: [],
        to: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
            podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
          },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
    ]);
    for (const { metadata, spec } of policies) {
      if (["blog-default-deny", "blog-allow-dns", "blog-runner"].includes(metadata.name)) continue;
      const component = z
        .strictObject({
          matchLabels: z.strictObject({ "app.kubernetes.io/component": z.string() }),
        })
        .parse(spec.podSelector).matchLabels["app.kubernetes.io/component"];
      expect(labels?.["app.kubernetes.io/component"], metadata.name).not.toBe(component);
    }
  });
});

describe("Terraform state access in blog", () => {
  const role = named(select(blog, "Role", Role), "blog-terraform-state");

  const unnamedVerbs = (resource: string) =>
    new Set(
      role.rules
        .filter((r) => r.resourceNames === undefined && r.resources.includes(resource))
        .flatMap((r) => r.verbs),
    );
  const namedVerbs = (resource: string, name: string) =>
    new Set(
      role.rules
        .filter((r: Rule) => r.resources.includes(resource) && r.resourceNames?.includes(name))
        .flatMap((r) => r.verbs),
    );

  test("grants the runner only Secret and Lease verbs inside blog", () => {
    expect(new Set(role.rules.flatMap((r) => r.resources))).toEqual(new Set(["secrets", "leases"]));
    expect(new Set(role.rules.flatMap((r) => r.verbs)).has("*")).toBe(false);
    const binding = named(select(blog, "RoleBinding", RoleBinding), "blog-terraform-state");
    expect(binding.subjects).toEqual([
      { kind: "ServiceAccount", name: "blog-runner", namespace: "blog" },
    ]);
  });

  test("covers preflight and limits unnamed access to create and Secret listing", () => {
    expect(unnamedVerbs("secrets")).toEqual(new Set(["create", "list"]));
    expect(unnamedVerbs("leases")).toEqual(new Set(["create"]));
  });

  test("grants get on the Cloudflare credentials Secret by name and no destructive verb on it", () => {
    const verbs = namedVerbs("secrets", "blog-cloudflare-credentials");
    expect(verbs.has("get")).toBe(true);
    for (const verb of ["update", "patch", "delete", "list", "watch"])
      expect(verbs.has(verb), verb).toBe(false);
    expect(unnamedVerbs("secrets").has("delete")).toBe(false);
    expect(unnamedVerbs("secrets").has("patch")).toBe(false);
  });

  test("limits named state and lock operations to the default workspace", () => {
    expect(role.rules.flatMap((r) => r.resourceNames ?? []).toSorted()).toEqual([
      "blog-cloudflare-credentials",
      "lock-tfstate-default-cloudflare",
      "tfstate-default-cloudflare",
    ]);
    expect(namedVerbs("secrets", "tfstate-default-cloudflare")).toEqual(
      new Set(["get", "update", "patch", "delete"]),
    );
    expect(namedVerbs("leases", "lock-tfstate-default-cloudflare")).toEqual(
      new Set(["get", "update", "patch", "delete"]),
    );
    expect(unnamedVerbs("leases").has("delete")).toBe(false);
  });
});

describe("Argo CD scope", () => {
  const docs = parseDocs(readFileSync(`${root}ops/argocd/applications.yaml`, "utf8"));
  const projects = select(docs, "AppProject", AppProject);
  const apps = select(docs, "Application", Application);

  test("each project reaches one namespace, one repository and no cluster-scoped kinds", () => {
    expect(projects.map((p) => p.metadata.name)).toEqual(["blog"]);
    for (const p of projects) {
      expect(p.spec.sourceRepos).toEqual(["git@github.com:jclee941/blog.git"]);
      expect(p.spec.destinations).toHaveLength(1);
      expect(only(p.spec.destinations, "destination").namespace).toBe(p.metadata.name);
      expect(p.spec.clusterResourceWhitelist).toBeUndefined();
      expect(p.spec.namespaceResourceWhitelist.map((r) => r.kind)).not.toContain("Secret");
    }
    // Without these the MariaDB StatefulSet and the PostSync wp-setup hook are rejected.
    const blogKinds = named(projects, "blog").spec.namespaceResourceWhitelist.map((r) => r.kind);
    expect(blogKinds).toContain("Job");
    expect(blogKinds).toContain("StatefulSet");
    expect(blogKinds).toContain("ServiceAccount");
  });

  test("each application tracks main of the blog repository in its own project and namespace", () => {
    expect(apps.map((app) => app.metadata.name)).toEqual(["blog"]);
    for (const a of apps) {
      expect(a.spec.project).toBe(a.metadata.name);
      expect(a.spec.source.repoURL).toBe("git@github.com:jclee941/blog.git");
      expect(a.spec.source.targetRevision).toBe("main");
      expect(a.spec.source.path).toBe("deploy/k3s");
      expect(a.spec.destination.namespace).toBe(a.metadata.name);
      expect(a.metadata.finalizers).toBeUndefined();
    }
  });

  test("self-heals and prunes while respecting only the runner's live scale", () => {
    const { spec } = named(apps, "blog");
    expect(spec.syncPolicy.automated).toEqual({ prune: true, selfHeal: true });
    expect(spec.syncPolicy.syncOptions).toContain("RespectIgnoreDifferences=true");
    expect(spec.ignoreDifferences).toEqual([
      {
        group: "apps",
        kind: "StatefulSet",
        name: "blog-runner",
        namespace: "blog",
        jsonPointers: ["/spec/replicas"],
      },
    ]);
  });
});
