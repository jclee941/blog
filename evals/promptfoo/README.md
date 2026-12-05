# Promptfoo 회귀 테스트

`prompts/trend-safety.md`를 직접 읽어 허용/거절 기준, 지속 수요(`lasting`) 판정, 헤드라인 프롬프트 인젝션 방어를 정량 검증합니다.

## 실행

```bash
./evals/promptfoo/run.sh
```

결과 JSON은 `evals/promptfoo/results/`(Git 제외)에 저장됩니다. `promptfooconfig.yaml`의 `providers`에 `claude`·`codex` 또는 OpenAI 호환 엔드포인트를 추가해 A/B 비교할 수 있습니다.
