import json
from pathlib import Path

PROMPT_PATH = Path(__file__).resolve().parents[3] / "prompts" / "trend-safety.md"

def render(context):
    vars_dict = context.get("vars", {})
    system_prompt = PROMPT_PATH.read_text(encoding="utf-8").strip()
    user_payload = json.dumps({"topics": vars_dict["topics"]}, ensure_ascii=False)
    return (
        f"{system_prompt}\n\n"
        "아래 JSON 입력을 평가해 규칙에 맞는 순수 JSON 객체 하나만 출력하고, "
        "마크다운 코드펜스나 부가 설명은 쓰지 마.\n"
        f"{user_payload}"
    )
