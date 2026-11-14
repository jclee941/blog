import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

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
  livenessProbe: z.looseObject({ httpGet: z.looseObject({ path: z.string() }) }).optional(),
  readinessProbe: z.looseObject({ httpGet: z.looseObject({ path: z.string() }) }).optional(),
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
});
const Pod = z.looseObject({
  containers: z.array(Container),
  serviceAccountName: z.string().optional(),
  automountServiceAccountToken: z.boolean().optional(),
  nodeSelector: z.record(z.string(), z.string()).default({}),
  securityContext: z
    .looseObject({
      runAsNonRoot: z.boolean().optional(),
      seccompProfile: z.looseObject({ type: z.string() }).optional(),
    })
    .default({}),
  volumes: z.array(Volume).default([]),
});
const Template = z.looseObject({ spec: Pod });

const Doc = z.looseObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.looseObject({
    name: z.string(),
    namespace: z.string().optional(),
    annotations: z.record(z.string(), z.string()).optional(),
    finalizers: z.array(z.string()).optional(),
  }),
});
type Doc = z.infer<typeof Doc>;

const Deployment = Doc.extend({
  spec: z.looseObject({ replicas: z.number(), template: Template }),
});
const StatefulSet = Doc.extend({
  spec: z.looseObject({
    template: Template,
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
    jobTemplate: z.looseObject({ spec: z.looseObject({ template: Template }) }),
  }),
});
const Job = Doc.extend({
  metadata: Doc.shape.metadata.extend({ labels: z.record(z.string(), z.string()) }),
  spec: z.looseObject({ backoffLimit: z.number(), template: Template }),
});
const Service = Doc.extend({
  spec: z.looseObject({
    type: z.string(),
    ports: z.array(z.looseObject({ port: z.number(), nodePort: z.number().optional() })),
  }),
});
const Claim = Doc.extend({ spec: z.looseObject({ storageClassName: z.string() }) });
const ConfigMap = Doc.extend({ data: z.record(z.string(), z.string()) });
const NetworkPolicy = Doc.extend({
  spec: z.looseObject({
    podSelector: z.record(z.string(), z.unknown()),
    policyTypes: z.array(z.string()),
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
    source: z.looseObject({ repoURL: z.string(), targetRevision: z.string() }),
    destination: z.looseObject({ namespace: z.string() }),
  }),
});

function parseDocs(yaml: string): Doc[] {
  const parsed: unknown = Bun.YAML.parse(yaml);
  return z.array(Doc).parse(Array.isArray(parsed) ? parsed : [parsed]);
}

function render(path: string): Doc[] {
  const result = Bun.spawnSync(["kubectl", "kustomize", path], {
    cwd: root,
    env: process.env,
    stdin: "ignore",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return parseDocs(result.stdout.toString());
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
const ci = render("deploy/k3s/ci");
const infra = render("deploy/k3s/infra");

function podSpecs(docs: Doc[]) {
  return [
    ...select(docs, "Deployment", Deployment).map((d) => ({
      name: d.metadata.name,
      pod: d.spec.template.spec,
    })),
    ...select(docs, "StatefulSet", StatefulSet).map((d) => ({
      name: d.metadata.name,
      pod: d.spec.template.spec,
    })),
    ...select(docs, "CronJob", CronJob).map((d) => ({
      name: d.metadata.name,
      pod: d.spec.jobTemplate.spec.template.spec,
    })),
    ...select(docs, "Job", Job).map((d) => ({ name: d.metadata.name, pod: d.spec.template.spec })),
  ];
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
    for (const d of [...blog, ...ci, ...infra]) {
      expect(clusterScoped.has(d.kind), `${d.kind}/${d.metadata.name}`).toBe(false);
      expect(d.kind).not.toBe("Secret");
      expect(d.metadata.namespace, `${d.kind}/${d.metadata.name}`).toBeDefined();
    }
    expect(new Set(blog.map((d) => d.metadata.namespace))).toEqual(new Set(["blog"]));
    expect(new Set(ci.map((d) => d.metadata.namespace))).toEqual(new Set(["blog-ci"]));
    expect(new Set(infra.map((d) => d.metadata.namespace))).toEqual(new Set(["blog-infra"]));
  });
});

