# T3 Code 결함 수신 웹훅 및 쓰레드·워크트리 자동정리 운영 가이드

`youtube` 프로젝트의 이벤트 기반 AIOps 루프(`L2`/`L3a`/`L3b`/`L4`) 및 쓰레드·워크트리 자동정리(`settle` + `runOnSettle` + `worktree-gc`)를 `blog.jclee.me` Cloudflare Workers 구조에 맞춰 구현한 운영 기준서다.

> **안전 잠금 (Safe-OFF 기본):** 모든 T3 Code 웹훅, GitHub 훅, Worker 결함 웹훅 정책은 명시적 활성화 전까지 `enabled=false` 상태로 유지된다.

---

## 1. 이벤트 기반 AIOps 토폴로지

| 노드                            | 이벤트 출발지                                                                  | T3 필터 / 디둡                                                                                                                                                                                                                | 수행 범위                                                                                                                                                                      | 종료 계약                             |
| ------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| **L2 (Defect Triage)**          | `blog` Worker (`cloudflare/src/automation/t3-defect-webhook.ts`)               | `headers.x-t3-event == "blog.defect"`, `body.actionable == "true"`, `body.severity in ["critical","warning"]`, HMAC `x-t3-signature-256`, `replayKey={{headers.x-t3-event-id}}`, `coalesceKey={{body.coalesce_key}}` (`300s`) | D1·`/admin/health` 실측 검증 → 노이즈 제외 → 최근 7일 재발 확인 → `P0`/`P1` `bug`/`ops` `agent-ready` 이슈 발행 (`redesign-required` 재발 `>=2`회)                             | `t3_thread_organize(action="settle")` |
| **L3a (Issue Consumer)**        | GitHub Webhook (`issues.labeled` = `agent-ready`)                              | `x-hub-signature-256`, `coalesceKey=blog-l3a-{{body.repository.full_name}}` (`300s`)                                                                                                                                          | WIP 게이트(`Blog AIOps L3 < 2`, 전체 `< 4`) → `in-progress` 선점 → 상류 원인 수정 → 로컬 전체 검사 + 독립 Gemini 리뷰(`gemini-4-neon-xhigh`) → 한국어 PR + `--auto --squash`   | `t3_thread_organize(action="settle")` |
| **L3b (Merge Drain & Cleanup)** | GitHub Webhook (`pull_request.closed`, `merged=true`)                          | `x-hub-signature-256`, `coalesceKey=blog-l3b-{{body.repository.full_name}}` (`300s`)                                                                                                                                          | **Step 0 자동 정리**: `worktree:gc --merged-pr-only` + `--reclaim-settled-harness` + 완료된 `Blog AIOps` 스레드 자동 `settle` → **Step 1**: 잔여 `agent-ready` 이슈 1건 드레인 | `t3_thread_organize(action="settle")` |
| **L4 (Main CI Recovery)**       | GitHub Webhook (`workflow_run.completed`, `main`, `ci`, `failure`/`timed_out`) | `x-hub-signature-256`, `coalesceKey=blog-l4-{{body.workflow.name}}-{{body.workflow_run.head_sha}}` (`180s`)                                                                                                                   | `gh run view --log-failed` 분류 → 일시 러너 장애 1회 `gh run rerun --failed`, 코드 회귀는 `P0`/`P1` `agent-ready` 이슈 발행                                                    | `t3_thread_organize(action="settle")` |

---

## 2. Worker 결함 송신 계약 (`t3-defect-webhook.ts`)

### 송신 지점

- **잡 실패·복구 (`alerts.ts` `reportOutcome`)**: `daily`, `digest`, `visitors` 실패 시 Slack 성공 여부와 독립적으로 `source="worker_job"` (`severity="critical"`) 전송. `storage-busy` 제외. 복구 시 해당 쿨다운 키 해제.
- **콘텐츠·이미지 결함 (`daily-workflow.ts`)**: 발행 성공 시 `article-image-*-failed` 경고가 있으면 `source="content_qa"` (`severity="warning"`) 전송. 후보 전체 탈락(`no-eligible-trend`, `rejected.length > 0`) 시 대표 탈락 원인 전송.
- **공공데이터 실패 (`opendata.ts`)**: 블록 오류 전환 시 다중 실패를 단일 페이로드로 병합해 `source="opendata"` 전송(전 블록 실패는 `critical`, 부분 실패는 `warning`). 복구 시 쿨다운 해제.
- **지속 피드 장애 (`index.ts` → `emitSustainedFeedDefects`)**: 15분 피드 크론 완료 후 `feed_health`의 `streak >= 3` 항목을 `source="feeds"` (`severity="warning"`, 기본 6시간 쿨다운)로 병합 전송.
- **미처리 크론 예외 (`index.ts` `scheduled`)**: 워크플로 기동 실패 등 크론 최상위 예외를 `source="scheduled"` (`severity="critical"`)로 fail-open 전송 후 재던짐.

