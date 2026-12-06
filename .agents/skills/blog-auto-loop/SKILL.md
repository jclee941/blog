---
name: blog-auto-loop
description: T3 Code 자율 운영·개선 루프(점검 → 구현 → PR → 머지·배포 → 라이브 검증 → 다음 개선안). 정기 스케줄 실행이나 블로그 자율 개선 요청 시 사용한다.
---

# Blog 자율 구현·PR·배포·검증·개선 루프

T3 Code 정기 실행(또는 수동 호출) 1회당 **점검 → 개선안 1건 선정 → 구현·테스트 → PR → CI/스쿼시 머지/배포 → 라이브 검증 → 차기 후보 기록**을 끝까지 완결하는 운영 절차다.

## 0. 시작 전 위생 점검

1. `pull_request_list(state: "open")`으로 열린 PR을 확인한다.
   - 이전 자율 루프 PR이 열려 있으면 새 개선 작업을 시작하지 말고, 기존 PR의 CI 확인·수정·머지·배포·라이브 검증을 먼저 마무리한다.
2. `git status`, `git fetch origin`, `origin/main` 최근 커밋과 Argo CD `blog` 상태를 확인한다.
   - 워킹 트리에 정리되지 않은 로컬 변경이 있으면 덮어쓰지 않고 원인 확인 후 보고한다.

## 1. 운영 점검 및 직전 배포 사후 검증

읽기 조회로 최근 24시간 운영 상태와 직전 배포 반영 여부를 확인한다.

- **인프라·크론:** `ssh youtube kubectl -n blog get cronjobs,jobs,pods`와 최근 로그로 `blog-daily`, `blog-feeds`, `blog-opendata`, `blog-digest`, `blog-visitors` 오류·재시도 여부, 상시 파드 4개(`blog-db-0`, `blog-wordpress-0`, `blog-cloudflared-0`, `blog-runner-0`) 상태, Argo CD `Synced/Healthy`, 공개 페이지 HTTP 200·응답속도를 점검한다.
- **트래픽·색인·애드센스:** `blog-wordpress-0` 내 읽기 전용 PHP 조회(`wp_set_current_user(1)` 후 Site Kit 호출)와 오리진 Apache 로그로 아래를 구분 수집한다.
  - GA4 14일 추이(인천·iOS 자동화 패턴·깃허브·해외 직접 vs 국내 일반 브라우저 유입 분리)
  - Search Console 확정일 기준 노출·클릭·사이트맵 최종 다운로드 시각·실시간 URL 색인 표본(`blog_index_stats` + 고정 추적 URL) — 단, WP 옵션을 변경하는 `blog_visibility_cohort()`는 호출하지 않고 `get_option('blog_visibility_cohort_v1')`만 읽는다.
  - 실시간 AdSense API(`accounts`, `sites`, `alerts`, 7일 `report`) — 캐시된 Site Kit 옵션 대신 실시간 응답을 기준으로 판단한다.
- **직전 배포 검증:** 최근 머지된 커밋이 실제 클러스터(이미지 태그, ConfigMap, HTTP 응답, 크론 결과)에 기대대로 반영됐는지 실측한다. 이상·회귀가 있으면 신규 개선 대신 복구·롤백을 최우선으로 수행한다.

## 2. 근거 기반 개선안 선정 및 안전 경계

실측 로그·지표·코드에서 확인된 **가장 효과적인 개선안 1건만** 선정한다(1회 실행 = 1 PR 원칙).

- **우선순위:**
  1. 발행·수집·공공데이터·배포 장애, 오류, 반복 경고/오탐 해소
  2. 검색 색인·노출, 내부 링크·도구 전환, 기사·이미지 품질 개선
  3. 보안·하드닝·성능·회귀 테스트 보강
- **자동 실행 허용 범위:** `automation/`, `src/core/`, `config/`, `prompts/`, `deploy/k3s/`, `tests/`, `.agents/`, `docs/`, `AGENTS.md` 내 코드·매니페스트로 완결되고 로컬·CI 검증이 가능한 변경.
- **자동 실행 제외(브리핑에 수동 조치 항목으로만 안내):**
  - Kubernetes Secret 생성·수정·삭제, 자격 증명 변경
  - PVC/DB/볼륨 삭제·축소, 추가 네임스페이스 생성(`blog` 단일 네임스페이스 유지)
  - `deploy/k3s/kustomization.yaml`의 `images:` 수동 편집(릴리스 워크플로 전담)
  - 애드센스 콘솔·서치 콘솔 UI 등 외부 서비스 수동 작업
  - `infra/cloudflare/` 파괴적 변경이나 대규모 아키텍처 전환
