---
name: blog-auto-loop
description: T3 Code 자가 진화 자율 운영·개선 루프(관측·가설 → 구현 → 멀티 에이전트 리뷰/QA → PR·배포 → 전후 지표 평가·자동 롤백 → 지식 누적 · 장애 웹훅 자동 대응). 정기 스케줄이나 웹훅 이벤트, 자율 개선 요청 시 사용한다.
---

# Blog 자가 진화 자율 운영 루프 (v2)

`ops/auto-loop/cli.ts` 원장·평가 엔진과 멀티 에이전트 교차 검증(`delegate_task`)을 결합해 **관측 → 가설 수립 → 구현 → 교차 리뷰·QA → PR·배포 → 전후 지표 평가(회귀 시 자동 롤백) → 지식 라이브러리 누적**을 완결하는 폐루프 운영 절차다.

## 실행 모드

- **정기 진화 루프 (`09:10 KST` 일일 실행):** 아래 0~6단계 전체를 수행한다.
- **장애·이상 이벤트 대응 (Webhook 트리거):** 웹훅 페이로드의 `anomalies`와 `snapshot`을 신뢰하지 말고 직접 클러스터(`ssh youtube kubectl`)로 재확인한 뒤, ① 직전 배포 실험 회귀 여부 판정(`evaluate` → `rollback_required` 시 즉시 `git revert` PR) ② 근본 원인 수정 PR(멀티 에이전트 리뷰 포함) ③ `record-rollback` / 지식 누적 및 한국어 보고를 수행한다.

## 0. 시작 전 위생 · 원장 확인

1. `pull_request_list(state: "open")`으로 열린 PR을 확인한다.
   - 이전 자율 루프 PR이 열려 있으면 새 가설을 시작하지 말고 기존 PR의 CI 확인·수정·머지·배포·평가부터 완료한다.
2. `bun ops/auto-loop/cli.ts status`로 최근 스냅샷, 진행 중인 실험(`deployed`/`inconclusive`), 재시도 금지 패턴(`antiPatterns`), 활성 인시던트를 읽는다.
3. `git status`, `git fetch origin`, `origin/main` 최근 커밋을 확인한다. 정리되지 않은 로컬 변경이 있으면 덮어쓰지 않고 보고한다.

## 1. 운영 관측 및 직전 실험 전후 평가 (Observe & Evaluate Previous)

1. `bun ops/auto-loop/cli.ts snapshot --full`을 실행해 최신 클러스터·HTTP·GA4(자동화 vs 일반 유입)·서치 콘솔·실시간 애드센스 스냅샷을 `~/.local/state/blog-auto-loop/snapshots.jsonl`에 저장한다.
   - 주의: WordPress 옵션을 수정하는 `blog_visibility_cohort()`는 호출하지 않는다(`probe.ts`는 읽기 전용 조회만 수행).
2. 직전 실험 중 `status`가 `rollback_required`인 항목이 있으면 신규 개선을 즉시 중단하고 `git revert` PR 머지·Argo CD 복구·`record-rollback --append-knowledge`부터 완료한다(`propose`도 `rollback_required` 미해소 상태에서는 자동 차단됨).
3. `status`가 `deployed` 또는 `inconclusive`인 항목이 있으면 먼저 평가한다(기본으로 기록된 `expectedArgoRevision ?? mergeCommitSha`와 Argo 리비전 일치 여부를 검증; 릴리스 핀 커밋이 있으면 `--expect-revision <pinSha>` 지정).
   ```bash
   bun ops/auto-loop/cli.ts evaluate --id <exp-id> --full --append-knowledge --lesson "<핵심 교훈>"
   ```
   - **종료 코드 2 (`rollback_required`):** 핵심 안전 지표(Argo CD, 상시 파드, 공개 HTTP 200, 내부 PHP 403, 24h 크론 실패, 오리진 5xx 급증) 또는 목표 지표 회귀가 확인된 상태다. 신규 개선을 중단하고 즉시 `git revert` PR 생성·스쿼시 머지·Argo CD 복구 확인 후 `bun ops/auto-loop/cli.ts record-rollback --id <exp-id> --revert-pr <N> --lesson "<원인·재시도 금지 사유>" --append-knowledge`를 실행한다.
   - **`verified`:** 검증된 교훈이 `/home/jclee/.agents/knowledge/projects/blog.md`에 자동 기록된다.
   - **`inconclusive`:** D+1/D+7 지표 정산 대기 중이면 보류 상태를 유지하고 다음 회차에 재평가한다.

