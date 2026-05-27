// 이미지에서 표(테이블)를 OCR로 추출해 박스 테두리 표(코드 블록용)로 반환.
//
// 전략: Claude에게 JSON 추출만 맡기고, 박스 포매팅은 코드로 직접 처리.
//  → 열 너비·한글 전각 너비를 정확하게 맞출 수 있음.
// ANTHROPIC_API_KEY 환경변수가 없으면 null 반환으로 조용히 skip.

import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import path from 'node:path';

type SupportedMime = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

const EXT_TO_MIME: Record<string, SupportedMime> = {
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
};

const OCR_MODEL = 'claude-haiku-4-5-20251001';

const EXTRACT_PROMPT = [
  '이 이미지에 표(테이블)가 있으면 다음 JSON 형식으로만 추출하세요.',
  '단일 표: {"headers":["열1","열2"],"rows":[["값1","값2"],["값3","값4"]]}',
  '여러 표: [{"headers":[...],"rows":[...]},{"headers":[...],"rows":[...]}]',
  '표가 없으면: null',
  'JSON 이외 어떤 글자도 출력하지 마세요. 마크다운 코드 블록(```)도 쓰지 마세요.',
].join('\n');

export interface TableData {
  headers: string[];
  rows: string[][];
}

/**
 * 한글·CJK 등 전각 문자를 너비 2로 계산.
 * Discord 코드 블록(모노스페이스)에서 전각 문자는 영문의 2배 폭을 차지함.
 */
export function displayWidth(str: string): number {
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (
      (cp >= 0x1100 && cp <= 0x11FF) ||  // Hangul Jamo
      (cp >= 0x2E80 && cp <= 0x303F) ||  // CJK Radicals / Kanbun
      (cp >= 0x3040 && cp <= 0x9FFF) ||  // Hiragana ~ CJK Unified
      (cp >= 0xAC00 && cp <= 0xD7AF) ||  // Hangul Syllables
      (cp >= 0xF900 && cp <= 0xFAFF) ||  // CJK Compatibility Ideographs
      (cp >= 0xFF01 && cp <= 0xFF60) ||  // Fullwidth ASCII variants
      (cp >= 0xFFE0 && cp <= 0xFFE6)     // Fullwidth signs
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function padEnd(str: string, width: number): string {
  return str + ' '.repeat(Math.max(0, width - displayWidth(str)));
}

/** TableData → 박스 테두리 표 문자열 (Discord 코드 블록에 넣을 용도) */
export function formatBoxTable(table: TableData): string {
  const { headers, rows } = table;
  if (!headers.length) return '';

  const allRows = [headers, ...rows];
  const colCount = Math.max(...allRows.map((r) => r.length));

  const colWidths = Array.from({ length: colCount }, (_, ci) =>
    Math.max(3, ...allRows.map((r) => displayWidth(r[ci] ?? '')))
  );

  const borderLine = (l: string, j: string, r: string, f: string) =>
    l + colWidths.map((w) => f.repeat(w + 2)).join(j) + r;

  const dataRow = (cells: string[]) =>
    '║ ' + colWidths.map((w, ci) => padEnd(cells[ci] ?? '', w)).join(' ║ ') + ' ║';

  return [
    borderLine('╔', '╦', '╗', '═'),
    dataRow(headers),
    borderLine('╠', '╬', '╣', '═'),
    ...rows.map(dataRow),
    borderLine('╚', '╩', '╝', '═'),
  ].join('\n');
}

/** Claude 응답 텍스트 → TableData[] (파싱 실패 시 null) */
export function parseTableJson(text: string): TableData[] | null {
  const cleaned = text.replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
  if (!cleaned || cleaned === 'null') return null;

  let parsed: unknown;
  try { parsed = JSON.parse(cleaned); } catch { return null; }

  const normalize = (obj: unknown): TableData | null => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const t = obj as Record<string, unknown>;
    if (!Array.isArray(t.headers) || !Array.isArray(t.rows)) return null;
    return {
      headers: (t.headers as unknown[]).map(String),
      rows: (t.rows as unknown[][]).map((r) => (Array.isArray(r) ? r.map(String) : [])),
    };
  };

  if (Array.isArray(parsed)) {
    const tables = parsed.map(normalize).filter((t): t is TableData => t !== null);
    return tables.length ? tables : null;
  }

  const single = normalize(parsed);
  return single ? [single] : null;
}

/**
 * 이미지에서 표를 추출해 박스 테두리 문자열 배열을 반환.
 * - 표 없음 / 미지원 포맷 / API 키 없음 → null
 */
export async function extractTableFromImage(
  imagePath: string,
  opts?: { apiKey?: string; model?: string },
): Promise<string[] | null> {
  const ext = path.extname(imagePath).toLowerCase();
  const mediaType = EXT_TO_MIME[ext];
  if (!mediaType) return null;

  const apiKey = opts?.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  let imageData: Buffer;
  try { imageData = fs.readFileSync(imagePath); } catch { return null; }

  const client = new Anthropic({ apiKey });
  const response = await client.messages.create({
    model: opts?.model ?? OCR_MODEL,
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: imageData.toString('base64') },
        },
        { type: 'text', text: EXTRACT_PROMPT },
      ],
    }],
  });

  const block = response.content[0];
  if (block.type !== 'text') return null;

  const tables = parseTableJson(block.text);
  if (!tables) return null;

  const formatted = tables.map(formatBoxTable).filter(Boolean);
  return formatted.length ? formatted : null;
}

/**
 * 여러 이미지를 병렬 처리해 { imagePath, tables } 배열 반환.
 */
export async function extractTablesFromImages(
  imagePaths: string[],
  opts?: { apiKey?: string; model?: string },
): Promise<Array<{ imagePath: string; tables: string[] }>> {
  if (!imagePaths.length) return [];

  const results = await Promise.allSettled(
    imagePaths.map(async (p) => ({
      imagePath: p,
      tables: await extractTableFromImage(p, opts),
    }))
  );

  return results
    .filter(
      (r): r is PromiseFulfilledResult<{ imagePath: string; tables: string[] }> =>
        r.status === 'fulfilled' && r.value.tables !== null,
    )
    .map((r) => r.value);
}