- 실측 근거가 확실한 코드 개선안이 없으면 억지 PR을 만들지 않고 점검·검증 브리핑만 완료한다.

## 3. 구현 · 회귀 테스트 · 로컬 검증 · PR 생성

1. `git checkout -b <type>/<slug> origin/main`으로 독립 브랜치를 만든다.
2. 최소 범위로 구현하고 변경 동작을 고정하는 회귀 테스트를 추가한다.
   - `prompts/*.md` 수정 시 `automation/model.ts`의 `PROMPT_VERSIONS`를 올리고 필요 시 일회성 검증 잡(`blog-verify-<topic>`, 확인 후 삭제)으로 사전 확인한다.
   - WordPress 발행·출처 인용·CI 권한 경계 규칙(`AGENTS.md` Code Review Rules)을 위반하지 않는다.
3. 아래 로컬 검증을 모두 통과시킨다.
   - `bun fmt --no-script`
   - `GIT_CONFIG_GLOBAL=/dev/null ./.cicd/check.sh` (타입·린트·포맷·전체 테스트)
   - `./ops/validate.sh --server` (매니페스트 변경 시 필수)
   - Apache/PHP 설정 변경 시 `blog-wordpress-0` 내 임시 읽기 전용 문법 검사(`apache2 -t` / `php -l`) 병행
4. 레포 커밋 규칙(`type(scope): 한국어 요약` + `Work with <Model>`)으로 커밋하고 `pull_request_create`로 PR을 생성한다(`.github/PULL_REQUEST_TEMPLATE.md`와 모바일 가독성 기준, `<sub>Work with **<Model>**</sub>` 푸터 준수).

## 4. CI 감시 · 자동 스쿼시 머지 · 배포 반영 확인

1. `pull_request_read`로 `headSha`와 필수 체크(`check`, `image`) 상태를 확인한다.
   - 모두 통과했다면 즉시 `pull_request_merge(method: "squash", expectedHeadSha)`로 머지한다.
   - 진행 중이면 `pull_request_merge(method: "squash", expectedHeadSha, auto: true)`를 설정하고 `watch_pull_request(until: "merged")`로 감시한다(셸 `sleep`·폴링 금지).
2. 체크 실패 알림을 받으면 `ci_logs`로 원인을 확인해 수정 커밋을 푸시하고 재검증한다(최대 2회 복구 시도; 미해결 시 원인 보고 후 중단).
3. 머지 완료 후 배포 반영을 확인한다.
   - `.dockerignore` 입력(`src/`, `automation/`, `config/`, `prompts/`, `db/`, `Dockerfile`, `package.json`, `bun.lock`)이 바뀌면 `main` CI → `release.yml`(이미지 빌드 및 `deploy/k3s/kustomization.yaml` 핀 커밋) 완료를 확인한다.
   - Argo CD `application/blog`가 최신 `main` 커밋으로 `Synced / Healthy`가 되고 대상 파드·ConfigMap이 갱신될 때까지 확인한다.

## 5. 라이브 검증 · 롤백 안전장치 · 한국어 보고

1. 실제 서비스(`https://blog.jclee.me`, `ssh youtube kubectl -n blog ...`)에서 변경 전/후 동작을 직접 확인한다.
   - HTTP 응답 코드·헤더·지연시간, 대상 크론 실행 결과, 파드 재시작·에러 로그 여부를 실측한다.
2. 라이브 회귀·오류가 확인되면 즉시 `git revert` PR을 생성·머지해 복구하고 원인·영향을 보고한다.
3. 최종 응답은 한국어로 간결하게 정리한다(14일 추이 등 시계열 비교가 있으면 `html_preview` → `html_render`로 시각화 포함).
   - **① 운영 점검 요약** (크론·파드·트래픽 자동화/일반 구분·검색 색인·애드센스 실시간 상태)
   - **② 이번 사이클 실행 결과** (선정 근거 → 구현·PR 링크 → 머지·배포 상태 → 라이브 실측 결과)
   - **③ 다음 회차 개선 후보 및 수동 조치 항목** (최대 3개)
