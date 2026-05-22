// /기획 또는 /plan 명령어 파싱 헬퍼. 외부 의존성 없음 → node:test로 단위 테스트 가능.

const PLANNER_PREFIX_RE = /^\/(?:기획|plan)(?:\s+|$)/i;

export function isPlannerCommand(rawText) {
  if (typeof rawText !== 'string') return false;
  return PLANNER_PREFIX_RE.test(rawText.trim());
}

// /기획 <prompt> → { mode: 'plan', prompt: '<prompt>' }
// /plan <prompt> → { mode: 'plan', prompt: '<prompt>' }
// 그 외           → { mode: 'dev',  prompt: rawText }
// prefix만 있고 내용이 비어있으면 prompt는 빈 문자열로 반환.
export function parsePlannerCommand(rawText) {
  const text = (rawText ?? '').toString();
  const trimmed = text.trim();
  if (!isPlannerCommand(trimmed)) {
    return { mode: 'dev', prompt: trimmed };
  }
  const prompt = trimmed.replace(PLANNER_PREFIX_RE, '').trim();
  return { mode: 'plan', prompt };
}
