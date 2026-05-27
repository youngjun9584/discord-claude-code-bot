// Figma URL 파서. 외부 의존성 없음 → node:test로 단위 테스트 가능.
//
// 지원 URL 형태:
//   https://www.figma.com/{file|design|proto|board}/<fileKey>/<title?>?node-id=<id>&...
//
// node-id는 URL에서 보통 `1-23` (대시) 또는 `0%3A1` (콜론 인코딩) 형태로 들어옴.
// Figma API/MCP는 콜론 형태(`1:23`)를 기대하므로 정규화해서 함께 제공한다.

export type FigmaUrlKind = 'file' | 'design' | 'proto' | 'board';

export interface FigmaUrlInfo {
  url: string;
  kind: FigmaUrlKind;
  fileKey: string;
  nodeId?: string;     // API 형식 (콜론)
  nodeIdRaw?: string;  // URL 원본 형식
}

// 캡처: 1=kind, 2=fileKey, 3=경로뒤(쿼리 포함, optional)
// fileKey는 영숫자만. 경로 끝/쿼리 시작 전까지.
const FIGMA_URL_RE =
  /https?:\/\/(?:www\.)?figma\.com\/(file|design|proto|board)\/([A-Za-z0-9]+)(?:\/[^\s?#]*)?(\?[^\s#]*)?/gi;

function parseNodeId(query: string | undefined): { raw?: string; normalized?: string } {
  if (!query) return {};
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  } catch {
    return {};
  }
  const raw = params.get('node-id') ?? params.get('nodeId') ?? undefined;
  if (!raw) return {};
  // Figma URL은 보통 이미 디코딩된 `1-23` 또는 디코딩된 `0:1`을 줌.
  // 어쨌든 안전하게 디코딩 후 dash → colon 정규화.
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep as-is */ }
  const normalized = decoded.replace(/-/g, ':');
  return { raw, normalized };
}

export function extractFigmaUrls(text: unknown): FigmaUrlInfo[] {
  if (typeof text !== 'string' || !text) return [];
  const results: FigmaUrlInfo[] = [];
  const seen = new Set<string>();
  // matchAll은 /g 플래그 필요
  for (const m of text.matchAll(FIGMA_URL_RE)) {
    const full = m[0];
    const kind = m[1].toLowerCase() as FigmaUrlKind;
    const fileKey = m[2];
    const query = m[3];
    const { raw, normalized } = parseNodeId(query);
    // 같은 fileKey + node 조합은 중복 제거 (사용자가 같은 링크를 두 번 붙여넣기 등)
    const dedupKey = `${fileKey}|${normalized ?? ''}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    results.push({
      url: full,
      kind,
      fileKey,
      nodeIdRaw: raw,
      nodeId: normalized,
    });
  }
  return results;
}

export function hasFigmaUrl(text: unknown): boolean {
  return extractFigmaUrls(text).length > 0;
}