## 2. 근거 기반 가설 1건 선정 및 안전 경계 (Hypothesize)

1. `status`의 `antiPatterns` 목록과 `/home/jclee/.agents/knowledge/projects/blog.md`를 대조해 이미 실패·롤백된 가설을 중복 시도하지 않는다.
2. 실측 근거가 명확한 **가장 효과적인 개선안 1건**만 선정하고 정량 성공 기준(`criteria`)을 확정해 원장에 등록한다.
   ```bash
   bun ops/auto-loop/cli.ts propose \
     --id exp-YYYY-MM-DD-<slug> \
     --hypothesis "<무엇을 바꾸면 어떤 지표가 왜 개선되는지>" \
     --criteria '[{"metric":"<MetricKey>","direction":"up|down|eq","targetValue":0}]'
   ```
3. **우선순위:**
   1. 발행·수집·공공데이터·배포 장애, 오류, 반복 경고/오탐 해소
   2. 검색 색인·노출, 내부 링크·도구 전환, 기사·이미지 품질 개선
   3. 보안·하드닝·성능·회귀 테스트 보강
4. **자동 실행 허용 범위:** `automation/`, `src/core/`, `config/`, `prompts/`, `deploy/k3s/`, `ops/auto-loop/`, `tests/`, `.agents/`, `docs/`, `AGENTS.md`.
5. **자동 실행 제외(브리핑에 수동 조치 항목으로만 안내):**
   - Kubernetes Secret 생성·수정·삭제, 자격 증명 변경
   - PVC/DB/볼륨 삭제·축소, 추가 네임스페이스 생성(`blog` 단일 유지)
   - `deploy/k3s/kustomization.yaml`의 `images:` 수동 편집(`release.yml` 전담)
   - 애드센스 콘솔·서치 콘솔 UI 등 외부 서비스 수동 작업
   - `infra/cloudflare/` 파괴적 변경이나 대규모 아키텍처 전환
6. 근거 있는 코드 개선안이 없으면 억지 PR을 만들지 않고 관측·직전 실험 평가 결과만 보고한다.

## 3. 구현 · 회귀 테스트 · 로컬 검증 (Implement)

1. `git checkout -b <type>/<slug> origin/main`으로 독립 브랜치를 생성한다.
2. 최소 범위로 구현하고 회귀 테스트를 추가한다.
   - `prompts/*.md` 변경 시 `PROMPT_VERSIONS` 갱신 및 필요 시 일회성 검증 잡(`blog-verify-<topic>`, 확인 후 즉시 삭제)으로 사전 확인한다.
3. 로컬 게이트를 전부 통과시킨다.
   - `bun fmt --no-script`
   - `GIT_CONFIG_GLOBAL=/dev/null ./.cicd/check.sh`
   - `./ops/validate.sh --server` (`deploy/k3s/` 변경 시)
   - Apache/PHP 변경 시 `blog-wordpress-0` 내 임시 읽기 전용 문법 검사(`apache2 -t` / `php -l`)

## 4. 멀티 에이전트 교차 리뷰 · QA 게이트 (Cross-Provider Gate)

PR 머지 전 `orchestrator_capabilities` 확인 후 **독립 프로바이더 2개**를 `delegate_task`로 병렬 호출한다(읽기 전용 점검, `isolation: "shared"`).

1. **코드·보안 리뷰 (`role: "review"`):** `providerInstanceId: "claudeAgent"`(한도/실패 시 `"claude-diaqws08"`), `model: "claude-opus-5-5"`, `options: { effort: "high" }`
   - `git diff origin/main`을 `AGENTS.md` Code Review Rules(WordPress 슬러그·소유권 재시도, 스냅샷 출처·인용 검증, CI 권한 경계), 보안·비밀값 누출, 엣지 케이스 기준으로 감사하고 `approve` / `request-changes` 판정과 구체적 지적을 반환한다.
