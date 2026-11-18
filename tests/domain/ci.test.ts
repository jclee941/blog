import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const script = join(root, ".cicd/cloudflare/run.sh");

function stub(dir: string, name: string, body: string) {
  const p = join(dir, name);
  writeFileSync(p, "#!/usr/bin/env bash\n" + body);
  chmodSync(p, 0o755);
}

async function run(mode: string, env: Record<string, string>, bin?: string) {
  const proc = Bun.spawn(["bash", script, mode], {
    env: { PATH: (bin ? bin + ":" : "") + "/usr/bin:/bin", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

const trusted = {
  GITHUB_REPOSITORY: "jclee941/blog",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
};

test("script is valid bash", async () => {
  const p = Bun.spawn(["bash", "-n", script]);
  expect(await p.exited).toBe(0);
});

test("rejects an unknown mode", async () => {
  expect((await run("destroy", trusted)).code).toBe(64);
});

test("refuses pull_request events", async () => {
  const r = await run("apply", { ...trusted, GITHUB_EVENT_NAME: "pull_request" });
  expect(r.code).toBe(2);
  expect(r.err).toContain("not trusted");
});

test("refuses non-main refs and foreign repositories", async () => {
  expect((await run("plan", { ...trusted, GITHUB_REF: "refs/heads/feature" })).err).toContain(
    "refs/heads/main",
  );
  expect((await run("plan", { ...trusted, GITHUB_REPOSITORY: "evil/blog" })).err).toContain(
    "not jclee941/blog",
  );
});

test("fails closed outside the cluster before Terraform runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domain-stub-"));
  try {
    const log = join(dir, "calls.log");
    for (const c of ["terraform", "kubectl", "jq", "curl", "base64"])
      stub(dir, c, `echo "$(basename "$0")" >> ${log}\nexit 1`);
    const r = await run("apply", trusted, dir);
    expect(r.code).toBe(2);
    expect(r.err).toContain("not running inside the cluster");
    expect(() => readFileSync(log)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed when the state namespace denies access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domain-stub-"));
  try {
    const log = join(dir, "calls.log");
    for (const c of ["terraform", "jq", "curl", "base64"])
      stub(dir, c, `echo "$(basename "$0")" >> ${log}\nexit 0`);
    stub(dir, "kubectl", `echo "kubectl $1" >> ${log}\n[ "$1" = auth ] && echo no\nexit 1`);
    const r = await run("apply", { ...trusted, KUBERNETES_SERVICE_HOST: "10.0.0.1" }, dir);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no 'get secrets/tfstate-default-cloudflare' in blog");
    expect(readFileSync(log, "utf8")).not.toContain("terraform");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed when the credential Secret is unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domain-stub-"));
  try {
    const log = join(dir, "calls.log");
    for (const c of ["terraform", "jq", "curl", "base64"])
      stub(dir, c, `echo "$(basename "$0")" >> ${log}\nexit 0`);
    stub(
      dir,
      "kubectl",
      `case "$*" in
  "auth can-i get secrets/tfstate-default-cloudflare -n blog" | \\
  "auth can-i update secrets/tfstate-default-cloudflare -n blog" | \\
  "auth can-i get leases.coordination.k8s.io/lock-tfstate-default-cloudflare -n blog" | \\
  "auth can-i update leases.coordination.k8s.io/lock-tfstate-default-cloudflare -n blog" | \\
  "auth can-i create secrets -n blog" | "auth can-i list secrets -n blog" | \\
  "auth can-i create leases.coordination.k8s.io -n blog") echo yes; exit 0 ;;
esac
exit 1`,
    );
    const r = await run("apply", { ...trusted, KUBERNETES_SERVICE_HOST: "10.0.0.1" }, dir);
    expect(r.code).toBe(2);
    expect(r.err).toContain("cannot read Secret blog/blog-cloudflare-credentials");
    expect(() => readFileSync(log)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terraform mock-provider suite passes", async () => {
  const p = Bun.spawn(["bash", join(root, "tests/domain/run-terraform-tests.sh")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(out).toContain("Success!");
}, 120_000);
