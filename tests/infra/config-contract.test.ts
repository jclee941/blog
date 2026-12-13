import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { EnvSchema, type Settings } from "../../automation/config";
import { kstDay } from "../../automation/digest";
import { publicationPeriod, RUN_BUDGET_MS, SHUTDOWN_MS } from "../../automation/worker";
import { shSync } from "../ci/sh";

// Each worker setting has one owner: a code default in automation/config.ts, a line of
// deploy/k3s/worker.env (ConfigMap blog-env), or a Job's own container env where Jobs differ. Values
// that depend on the schedules are checked as relations to the rendered CronJobs, never as copies.

const root = new URL("../..", import.meta.url).pathname;
// The worker image as jobs.yaml names it; the kustomization images entry adds tag and digest.
const WORKER_IMAGE = /^ghcr\.io\/jclee941\/blog\/app[:@]/;
// Read by the runtime, not by EnvSchema: the image sets NODE_ENV, HOME and TMPDIR, worker.env TZ.
const PROCESS_ENV: ReadonlySet<string> = new Set(["NODE_ENV", "HOME", "TMPDIR", "TZ"]);
// Commands whose run() returns before it waits for the writer lease (automation/worker.ts).
const LEASE_FREE: ReadonlySet<string> = new Set(["feeds", "opendata"]);
// The days the schedules are laid on; every worker CronJob repeats daily.
const FROM = Date.UTC(2026, 11, 14);
const DAYS = 3;
const DAY_MS = 86_400_000;
const PAIR = /^([A-Z][A-Z0-9_]*)=([^\s"']*)$/;

const shape: Readonly<Record<string, z.ZodType>> = EnvSchema.shape;
const budgets: Readonly<Record<string, number>> = RUN_BUDGET_MS;

const Container = z.looseObject({
  name: z.string(),
  image: z.string(),
  command: z.array(z.string()).default([]),
  // Only the forms effectiveEnv() models; another one fails here instead of being misread.
  envFrom: z
    .array(z.strictObject({ configMapRef: z.strictObject({ name: z.string() }) }))
    .default([]),
  env: z
    .array(
      z.union([
        z.strictObject({ name: z.string(), value: z.string() }),
        z.strictObject({
          name: z.string(),
          valueFrom: z.strictObject({
            secretKeyRef: z.looseObject({ name: z.string(), key: z.string() }),
          }),
        }),
      ]),
    )
    .default([]),
  volumeMounts: z.array(z.looseObject({ name: z.string(), mountPath: z.string() })).default([]),
});
type Container = z.infer<typeof Container>;
const CronJob = z.looseObject({
  metadata: z.looseObject({ name: z.string() }),
  spec: z.looseObject({
    schedule: z.string(),
    timeZone: z.string(),
    startingDeadlineSeconds: z.number().int().positive(),
    jobTemplate: z.looseObject({
      spec: z.looseObject({
        activeDeadlineSeconds: z.number().int().positive(),
        template: z.looseObject({
          spec: z.looseObject({
            initContainers: z.array(Container).default([]),
            containers: z.array(Container),
            volumes: z
              .array(
                z.looseObject({
                  name: z.string(),
                  persistentVolumeClaim: z.looseObject({ claimName: z.string() }).optional(),
                  secret: z.looseObject({ secretName: z.string() }).optional(),
                }),
              )
              .default([]),
          }),
        }),
      }),
    }),
  }),
});
type CronJob = z.infer<typeof CronJob>;
const ConfigMap = z.looseObject({
  metadata: z.looseObject({ name: z.string() }),
  data: z.record(z.string(), z.string()).default({}),
});
const Service = z.looseObject({
  metadata: z.looseObject({ name: z.string(), namespace: z.string() }),
  spec: z.looseObject({
    selector: z.record(z.string(), z.string()).default({}),
    ports: z.array(z.looseObject({ port: z.number() })),
  }),
});

function only<T>(items: readonly T[], what: string): T {
  const [first, ...rest] = items;
  if (first === undefined || rest.length > 0)
    throw new Error(`expected exactly one ${what}, found ${items.length}`);
  return first;
}

function pair(text: string, where: string): readonly [string, string] {
  const [, key, value] = PAIR.exec(text) ?? [];
  if (key === undefined || value === undefined) throw new Error(`${where}: not KEY=value: ${text}`);
  return [key, value];
}

/**
 * worker.env in the one form that kustomize (configMapGenerator envs) and docker run --env-file
 * read alike: KEY=value lines with nothing to unquote, trim or look up, comment and blank lines.
 */
function envFile(path: string): Readonly<Record<string, string>> {
  const text = readFileSync(`${root}${path}`, "utf8");
  if (!text.endsWith("\n") || text.includes("\r")) throw new Error(`${path}: LF lines only`);
  const env: Record<string, string> = {};
  for (const line of text.slice(0, -1).split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const [key, value] = pair(line, path);
    if (Object.hasOwn(env, key)) throw new Error(`${path}: ${key} is set twice`);
    env[key] = value;
  }
  return env;
}

/** ENV of the Dockerfile's last stage: the process environment the image itself sets. */
function imageEnv(): Readonly<Record<string, string>> {
  const stages = readFileSync(`${root}Dockerfile`, "utf8")
    .replaceAll("\\\n", " ")
    .split(/^FROM\s/m);
  const env: Record<string, string> = {};
  for (const line of (stages.at(-1) ?? "").split("\n")) {
    const instruction = /^ENV\s+(.*)$/.exec(line)?.[1];
    for (const text of instruction?.trim().split(/\s+/) ?? []) {
      const [key, value] = pair(text, "Dockerfile ENV");
      env[key] = value;
    }
  }
  return env;
}

function render(): unknown[] {
  const result = shSync(["kubectl", "kustomize", "deploy/k3s"]);
  if (result.code !== 0) throw new Error(`kubectl kustomize: ${result.err}`);
  const parsed: unknown = Bun.YAML.parse(result.out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

const docs = render();
function docsOf(kind: string): unknown[] {
  const Kind = z.looseObject({ kind: z.string() });
  return docs.filter((doc) => Kind.parse(doc).kind === kind);
}
// Only the CronJobs that run the worker image are held to the schema above.
const Images = z.looseObject({
  spec: z.looseObject({
    jobTemplate: z.looseObject({
      spec: z.looseObject({
        template: z.looseObject({
          spec: z.looseObject({ containers: z.array(z.looseObject({ image: z.string() })) }),
        }),
      }),
    }),
  }),
});
const workerEnv = envFile("deploy/k3s/worker.env");
const image = imageEnv();
const configMaps = docsOf("ConfigMap").map((doc) => ConfigMap.parse(doc));
const services = docsOf("Service").map((doc) => Service.parse(doc));
const cronJobs = docsOf("CronJob")
  .filter((doc) =>
    Images.parse(doc).spec.jobTemplate.spec.template.spec.containers.some((c) =>
      WORKER_IMAGE.test(c.image),
    ),
  )
  .map((doc) => CronJob.parse(doc));

function pod(job: CronJob) {
  return job.spec.jobTemplate.spec.template.spec;
}
function main(job: CronJob): Container {
  return only(pod(job).containers, `${job.metadata.name} container`);
}
function commandOf(job: CronJob): string {
  const [bun, cli, command, ...rest] = main(job).command;
  expect([bun, cli, rest], job.metadata.name).toEqual(["bun", "automation/cli.ts", []]);
  return command ?? "";
}
function cronJobRunning(command: string): CronJob {
  return only(
    cronJobs.filter((job) => commandOf(job) === command),
    `CronJob running ${command}`,
  );
}
function workerContainers(job: CronJob): Container[] {
  return [...pod(job).initContainers, ...pod(job).containers].filter((c) =>
    WORKER_IMAGE.test(c.image),
  );
}
/** What a worker container's process sees: image ENV, then envFrom, then env (Kubernetes order). */
function effectiveEnv(c: Container): Record<string, string> {
  const env: Record<string, string> = { ...image };
  for (const { configMapRef } of c.envFrom) {
    const source = only(
      configMaps.filter((map) => map.metadata.name === configMapRef.name),
      `ConfigMap ${configMapRef.name}`,
    );
    Object.assign(env, source.data);
  }
  for (const e of c.env)
    env[e.name] = "value" in e ? e.value : `stub-${e.valueFrom.secretKeyRef.key}`;
  return env;
}
function settingsOf(c: Container): Settings {
  return EnvSchema.parse(effectiveEnv(c));
}
/** The deadline of a Job, from its start; a late start is covered by span(). */
function deadlineMs(job: CronJob): number {
  return job.spec.jobTemplate.spec.activeDeadlineSeconds * 1000;
}
/** How long after its scheduled time a run's pods may still be running: late start plus deadline. */
function span(job: CronJob): number {
  return job.spec.startingDeadlineSeconds * 1000 + deadlineMs(job);
}

function field(text: string, min: number, max: number): number[] {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`unsupported cron field: ${text}`);
    const [, all, first, last, step] = match;
    const from = all ? min : Number(first);
    const to = all || (last === undefined && step !== undefined) ? max : Number(last ?? first);
    for (let value = from; value <= to; value += Number(step ?? 1)) values.add(value);
  }
  return [...values];
}
/**
 * The instant whose wall clock in timeZone reads `wall` (a wall-clock time written as UTC); exact
 * unless the zone changes its offset within a day of it.
 */
function zoned(timeZone: string, wall: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(wall);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const shown = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
  );
  return wall - (shown - wall);
}
/** Every scheduled start of a `m h * * *` CronJob over DAYS days from FROM, in order. */
function starts(job: CronJob): number[] {
  const [minute = "", hour = "", ...days] = job.spec.schedule.split(/\s+/);
  expect(days, job.metadata.name).toEqual(["*", "*", "*"]);
  const result: number[] = [];
  for (let day = 0; day < DAYS; day++) {
    for (const h of field(hour, 0, 23)) {
      for (const m of field(minute, 0, 59)) {
        result.push(zoned(job.spec.timeZone, FROM + day * DAY_MS + (h * 60 + m) * 60_000));
      }
    }
  }
  return result.toSorted((a, b) => a - b);
}

describe("worker settings", () => {
  test("every worker container reads worker.env as ConfigMap blog-env and no other ConfigMap", () => {
    const containers = cronJobs.flatMap(workerContainers);
    expect(containers.length).toBeGreaterThan(0);
    for (const c of containers) {
      const { configMapRef } = only(c.envFrom, `${c.name} envFrom`);
      expect(configMapRef.name).toStartWith("blog-env-");
      expect(effectiveEnv({ ...c, env: [] })).toEqual({ ...image, ...workerEnv });
    }
  });

  test("a setting is a code default, a worker.env line or a Job's own env, never two of them", () => {
    const keys = Object.keys(shape);
    const required = keys.filter((key) => shape[key]?.safeParse(undefined).success === false);
    // worker.env holds exactly the settings without a code default, plus TZ.
    expect(
      Object.keys(workerEnv)
        .filter((key) => !PROCESS_ENV.has(key))
        .toSorted(),
    ).toEqual(required.toSorted());
    expect(keys.filter((key) => PROCESS_ENV.has(key))).toEqual([]);
    // The image sets process settings only, and none that worker.env sets.
    for (const key of Object.keys(image)) {
      expect(PROCESS_ENV.has(key), key).toBe(true);
      expect(Object.hasOwn(workerEnv, key), key).toBe(false);
    }
    for (const job of cronJobs) {
      for (const c of workerContainers(job)) {
        for (const { name } of c.env) {
          expect(keys, `${job.metadata.name}/${c.name}`).toContain(name);
          expect(Object.hasOwn(workerEnv, name), `${job.metadata.name}/${name}`).toBe(false);
        }
      }
    }
  });

  test("a Job's own env changes a code default instead of restating it, and credentials are Secrets", () => {
    for (const job of cronJobs) {
      for (const c of workerContainers(job)) {
        for (const e of c.env) {
          const id = `${job.metadata.name}/${e.name}`;
          const fallback = shape[e.name]?.safeParse(undefined);
          // A setting with neither a default nor a requirement is a credential.
          const credential = fallback?.success === true && fallback.data === undefined;
          expect("valueFrom" in e, id).toBe(credential);
          if ("value" in e) expect(shape[e.name]?.parse(e.value), id).not.toEqual(fallback?.data);
        }
      }
    }
  });

  test("every worker container's environment parses with no unknown or invalid setting", () => {
    const strict = z.strictObject(EnvSchema.shape);
    for (const job of cronJobs) {
      for (const c of workerContainers(job)) {
        const env = Object.entries(effectiveEnv(c)).filter(([key]) => !PROCESS_ENV.has(key));
        const result = strict.safeParse(Object.fromEntries(env));
        expect(result.error?.issues ?? [], `${job.metadata.name}/${c.name}`).toEqual([]);
      }
    }
  });

  test("the data directory and the Slack settings are where each Job mounts them", () => {
    for (const job of cronJobs) {
      const c = main(job);
      const env = settingsOf(c);
      const mountPath = (volume: string) =>
        only(
          c.volumeMounts.filter((mount) => mount.name === volume),
          `${job.metadata.name} mount ${volume}`,
        ).mountPath;
      const claim = only(
        pod(job).volumes.filter((volume) => volume.persistentVolumeClaim),
        `${job.metadata.name} claim`,
      );
      expect(mountPath(claim.name), job.metadata.name).toBe(env.BLOG_DATA_DIR);
      for (const volume of pod(job).volumes.filter((v) => v.secret?.secretName === "blog-slack")) {
        expect(mountPath(volume.name), job.metadata.name).toBe(env.SLACK_DIR);
      }
    }
  });

  test("WP_BASE_URL names the in-cluster Service in front of WordPress", () => {
    const url = new URL(workerEnv["WP_BASE_URL"] ?? "");
    const [name, namespace, ...domain] = url.hostname.split(".");
    expect(domain).toEqual(["svc", "cluster", "local"]);
    const service = only(
      services.filter((s) => s.metadata.name === name && s.metadata.namespace === namespace),
      `Service ${url.hostname}`,
    );
    expect(service.spec.selector["app.kubernetes.io/component"]).toBe("wordpress");
    expect(service.spec.ports.map(({ port }) => port)).toContain(
      Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    );
  });

  test("every worker Job waits for WordPress with one script that reads WP_BASE_URL", () => {
    const [first, ...rest] = cronJobs.map((job) =>
      only(
        pod(job).initContainers.filter((c) => c.name === "wait-network"),
        `${job.metadata.name} wait-network`,
      ),
    );
    for (const wait of rest) expect(wait).toEqual(first ?? wait);
    const script = first?.command.join("\n") ?? "";
    expect(script).toContain("process.env.WP_BASE_URL");
    expect(script).not.toMatch(/https?:\/\//);
  });
});

describe("cadence", () => {
  test("a scheduled daily run keeps one key through its Job and the next run gets another", () => {
    const daily = cronJobRunning("daily");
    const { PUBLISH_PERIOD } = settingsOf(main(daily));
    const period = (at: number) => publicationPeriod(new Date(at), PUBLISH_PERIOD);
    const runs = starts(daily);
    for (const start of runs) {
      expect(period(start + span(daily) - 1), new Date(start).toISOString()).toBe(period(start));
      if (PUBLISH_PERIOD === "day") expect(period(start)).toBe(kstDay(new Date(start)));
    }
    expect(new Set(runs.map(period)).size).toBe(runs.length);
  });

  test("each run budget leaves its Job the shutdown time before the deadline", () => {
    for (const [command, budget] of Object.entries(budgets)) {
      expect(budget + SHUTDOWN_MS, command).toBeLessThanOrEqual(
        deadlineMs(cronJobRunning(command)),
      );
    }
  });

  test("a writer waits out every scheduled writer that may hold the lease, within its own limit", () => {
    const writers = cronJobs.filter((job) => !LEASE_FREE.has(commandOf(job)));
    expect(writers.length).toBeGreaterThan(0);
    for (const job of writers) {
      // The longest a pod of this Job can find another writer's Job still running.
      let overlap = 0;
      for (const other of writers.filter((w) => w !== job)) {
        for (const start of starts(job)) {
          for (const held of starts(other)) {
            const end = held + span(other);
            if (held < start + span(job) && start < end)
              overlap = Math.max(overlap, end - Math.max(start, held));
          }
        }
      }
      const { LEASE_WAIT_MS } = settingsOf(main(job));
      // The wait counts against a run budget where the command has one.
      const limit = budgets[commandOf(job)] ?? deadlineMs(job) - SHUTDOWN_MS;
      expect(LEASE_WAIT_MS, job.metadata.name).toBeGreaterThanOrEqual(overlap);
      expect(LEASE_WAIT_MS, job.metadata.name).toBeLessThan(limit);
    }
  });

  test("the digest summarizes one Korean day after that day's daily runs have ended", () => {
    const digest = cronJobRunning("digest");
    const daily = cronJobRunning("daily");
    for (const start of starts(digest)) {
      const day = kstDay(new Date(start));
      expect(kstDay(new Date(start + span(digest) - 1))).toBe(day);
      for (const run of starts(daily).filter((at) => kstDay(new Date(at)) === day)) {
        expect(run + span(daily)).toBeLessThanOrEqual(start);
      }
    }
  });
});
