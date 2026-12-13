import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { must, root, sh } from "./sh";

// The entrypoint runs against a runner directory whose config.sh/run.sh behave like the real ones at
// the file level: config.sh consumes ACTIONS_RUNNER_INPUT_TOKEN and writes the three identity files.
const entrypoint = join(root, ".cicd/runner/entrypoint.sh");
const token = "AAAAREGISTRATIONTOKENFORTESTS";
const repository = "jclee941/blog";
const identity = [".runner", ".credentials", ".credentials_rsaparams"];

let tmp = "";
let home = "";
let state = "";
let tokenFile = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "blog-runner-"));
  home = join(tmp, "home");
  state = join(tmp, "state");
  tokenFile = join(tmp, "registration_token");
  mkdirSync(home);
  mkdirSync(state);
  writeFileSync(
    join(home, "config.sh"),
    `#!/usr/bin/env bash
set -eu
echo "config $*" >> "${tmp}/calls.log"
[ -n "\${ACTIONS_RUNNER_INPUT_TOKEN:-}" ] || exit 3
url=""; while [ $# -gt 0 ]; do [ "$1" = --url ] && url="$2"; shift; done
printf '{"agentName":"blog-runner-0","gitHubUrl":"%s"}' "$url" > .runner
echo creds > .credentials; echo rsa > .credentials_rsaparams
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(home, "run.sh"),
    `#!/usr/bin/env bash
echo "run token=\${ACTIONS_RUNNER_INPUT_TOKEN:-unset}" >> "${tmp}/calls.log"
`,
    { mode: 0o755 },
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const start = () =>
  sh(["bash", entrypoint], {
    env: {
      GITHUB_REPOSITORY: repository,
      RUNNER_NAME: "blog-runner-0",
      RUNNER_LABELS: "self-hosted,blog,k3s,docker",
      RUNNER_HOME: home,
      RUNNER_STATE_DIR: state,
      RUNNER_WORK_DIR: join(tmp, "work"),
      RUNNER_REGISTRATION_TOKEN_FILE: tokenFile,
    },
  });
const calls = () =>
  existsSync(join(tmp, "calls.log")) ? readFileSync(join(tmp, "calls.log"), "utf8") : "";

test("first start registers once with the token and persists a private identity", async () => {
  writeFileSync(tokenFile, `${token}\n`);
  const r = await start();
  expect(r.code).toBe(0);
  expect(calls()).toContain(`--url https://github.com/${repository}`);
  expect(calls()).toContain("--labels self-hosted,blog,k3s,docker");
  expect(identity.map((f) => statSync(join(state, f)).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
});

test("the registration token never reaches output, argv or the running runner", async () => {
  writeFileSync(tokenFile, token);
  const r = await start();
  expect(r.code).toBe(0);
  expect(`${r.out}${r.err}${calls()}`).not.toContain(token);
  expect(calls()).toContain("run token=unset");
});

test("a restart reuses the persisted identity without any token", async () => {
  writeFileSync(tokenFile, token);
  expect((await start()).code).toBe(0);
  rmSync(tokenFile);
  for (const f of identity) rmSync(join(home, f));
  rmSync(join(tmp, "calls.log"));

  const r = await start();

  expect(r.code).toBe(0);
  expect(calls()).not.toContain("config ");
  expect(readFileSync(join(home, ".credentials"), "utf8")).toBe("creds\n");
});

test("refuses to start without an identity or a registration token", async () => {
  const r = await start();
  expect(r.code).toBe(78);
  expect(calls()).toBe("");
});

test("refuses a partial persisted identity instead of re-registering over it", async () => {
  writeFileSync(tokenFile, token);
  writeFileSync(join(state, ".runner"), "{}");
  const r = await start();
  expect(r.code).toBe(78);
  expect(calls()).toBe("");
});

test("refuses an identity registered for another repository", async () => {
  writeFileSync(join(state, ".runner"), '{"gitHubUrl":"https://github.com/jclee941/sns"}');
  writeFileSync(join(state, ".credentials"), "x");
  writeFileSync(join(state, ".credentials_rsaparams"), "x");
  const r = await start();
  expect(r.code).toBe(78);
  expect(calls()).toBe("");
});

// The runner image is built and pushed by hand (ops/README.md), so nothing else notices a change to
// its sources: the pinned tag must be `.cicd/build.sh identity .cicd/runner`, the app image's recipe.
// Changing those sources fails here until an image built from them is pushed and pinned.
test("deploy/k3s/runner.yaml pins the image built from the current .cicd/runner sources", async () => {
  const Image = z.object({ image: z.string() }).loose();
  const images = z
    .array(z.unknown())
    .parse(Bun.YAML.parse(readFileSync(join(root, "deploy/k3s/runner.yaml"), "utf8")))
    .flatMap((doc) => {
      const sts = z
        .object({
          kind: z.literal("StatefulSet"),
          spec: z.object({
            template: z.object({ spec: z.object({ containers: z.array(Image) }) }),
          }),
        })
        .safeParse(doc);
      return sts.success ? sts.data.spec.template.spec.containers.map((c) => c.image) : [];
    });
  const pinned = images.flatMap(
    (image) =>
      /^ghcr\.io\/jclee941\/blog\/github-runner:(src-[0-9a-f]{16})(@sha256:[0-9a-f]{64})?$/.exec(
        image,
      )?.[1] ?? [],
  );
  const built = await must(["bash", join(root, ".cicd/build.sh"), "identity", ".cicd/runner"]);
  expect(pinned).toEqual([built]);
});
