import { ArticleSchema } from "../../src/core";
import type { BlogStore } from "../../src/core";

export function runAstroBuild(options: {
  readonly outputDir: string;
  readonly cacheDir: string;
  readonly articlesFile?: string;
  readonly siteUrl?: string;
  readonly adsenseEnabled?: string;
  readonly adsensePublisherId?: string;
  readonly googleSiteVerification?: string;
}): void {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      key !== "BLOG_ARTICLES_FILE" &&
      key !== "ADSENSE_ENABLED" &&
      key !== "ADSENSE_PUBLISHER_ID" &&
      key !== "GOOGLE_SITE_VERIFICATION"
    ) {
      env[key] = value;
    }
  }
  env["BLOG_BUILD_OUT"] = options.outputDir;
  env["BLOG_BUILD_CACHE"] = options.cacheDir;
  env["SITE_URL"] = options.siteUrl ?? "https://blog.jclee.me";
  if (options.articlesFile) {
    env["BLOG_ARTICLES_FILE"] = options.articlesFile;
  }
  if (options.adsenseEnabled !== undefined) {
    env["ADSENSE_ENABLED"] = options.adsenseEnabled;
  }
  if (options.adsensePublisherId !== undefined) {
    env["ADSENSE_PUBLISHER_ID"] = options.adsensePublisherId;
  }

  if (options.googleSiteVerification !== undefined) {
    env["GOOGLE_SITE_VERIFICATION"] = options.googleSiteVerification;
  }

  const proc = Bun.spawnSync(["bun", "--bun", "astro", "build"], {
    cwd: new URL("../..", import.meta.url).pathname,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr);
    const stdout = new TextDecoder().decode(proc.stdout);
    throw new Error(`Astro build failed (${proc.exitCode}):\n${stdout}\n${stderr}`);
  }
}

export function seedApprovedFixtureArticle(store: BlogStore) {
  const lease = store.acquire("site-fixture-test");
  const source = store.content.saveSource(lease, {
    url: "https://kubernetes.io/docs/concepts/workloads/controllers/job/",
    title: "Kubernetes Jobs Official Documentation",
    fetchedAt: "2026-11-14T09:00:00Z",
    publishedAt: "2026-11-10T00:00:00Z",
    content:
      "A Job creates one or more Pods and will continue to retry execution of the Pods until a specified number of them successfully terminate.",
  });

  const approved = store.content.approve(
    lease,
    ArticleSchema.parse({
      id: "k8s-job-idempotency-2026",
      slug: "k8s-job-idempotency-guide",
      title: "쿠버네티스 Job 재시도 계약과 SQLite 리스 기반 멱등성 설계",
      description:
        "공식 Kubernetes Job 컨트롤러의 파드 재시도 동작을 살펴보고, 다중 CronJob 환경에서 SQLite 단일 리스로 중복 발행을 차단하는 방법을 정리합니다.",
      category: "server-operation",
      tags: ["kubernetes", "sqlite", "k3s"],
      language: "ko",
      publishedAt: "2026-11-14T10:00:00Z",
      updatedAt: "2026-11-14T11:15:00Z",
      markdown: [
        "## 쿠버네티스 Job 컨트롤러의 기본 동작",
        "",
        "쿠버네티스 공식 문서에 따르면 Job은 지정된 수의 파드가 정상 종료될 때까지 실행을 재시도합니다.",
        "",
        "- 단일 CronJob 내부의 동시성 제어만으로는 서로 다른 작업 간 상호 배제를 보장할 수 없습니다.",
        "- 따라서 공유 스토리지 계층에서 명시적인 펜싱 토큰(fencing token)과 트랜잭션 검증이 필요합니다.",
        "",
        "~~~sql",
        "PRAGMA journal_mode = WAL;",
        "PRAGMA synchronous = FULL;",
        "~~~",
        "",
        "원문 참조: [Kubernetes Job 문서](https://kubernetes.io/docs/concepts/workloads/controllers/job/)",
      ].join("\n"),
      sources: [
        {
          sourceId: source.id,
          url: source.url,
          title: source.title,
          fetchedAt: source.fetchedAt,
          contentHash: source.contentHash,
        },
      ],
      evidence: [
        {
          sourceId: source.id,
          quote:
            "A Job creates one or more Pods and will continue to retry execution of the Pods until a specified number of them successfully terminate.",
        },
      ],
      generation: {
        model: "gemini-4-argon-high",
        promptVersion: "editorial-ko-v1",
        generatedAt: "2026-11-14T09:45:00Z",
      },
    }),
  );

  return { lease, source, approved };
}