describe("blog runtime", () => {
  test("every container has requests, limits and no mutable image tag", () => {
    for (const { name, pod } of podSpecs(blog)) {
      for (const c of pod.containers) {
        const id = `${name}/${c.name}`;
        expect(c.resources.requests?.["cpu"], id).toBeDefined();
        expect(c.resources.requests?.["memory"], id).toBeDefined();
        expect(c.resources.limits?.["cpu"], id).toBeDefined();
        expect(c.resources.limits?.["memory"], id).toBeDefined();
        expect(c.image, id).toMatch(/:[^/:@]+$|@sha256:[0-9a-f]{64}$/);
        expect(c.image, id).not.toMatch(/:latest($|@)/);
      }
    }
  });

  test("workloads are non-root, read-only, unprivileged and use no default account or token", () => {
    for (const { name, pod } of podSpecs(blog)) {
      expect(pod.securityContext.runAsNonRoot, name).toBe(true);
      expect(pod.securityContext.seccompProfile?.type, name).toBe("RuntimeDefault");
      expect(pod.serviceAccountName, name).toMatch(/^blog-/);
      expect(pod.automountServiceAccountToken, name).toBe(false);
      for (const c of pod.containers) {
        expect(c.securityContext.readOnlyRootFilesystem, name).toBe(true);
        expect(c.securityContext.allowPrivilegeEscalation, name).toBe(false);
        expect(c.securityContext.capabilities?.drop, name).toEqual(["ALL"]);
      }
    }
  });

  test("web is one replica with health and readiness probes on the contract paths", () => {
    const web = named(select(blog, "Deployment", Deployment), "web");
    expect(web.spec.replicas).toBe(1);
    const c = only(web.spec.template.spec.containers, "web container");
    expect(c.command).toEqual(["bun", "run", "start"]);
    expect(c.livenessProbe?.httpGet.path).toBe("/healthz");
    expect(c.readinessProbe?.httpGet.path).toBe("/readyz");
    expect(
      only(
        c.volumeMounts.filter((m) => m.mountPath === "/data"),
        "/data mount",
      ).readOnly,
    ).toBe(true);
  });

  test("Service publishes NodePort 30900 and the in-cluster origin the domain workspace expects", () => {
    const svc = only(select(blog, "Service", Service), "Service");
    expect(svc.metadata.name).toBe("blog");
    expect(svc.spec.type).toBe("NodePort");
    const port = only(svc.spec.ports, "Service port");
    expect(port.port).toBe(8080);
    expect(port.nodePort).toBe(30900);
  });

  test("state lives on local-path with explicit classes and cannot be pruned by Argo CD", () => {
    const pvcs = select(blog, "PersistentVolumeClaim", Claim);
    expect(named(pvcs, "blog-data").spec.storageClassName).toBe("local-path");
    expect(named(pvcs, "blog-backup").spec.storageClassName).toBe("nfs-nas");
    for (const p of pvcs) {
      expect(p.metadata.annotations?.["argocd.argoproj.io/sync-options"]).toContain("Prune=false");
    }
  });

  test("scheduled jobs forbid overlap, run the contract commands and stay on the data node", () => {
    const jobs = select(blog, "CronJob", CronJob);
    expect(jobs.map((j) => j.metadata.name).sort()).toEqual([
      "backup",
      "backup-offload",
      "daily",
      "reports",
    ]);
    const pod = (n: string) => named(jobs, n).spec.jobTemplate.spec.template.spec;
    const cmd = (n: string) => only(pod(n).containers, `${n} container`).command;
    expect(cmd("daily")).toEqual(["bun", "run", "job:daily"]);
    expect(cmd("reports")).toEqual(["bun", "run", "job:reports"]);
    expect(cmd("backup")).toEqual(["bun", "run", "job:backup"]);
    for (const j of jobs) {
      expect(j.spec.concurrencyPolicy).toBe("Forbid");
      expect(j.spec.timeZone).toBe("Asia/Seoul");
      expect(j.spec.jobTemplate.spec.template.spec.nodeSelector["kubernetes.io/hostname"]).toBe(
        "jclee-prd",
      );
    }
  });

  test("the PostSync rebuild hook runs job:rebuild with the daily image, data and no egress rule", () => {
    const hook = only(select(blog, "Job", Job), "Job");
    expect(hook.metadata.annotations).toEqual({
      "argocd.argoproj.io/hook": "PostSync",
      "argocd.argoproj.io/hook-delete-policy": "BeforeHookCreation,HookSucceeded",
    });
    // "worker" would select the egress NetworkPolicy; rebuild calls no model or source.
    expect(hook.metadata.labels["app.kubernetes.io/component"]).toBe("rebuild");
    const pod = hook.spec.template.spec;
    const daily = named(select(blog, "CronJob", CronJob), "daily").spec.jobTemplate.spec.template
      .spec;
    const c = only(pod.containers, "rebuild container");
    expect(c.command).toEqual(["bun", "run", "job:rebuild"]);
    expect(c.image).toBe(only(daily.containers, "daily container").image);
    expect(c.env).toEqual([]);
    expect(pod.nodeSelector).toEqual(daily.nodeSelector);
    expect(c.volumeMounts.map((m) => [m.mountPath, m.readOnly])).toEqual([
      ["/data", undefined],
      ["/tmp", undefined],
    ]);
  });

  test("model key is required for the daily job, Google keys are optional, no value is in the manifests", () => {
    const env = (n: string) =>
      only(
        named(select(blog, "CronJob", CronJob), n).spec.jobTemplate.spec.template.spec.containers,
        `${n} container`,
      ).env;
    const llm = only(
      env("daily").filter((e) => e.name === "LLM_API_KEY"),
      "LLM_API_KEY",
    );
    expect(llm.valueFrom?.secretKeyRef?.optional).toBeUndefined();
    expect(llm.value).toBeUndefined();
    for (const e of env("reports")) expect(e.valueFrom?.secretKeyRef?.optional).toBe(true);
    const config = only(select(blog, "ConfigMap", ConfigMap), "ConfigMap");
    expect(JSON.stringify(config.data)).not.toMatch(/API_KEY|SECRET|TOKEN/);
    expect(config.data["ADSENSE_ENABLED"]).toBe("false");
  });

  test("default deny covers both directions", () => {
    const deny = named(select(blog, "NetworkPolicy", NetworkPolicy), "default-deny");
    expect(deny.spec.podSelector).toEqual({});
    expect(deny.spec.policyTypes.toSorted()).toEqual(["Egress", "Ingress"]);
  });

  test("the runner account can write only the connector token Secret in blog", () => {
    const role = only(select(blog, "Role", Role), "Role");
    const secretRules = role.rules.filter((r) => r.resources.includes("secrets"));
    expect(role.rules).toHaveLength(secretRules.length);
    expect(secretRules.flatMap((r) => r.verbs)).not.toContain("list");
    expect(secretRules.flatMap((r) => r.verbs)).not.toContain("watch");
    const limited = secretRules.filter((r) => r.resourceNames !== undefined);
    expect(limited.every((r) => r.resourceNames?.join() === "blog-cloudflared-token")).toBe(true);
  });
});

