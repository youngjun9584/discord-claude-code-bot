// Figma 통합 — 사용자 프롬프트에 Figma URL이 있으면
//   1) Claude에게 "MCP 도구로 디자인을 읽고 구현하라"는 가이드 프롬프트를 덧붙이고
//   2) Claude Code CLI에 `--mcp-config` 로 넘길 Figma MCP 서버 설정 파일을 만들어준다.
//
// MCP 서버는 figma-developer-mcp (Framelink). FIGMA_API_KEY 환경변수 필수.

import fs from 'fs';
import path from 'path';
import type { FigmaUrlInfo } from './figmaUrl.js';

export interface FigmaMcpSetupOk {
  ok: true;
  mcpConfigPath: string;
  serverName: 'figma';
}
export interface FigmaMcpSetupSkip {
  ok: false;
  reason: 'missing-api-key';
}
export type FigmaMcpSetupResult = FigmaMcpSetupOk | FigmaMcpSetupSkip;

export interface SetupFigmaMcpOptions {
  apiKey?: string | null | undefined;
  /** 설정 파일을 둘 디렉토리. 보통 BOT_DIR/.bot-mcp */
  outDir: string;
  /** 테스트용 주입. 기본은 fs 모듈. */
  fsImpl?: Pick<typeof fs, 'mkdirSync' | 'writeFileSync'>;
}

/**
 * Figma MCP 설정 파일을 outDir에 작성하고 경로를 반환.
 * apiKey가 없으면 ok:false 로 단순 스킵 (호출자가 안내 문구로 처리).
 */
export function setupFigmaMcpConfig(opts: SetupFigmaMcpOptions): FigmaMcpSetupResult {
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey) return { ok: false, reason: 'missing-api-key' };

  const fsImpl = opts.fsImpl ?? fs;
  fsImpl.mkdirSync(opts.outDir, { recursive: true });
  const filePath = path.join(opts.outDir, 'figma.mcp.json');

  // server 키 = "figma" → Claude Code에서 도구가 `mcp__figma__*` 이름으로 노출됨.
  const config = {
    mcpServers: {
      figma: {
        command: 'npx',
        args: ['-y', 'figma-developer-mcp', `--figma-api-key=${apiKey}`, '--stdio'],
      },
    },
  };
  fsImpl.writeFileSync(filePath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { ok: true, mcpConfigPath: filePath, serverName: 'figma' };
}

/**
 * 사용자 프롬프트 뒤에 붙일 Figma 작업 가이드.
 * urls가 비면 빈 문자열.
 */
export function buildFigmaPromptAddon(urls: FigmaUrlInfo[]): string {
  if (!urls.length) return '';
  const lines: string[] = [
    '',
    '',
    '---',
    '🎨 **Figma 디자인 참조 (자동 감지)**',
    '사용자 메시지에서 Figma URL이 감지됐습니다. 다음 절차로 진행하세요:',
    '',
    '1. **Figma MCP 도구로 디자인 읽기** — `mcp__figma__*` 도구를 사용해 아래 노드 정보를 가져오세요.',
    '   대표 도구: `get_figma_data` (파일/노드 메타데이터), `download_figma_images` (이미지 에셋).',
    '2. **분석** — 레이아웃·간격·색상·타이포·컴포넌트 구조를 정리하세요.',
    '3. **구현** — 위 [규칙]에 따라 TypeScript로 충실히 반영. 가능하면 디자인 토큰화하고, 다운로드 가능한 에셋은 함께 처리.',
    '',
    '참조 노드:',
  ];
  for (const u of urls) {
    const nodePart = u.nodeId ? `, node \`${u.nodeId}\`` : ' (전체 파일)';
    lines.push(`- ${u.url}\n  → fileKey \`${u.fileKey}\`${nodePart}`);
  }
  return lines.join('\n');
}

/**
 * FIGMA_API_KEY가 없을 때 사용자에게 보낼 안내 메시지.
 * Discord에 그대로 send 하면 됨.
 */
export const FIGMA_API_KEY_MISSING_NOTICE =
  '🎨 Figma URL이 감지됐지만 `FIGMA_API_KEY` 환경변수가 설정되지 않아 MCP 연결을 건너뜁니다.\n' +
  '`.env` 에 `FIGMA_API_KEY=...` 를 추가하면 다음 요청부터 Figma 디자인을 직접 읽어 개발에 사용합니다.\n' +
  '(키 발급: https://www.figma.com/developers/api#access-tokens — `file_content:read`, `file_dev_resources:read` 권한 권장)';