### 보안 및 상태 저장

- **Worker Secrets (`wrangler secret put` 전용, 로그·응답·Git 노출 금지)**:
  - `T3_DEFECT_WEBHOOK_URL`: T3 Code HTTPS 릴레이 URL (`userinfo`/프래그먼트/비-HTTPS 차단, `redirect: "manual"`).
  - `T3_DEFECT_WEBHOOK_HMAC_SECRET`: raw UTF-8 바이트 HMAC-SHA256 서명 키 (`X-T3-Signature-256: sha256=<hex>`).
- **D1 `kv_options` 키 (스키마 마이그레이션 불필요)**:
  - `t3_defect_webhook_policy_v1`: 런타임 정책(`enabled`, `cooldownSeconds`, `feedCooldownSeconds`, `timeoutMs`, `maxFindings`, `excludedCodes`). 손상된 JSON은 fail-closed(`enabled=false`).
  - `t3_defect_webhook_cooldown_v1`: `defect_key`별 마지막 성공 전송 시각(ms, 최대 128키·24시간 보존).
- **스테이징 차단**: `STAGING_MODE="true"`에서는 라이브 웹훅 전송을 항상 차단한다.

### 관리 API (`Authorization: Bearer $ADMIN_TOKEN`)

- `GET /admin/health`: `hasT3DefectWebhook` 및 `t3DefectWebhook` 요약 포함(비밀값 원문 미노출).
- `GET /admin/defect-webhook`: 정책·설정 검증 상태·활성 쿨다운 조회.
- `PATCH /admin/defect-webhook`: 재배포 없이 런타임 정책 즉시 변경(활성화·긴급 차단).
- `POST /admin/defect-webhook/test`: `{ "dryRun": true }` 기본 드라이런 페이로드·서명 검증 또는 `{ "dryRun": false, "actionable": "false" }` 라이브 릴레이 도달성 점검.

---

## 3. 쓰레드·워크트리 자동정리 구조

1. **T3 프로젝트 라이프사이클 훅 (`blog`)**:
   - `defaultThreadEnvMode="worktree"`
   - `worktree-setup` (`runOnWorktreeCreate: true`): `~/.agents/t3-action setup`
   - `worktree-clean` (`runOnSettle: true`): `~/.agents/t3-action settle-clean` — 스레드가 `settle`되는 즉시 gitignored `node_modules`, `cloudflare/node_modules`, `cloudflare/dist`, `cloudflare/.wrangler`를 회수한다.
2. **스레드 자동 정착 (`action="settle"`)**:
   - 모든 AIOps 웹훅 스레드는 `archive` 대신 `t3_thread_organize(action="settle")`을 호출해 `runOnSettle`과 `worktreeSettledAfterDays`가 즉시 적용되게 한다.
3. **머지·정착 워크트리 GC (`cloudflare/scripts/worktree-gc.ts`)**:
   - 기본 `--dry-run`(읽기 전용). 메인/현재 CWD/잠금/dirty/활성 프로세스(`/proc/<pid>/cwd`)/열린 PR/`gh` 오류 시 fail-closed 보호 및 삭제 직전 TOCTOU 재검증 수행.
   - GitHub 스쿼시·Update-branch 머지는 `gh pr list --state merged --json ...,commits`의 `commits[].oid`와 `headRefOid`로 매칭한다.

```bash
# 드라이런 미리보기
bun run worktree:gc -- --dry-run --json

# 머지 완료 PR 워크트리·로컬 브랜치 회수 (L3b 자동 호출)
bun run worktree:gc -- --repo /home/jclee/dev/blog --apply --include-harness-dirs --merged-pr-only --min-age-hours 0.5 --fetch --json

# 1시간 이상 경과한 정착/무변경 하네스 워크트리 회수 (L3b 자동 호출)
bun run worktree:gc -- --repo /home/jclee/dev/blog --apply --reclaim-settled-harness --harness-min-age-hours 1 --json
```

---

## 4. 활성화 및 긴급 중지 절차

### 활성화 (운영자 승인 시)

1. `PATCH https://blog.jclee.me/admin/defect-webhook`에 `{"enabled": true}` 적용.
2. T3 Code `schedule_task(scheduledTaskId=..., enabled=true)`로 `Blog AIOps L2/L3a/L3b/L4` 활성화.
3. GitHub `jclee941/blog` 레포 웹훅 3종(`issues`, `pull_request`, `workflow_run`)을 `active: true`로 전환.

### 긴급 중지 (롤백)

1. `PATCH https://blog.jclee.me/admin/defect-webhook`에 `{"enabled": false}` 적용(재배포 없이 즉시 송신 차단).
2. T3 Code `schedule_task(scheduledTaskId=..., enabled=false)` 및 GitHub 웹훅 `active: false` 전환.