describe("blog-ci runner", () => {
  const sts = only(select(ci, "StatefulSet", StatefulSet), "StatefulSet");
  const pod = sts.spec.template.spec;
  const c = only(pod.containers, "runner container");

  test("is bound to this repository only and uses the blog runner image (digest pinned at rollout)", () => {
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    expect(env["GITHUB_REPOSITORY"]).toBe("jclee941/blog");
    expect(env["RUNNER_LABELS"]).toBe("self-hosted,blog,k3s,docker");
    // The digest is appended after the authorized push (ops/README.md); until then the tag is the identity.
    expect(c.image).toMatch(
      /^registry\.jclee\.me\/blog\/github-runner:src-[0-9a-f]{16}(@sha256:[0-9a-f]{64})?$/,
    );
    expect(c.securityContext.privileged).toBeUndefined();
    expect(c.resources.limits?.["memory"]).toBeDefined();
    expect(pod.serviceAccountName).toBe("runner");
  });

  test("bootstraps from an optional one-time registration token and stores identity on a PVC, with no PAT", () => {
    expect(c.env.map((e) => e.name)).not.toContain("GITHUB_PAT_FILE");
    expect(pod.volumes.map((v) => v.name)).not.toContain("github-pat");
    const registration = volumeNamed(pod.volumes, "registration").secret;
    expect(registration?.secretName).toBe("blog-ci-runner-registration");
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

  test("keeps registry auth and the docker socket", () => {
    expect(volumeNamed(pod.volumes, "docker-socket").hostPath?.path).toBe("/var/run/docker.sock");
    expect(volumeNamed(pod.volumes, "registry-auth").secret?.secretName).toBe(
      "blog-ci-registry-auth",
    );
    expect(c.volumeMounts.map((m) => m.mountPath)).toContain("/root/.docker/config.json");
  });
});

describe("blog-infra Terraform state access", () => {
  const role = only(select(infra, "Role", Role), "Role");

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

  test("grants the runner only Secret and Lease verbs inside blog-infra", () => {
    expect(new Set(role.rules.flatMap((r) => r.resources))).toEqual(new Set(["secrets", "leases"]));
    expect(new Set(role.rules.flatMap((r) => r.verbs)).has("*")).toBe(false);
    const binding = only(select(infra, "RoleBinding", RoleBinding), "RoleBinding");
    expect(binding.subjects).toEqual([
      { kind: "ServiceAccount", name: "runner", namespace: "blog-ci" },
    ]);
  });

  test("covers the preflight verbs of .cicd/cloudflare/run.sh without a resource name", () => {
    for (const resource of ["secrets", "leases"]) {
      for (const verb of ["get", "create", "update"]) {
        expect(unnamedVerbs(resource).has(verb), `${verb} ${resource}`).toBe(true);
      }
    }
  });

  test("grants get on the Cloudflare credentials Secret by name and no destructive verb on it", () => {
    const verbs = namedVerbs("secrets", "blog-cloudflare-credentials");
    expect(verbs.has("get")).toBe(true);
    for (const verb of ["update", "patch", "delete", "list", "watch"])
      expect(verbs.has(verb), verb).toBe(false);
    expect(unnamedVerbs("secrets").has("delete")).toBe(false);
    expect(unnamedVerbs("secrets").has("patch")).toBe(false);
  });

  test("limits patch and delete to the state Secret and its lock Lease", () => {
    expect(namedVerbs("secrets", "tfstate-default-cloudflare")).toEqual(
      new Set(["patch", "delete"]),
    );
    expect(namedVerbs("leases", "lock-tfstate-default-cloudflare")).toEqual(
      new Set(["patch", "delete"]),
    );
    expect(unnamedVerbs("leases").has("delete")).toBe(false);
  });
});

describe("Argo CD scope", () => {
  const docs = parseDocs(readFileSync(`${root}ops/argocd/applications.yaml`, "utf8"));
  const projects = select(docs, "AppProject", AppProject);
  const apps = select(docs, "Application", Application);

  test("each project reaches one namespace, one repository and no cluster-scoped kinds", () => {
    expect(projects.map((p) => p.metadata.name).sort()).toEqual(["blog", "blog-ci", "blog-infra"]);
    for (const p of projects) {
      expect(p.spec.sourceRepos).toEqual(["git@github.com:jclee941/blog.git"]);
      expect(p.spec.destinations).toHaveLength(1);
      expect(only(p.spec.destinations, "destination").namespace).toBe(p.metadata.name);
      expect(p.spec.clusterResourceWhitelist).toBeUndefined();
      expect(p.spec.namespaceResourceWhitelist.map((r) => r.kind)).not.toContain("Secret");
    }
    // Without Job the PostSync rebuild hook is rejected and the sync fails.
    expect(named(projects, "blog").spec.namespaceResourceWhitelist.map((r) => r.kind)).toContain(
      "Job",
    );
  });

  test("each application tracks main of the blog repository in its own project and namespace", () => {
    expect(apps).toHaveLength(3);
    for (const a of apps) {
      expect(a.spec.project).toBe(a.metadata.name);
      expect(a.spec.source.repoURL).toBe("git@github.com:jclee941/blog.git");
      expect(a.spec.source.targetRevision).toBe("main");
      expect(a.spec.destination.namespace).toBe(a.metadata.name);
      expect(a.metadata.finalizers).toBeUndefined();
    }
  });
});
