import { expect, test } from "bun:test";
import { z } from "zod";
import { root, sh } from "./sh";

const Rule = z.object({
  apiGroups: z.array(z.string()),
  resources: z.array(z.string()),
  resourceNames: z.array(z.string()).optional(),
  verbs: z.array(z.string()),
});
const Metadata = z.object({ name: z.string(), namespace: z.string() });
const Document = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("Role"), metadata: Metadata, rules: z.array(Rule) }),
  z.object({
    kind: z.literal("RoleBinding"),
    metadata: Metadata,
    subjects: z.array(z.object({ kind: z.string(), name: z.string(), namespace: z.string() })),
    roleRef: z.object({ apiGroup: z.string(), kind: z.string(), name: z.string() }),
  }),
]);
const rendered = await sh(["kubectl", "kustomize", "deploy/k3s"], { cwd: root });
if (rendered.code !== 0) throw new Error(rendered.err);
const docs = z
  .array(z.object({ kind: z.string() }).loose())
  .parse(Bun.YAML.parse(rendered.out))
  .filter((d) => ["Role", "RoleBinding"].includes(d.kind))
  .map((d) => Document.parse(d));

test("job monitoring grants only Jobs/pods listing and pod log reads to the blog runner", () => {
  const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "job-watch");
  const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "job-watch");
  if (role?.kind !== "Role" || binding?.kind !== "RoleBinding")
    throw new Error("missing watcher RBAC");
  expect(role.metadata.namespace).toBe("blog");
  expect(role.rules).toEqual([
    { apiGroups: ["batch"], resources: ["jobs"], verbs: ["get", "list"] },
    { apiGroups: [""], resources: ["pods"], verbs: ["get", "list"] },
    { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
  ]);
  expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "runner", namespace: "blog" }]);
  expect(binding.roleRef).toEqual({
    apiGroup: "rbac.authorization.k8s.io",
    kind: "Role",
    name: "job-watch",
  });
});

test("existing Secret writers retain their named Secret boundaries", () => {
  const roles = docs.filter((d) => d.kind === "Role");
  expect(roles.map((r) => r.metadata.name).toSorted()).toEqual([
    "connector-token-writer",
    "job-watch",
    "terraform-state",
    "wp-setup",
  ]);
  for (const [name, secret] of [
    ["connector-token-writer", "blog-cloudflared-token"],
    ["wp-setup", "blog-wp-publisher"],
  ] as const) {
    const role = roles.find((r) => r.metadata.name === name);
    if (!role) throw new Error("missing Secret writer");
    for (const rule of role.rules) {
      expect(rule.resources).toEqual(["secrets"]);
      expect(rule.verbs).not.toContain("list");
      expect(rule.verbs).not.toContain("watch");
      if (rule.resourceNames === undefined) expect(rule.verbs).toEqual(["create"]);
      else expect(rule.resourceNames).toEqual([secret]);
    }
  }
  const setup = roles.find((r) => r.metadata.name === "wp-setup");
  expect(setup?.rules.flatMap((r) => r.verbs).toSorted()).toEqual(["create", "get", "patch"]);
  const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "wp-setup");
  if (binding?.kind !== "RoleBinding") throw new Error("missing setup binding");
  expect(binding.subjects).toEqual([
    { kind: "ServiceAccount", name: "blog-wp-setup", namespace: "blog" },
  ]);
});
