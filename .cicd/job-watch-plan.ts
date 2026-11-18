import { z } from "zod";
import { fingerprint, recentWindow } from "./job-watch-model";
import type { Job } from "./job-watch-model";

export const Issue = z
  .object({
    number: z.number().int().positive(),
    state: z.enum(["open", "closed"]),
    body: z.string().nullable(),
  })
  .readonly();
export type Issue = z.infer<typeof Issue> & Readonly<{ comments: readonly string[] }>;
const Occurrence = z.object({ job: z.string(), at: z.iso.datetime() }).readonly();
type Occurrence = z.infer<typeof Occurrence>;
export type Plan = Readonly<{
  fingerprint: string;
  issue: Issue | undefined;
  body: string;
  comments: readonly string[];
  state: "open" | "closed";
}>;
const marker = (o: Occurrence) => `<!-- occurrence: ${JSON.stringify(o)} -->`;
const key = (body: string) =>
  body.match(/<!-- fingerprint: ((?:daily|digest|backup):[\w-]+) -->/)?.[1];
const safe = (text: string) => text.replace(/[<>&`@\\|[\]\r\n]/g, " ").slice(0, 200);

function occurrences(text: string): readonly Occurrence[] {
  return [...text.matchAll(/<!-- occurrence: (\{[^\n]+\}) -->/g)].map((match) =>
    Occurrence.parse(JSON.parse(match[1] ?? "")),
  );
}

function detail(job: Job, code: string): string {
  const kst = new Date(job.at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" });
  return [
    `Job: \`${job.name}\``,
    `Time: ${kst} KST`,
    `Code: \`${code}\``,
    `Rejected: ${job.rejected.length ? job.rejected.map((r) => `${safe(r.keyword)} (${r.code})`).join("; ") : "none"}`,
    "",
    "How to reproduce:",
    "```sh",
    `kubectl -n blog logs job/${job.name} -c ${job.kind} --tail=20`,
    "```",
  ].join("\n");
}

export function plans(
  input: Readonly<{
    jobs: readonly Job[];
    issues: readonly Issue[];
    now: number;
  }>,
): readonly Plan[] {
  const groups = new Map<string, { job: Job; code: string }[]>();
  for (const job of input.jobs) {
    if (Date.parse(job.at) < input.now - recentWindow) continue;
    for (const code of job.codes) {
      const fp = fingerprint(job, code);
      const group = groups.get(fp) ?? [];
      group.push({ job, code });
      groups.set(fp, group);
    }
  }
  const existing = new Map<string, Issue>();
  for (const issue of [...input.issues].sort((a, b) => a.number - b.number)) {
    const fp = key(issue.body ?? "");
    if (fp && (!existing.has(fp) || issue.state === "open")) existing.set(fp, issue);
  }
  const result: Plan[] = [];
  for (const fp of new Set([...groups.keys(), ...existing.keys()])) {
    const issue = existing.get(fp);
    const first = occurrences(issue?.body ?? "")[0];
    const seen = new Map(
      [issue?.body ?? "", ...(issue?.comments ?? [])].flatMap(occurrences).map((o) => [o.job, o]),
    );
    const fresh = [
      ...new Map((groups.get(fp) ?? []).map((entry) => [entry.job.name, entry])).values(),
    ]
      .sort((a, b) => a.job.at.localeCompare(b.job.at))
      .filter(({ job }) => !seen.has(job.name));
    for (const { job } of fresh) seen.set(job.name, { job: job.name, at: job.at });
    const latest = [...seen.values()].sort((a, b) => b.at.localeCompare(a.at))[0];
    if (!latest) continue;
    const newest = fresh.at(-1);
    const initial = first ?? [...seen.values()][0];
    if (!initial) continue;
    const body = newest
      ? `<!-- fingerprint: ${fp} -->\n${marker(initial)}\nOccurrences: ${seen.size}\n\n${detail(newest.job, newest.code)}`
      : (issue?.body ?? "").replace(/Occurrences: \d+/, `Occurrences: ${seen.size}`);
    const comments = fresh
      .filter(({ job }) => job.name !== initial.job)
      .map(({ job, code }) => `${marker({ job: job.name, at: job.at })}\n${detail(job, code)}`);
    const last = Math.max(
      Date.parse(latest.at),
      ...input.jobs
        .filter((job) => job.codes.some((code) => fingerprint(job, code) === fp))
        .map((job) => Date.parse(job.at)),
    );
    // Daily issues need six later healthy hourly runs; the once-a-day digest needs one.
    const kind = fp.slice(0, fp.indexOf(":"));
    const needed = kind === "digest" ? 1 : 6;
    const healthy = input.jobs.filter(
      (j) =>
        j.kind === kind &&
        j.succeeded &&
        Date.parse(j.at) > last &&
        !j.codes.some((c) => fingerprint(j, c) === fp),
    );
    const close = fp.startsWith("backup:")
      ? input.now - last >= 24 * 3_600_000
      : healthy.length >= needed;
    if (issue?.state === "open" && close && fresh.length === 0) {
      const recovery = `<!-- recovered: ${latest.job} -->`;
      result.push({
        fingerprint: fp,
        issue,
        body,
        state: "closed",
        comments: issue.comments.some((c) => c.includes(recovery))
          ? []
          : [
              `${recovery}\nNo recurrence ${kind === "backup" ? "for 24 hours" : `in ${needed} successful ${kind} run${needed === 1 ? "" : "s"}`}.`,
            ],
      });
    } else if (fresh.length || (issue?.state === "open" && body !== issue.body)) {
      result.push({ fingerprint: fp, issue, body, comments, state: "open" });
    }
  }
  return result;
}