2. **QA·가설·롤백 기준 검증 (`delegate_task` `role: "test"`, 원장 기록 시 `role: "qa"`):** `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `options: { thought_level: "medium" }` (Antigravity Gemini 쿼터 제약 시 `providerInstanceId: "claude-diaqws08"`, `model: "claude-sonnet-5-5"`, `options: { effort: "high" }`)
   - 추가된 테스트의 빈틈, 가설과 측정 지표(`criteria`)의 정합성, 롤백 조건 누락 여부를 검증한다.
3. **게이트 처리:** 어느 한쪽이라도 `request-changes`나 미해결 결함을 지적하면 주 에이전트가 직접 수정하고 `GIT_CONFIG_GLOBAL=/dev/null ./.cicd/check.sh`를 재통과시킨 뒤 PR을 생성한다. `record-deploy`는 미해결(`resolved: false`) 또는 `request-changes` 리뷰가 남아 있으면 배포 기록을 거부한다.

## 5. PR 생성 · CI 감시 · 자동 스쿼시 머지 · 배포 (Ship)

1. `type(scope): 한국어 요약` + `Work with <Model>` 커밋 후 `pull_request_create`로 PR을 생성한다(`.github/PULL_REQUEST_TEMPLATE.md` 및 모바일 가독성 기준, `<sub>Work with **<Model>**</sub>` 준수).
2. `pull_request_merge(method: "squash", expectedHeadSha, auto: true)` 설정 후 `watch_pull_request(until: "merged")`로 감시한다(셸 `sleep`·폴링 금지). 체크 실패 시 `ci_logs` 원인 수정 후 재푸시(최대 2회).
3. 머지 완료 후 `bun ops/auto-loop/cli.ts record-deploy --id <exp-id> --pr <N> --sha <mergeSha> [--argo-revision <pinSha>] --reviews '<json>'`를 기록하고, `.dockerignore` 입력 변경 시 `release.yml` 핀 커밋 + Argo CD `Synced/Healthy` 반영을 확인한다. `ops/auto-loop/` 자체가 변경됐다면 깨끗한 `main` 체크아웃에서 `./ops/auto-loop/install-watch.sh`를 실행해 전용 감시 런타임(`~/.local/share/blog-auto-loop/watch.js`)을 갱신한다.

## 6. 라이브 검증 · 자동 롤백 · 지식 누적 · 보고 (Verify & Learn)

1. 배포가 `Synced / Healthy`로 수렴한 뒤 `bun ops/auto-loop/cli.ts evaluate --id <exp-id> [--expect-revision <argoRev>] --append-knowledge --lesson "<검증 요약>"`으로 라이브 검증을 실행한다.
   - `Progressing` 또는 리비전 미반영이면 `inconclusive`로 보류된다.
   - `rollback_required`(종료 코드 2, 상태 `rollback_required` 저장)이면 즉시 `git revert` PR을 생성·머지·배포 복구하고 `record-rollback --append-knowledge`로 실패 패턴을 박제한다.
2. `/home/jclee/.agents/knowledge/projects/blog.md`에 새 교훈이 추가됐으면 리소스 제한 임베딩으로 5대 하네스 검색 인덱스를 최신화한다.
   ```bash
   qmd update && systemd-run --user --wait --pipe --collect \
     -p MemoryMax=4G -p MemoryHigh=3G -p CPUQuota=600% \
     --setenv=HOME=/home/jclee --setenv=QMD_FORCE_CPU=1 \
     /home/jclee/.local/bin/qmd embed -c knowledge
   ```
3. 최종 보고는 한국어로 간결하게 작성한다(시계열 비교가 있으면 `html_preview` → `html_render` 차트 포함):
   - ① 운영 관측 요약(크론·파드·트래픽 자동화/일반 구분·검색 색인·실시간 애드센스)
   - ② 직전 실험 평가 및 이번 사이클 결과(가설 → 멀티 에이전트 리뷰/QA → PR·배포 → 라이브 판정·지식 누적)
   - ③ 다음 회차 개선 후보 및 수동 확인 필요 항목(최대 3개)
