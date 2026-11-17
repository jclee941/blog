import { expect, test } from "bun:test";
import { z } from "zod";
import { root, sh } from "./sh";

test("runner model egress reaches only the youtube cpa-core pods on TCP 8317", async () => {
  const rendered = await sh(["kubectl", "kustomize", "deploy/k3s/ci"], { cwd: root });
  expect(rendered.code).toBe(0);
  const docs = z.array(z.object({ kind: z.string() }).loose()).parse(Bun.YAML.parse(rendered.out));
  const policy = z
    .object({
      metadata: z.object({ name: z.literal("runner"), namespace: z.literal("blog-ci") }),
      spec: z.object({
        egress: z.array(
          z.object({
            to: z.array(z.unknown()),
            ports: z.array(z.object({ protocol: z.string(), port: z.number() })),
          }),
        ),
      }),
    })
    .parse(docs.find((d) => d.kind === "NetworkPolicy"));
  const model = policy.spec.egress.filter((rule) => rule.ports.some((port) => port.port === 8317));
  expect(model).toEqual([
    {
      to: [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "youtube" } },
          podSelector: { matchLabels: { "app.kubernetes.io/component": "cpa-core" } },
        },
      ],
      ports: [{ protocol: "TCP", port: 8317 }],
    },
  ]);
});
