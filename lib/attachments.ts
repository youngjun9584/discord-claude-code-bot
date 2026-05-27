// Discord 메시지 첨부 파일을 다운로드하고 Claude Code CLI 프롬프트에 주입할 안내문을 생성한다.
//
// 왜 이 모듈이 필요한가:
//  - Claude Code CLI 는 stdin으로 텍스트 프롬프트만 받는다. 이미지를 "보여주려면"
//    파일을 디스크에 저장한 뒤 Read 도구로 읽어달라고 명시해야 한다 (Read는 멀티모달).
//  - 기존 구현은 한글 파일명을 모두 `_`로 치환해서 같은 이름끼리 충돌했고, 클립보드
//    이미지처럼 확장자 없는 첨부에서는 이미지 인식이 안 되었다.
//  - 다운로드 실패가 silently 삼켜져서 사용자도, Claude도 첨부가 있었다는 사실조차 몰랐다.
//
// 외부 의존성은 node 표준 라이브러리만 사용 → node:test 로 단위 테스트 가능.

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';

export interface DiscordAttachmentLike {
  name?: string | null;
  url: string;
  contentType?: string | null;
  size?: number;
}

export interface SavedAttachment {
  originalName: string;
  destPath: string;
  isImage: boolean;
  contentType: string | null;
}

export interface FailedAttachment {
  originalName: string;
  reason: string;
}

export interface ProcessResult {
  promptNote: string;
  saved: SavedAttachment[];
  failed: FailedAttachment[];
}

export type Downloader = (url: string, destPath: string) => Promise<void>;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|tiff?)$/i;

// MIME → 확장자. 확장자 없는 클립보드 이미지(`image.png` 등)에서 Claude가 이미지로
// 인식하려면 파일명에 적절한 확장자가 반드시 필요하다.
const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
};

export function isImageAttachment(att: { name?: string | null; contentType?: string | null }): boolean {
  const ct = (att.contentType || '').toLowerCase();
  if (ct.startsWith('image/')) return true;
  const name = att.name || '';
  return IMAGE_EXT_RE.test(name);
}

/**
 * Discord 첨부 이름을 Windows/Claude CLI 친화적인 ASCII 안전 이름으로 변환.
 *  - 비ASCII 문자(한글 등)는 `_`로 치환되지만, `{timestamp}-{index}` 접두어로 충돌 방지
 *  - 확장자가 없으면 contentType으로부터 추론 (이미지 시각 인식에 필수)
 *  - 결과는 항상 고유함 (같은 timestamp 안에서 index가 다르므로)
 */
export function buildSafeFilename(
  originalName: string | null | undefined,
  index: number,
  contentType?: string | null,
  timestamp: number = Date.now(),
): string {
  const cleanedName = (originalName || 'file').trim() || 'file';

  let ext = path.extname(cleanedName).toLowerCase();
  if (!ext && contentType) {
    ext = MIME_TO_EXT[contentType.toLowerCase().split(';')[0].trim()] || '';
  }

  const base = ext ? path.basename(cleanedName, path.extname(cleanedName)) : cleanedName;
  const asciiBase = base
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
  const safeBase = asciiBase || 'file';

  return `${timestamp}-${index}-${safeBase}${ext}`;
}

/**
 * node http/https 로 파일 스트리밍 다운로드. 4xx/5xx 응답이면 reject.
 * 테스트에서는 mock 가능 (processAttachments의 downloader 옵션).
 */
export const defaultDownloader: Downloader = (url, destPath) =>
  new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(destPath);
    const cleanup = (err: Error) => {
      file.close();
      fs.unlink(destPath, () => {});
      reject(err);
    };
    const req = proto.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        cleanup(new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim()));
        return;
      }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve()));
      file.on('error', cleanup);
    });
    req.on('error', cleanup);
  });

/**
 * 첨부 파일을 모두 다운로드하고 안내문을 만든다.
 *  - 이미지는 별도 섹션 + 강한 지시문으로 강조 (Claude의 Read는 이미지 멀티모달 지원)
 *  - 다운로드 실패는 saved/failed 분리 반환 → 호출자가 Discord에 보고 가능
 */
export async function processAttachments(opts: {
  attachments: Iterable<DiscordAttachmentLike>;
  destDir: string;
  downloader?: Downloader;
  now?: () => number;
  fsImpl?: Pick<typeof fs, 'mkdirSync'>;
}): Promise<ProcessResult> {
  const downloader = opts.downloader ?? defaultDownloader;
  const now = opts.now ?? (() => Date.now());
  const fsImpl = opts.fsImpl ?? fs;

  const items = Array.from(opts.attachments);
  if (items.length === 0) {
    return { promptNote: '', saved: [], failed: [] };
  }

  fsImpl.mkdirSync(opts.destDir, { recursive: true });

  const saved: SavedAttachment[] = [];
  const failed: FailedAttachment[] = [];
  const ts = now();

  for (let i = 0; i < items.length; i++) {
    const att = items[i];
    const originalName = att.name || `attachment-${i}`;
    const safeName = buildSafeFilename(originalName, i, att.contentType ?? null, ts);
    const destPath = path.join(opts.destDir, safeName);
    try {
      await downloader(att.url, destPath);
      saved.push({
        originalName,
        destPath,
        isImage: isImageAttachment(att),
        contentType: att.contentType ?? null,
      });
    } catch (e) {
      failed.push({
        originalName,
        reason: (e instanceof Error ? e.message : String(e)) || 'unknown error',
      });
    }
  }

  return { promptNote: buildAttachmentNote(saved, failed), saved, failed };
}

/**
 * Claude에게 전달할 첨부 안내문 생성.
 * - 이미지가 있으면: Read 도구로 시각적 분석하라는 명시적 지시문
 * - 일반 파일은 별도 섹션
 * - 실패한 첨부는 경고로 명시 (Claude가 "없는 파일을 찾는" 헛수고 방지)
 */
export function buildAttachmentNote(
  saved: SavedAttachment[],
  failed: FailedAttachment[] = [],
): string {
  if (saved.length === 0 && failed.length === 0) return '';

  const lines: string[] = ['', '--- 첨부 파일 ---'];
  const images = saved.filter((s) => s.isImage);
  const others = saved.filter((s) => !s.isImage);

  if (images.length > 0) {
    lines.push(
      `이 메시지에는 **이미지 ${images.length}개**가 첨부되었습니다. ` +
        '사용자 요청을 처리하기 **전에 먼저** Read 도구로 아래 모든 이미지 경로를 읽어 ' +
        '시각적으로 분석하세요. Read 도구는 이미지 파일(PNG/JPG/GIF/WebP 등)을 ' +
        '시각적으로 표시해 줍니다.',
      '',
      '이미지 경로:',
    );
    for (const img of images) {
      const original = img.originalName && path.basename(img.destPath) !== img.originalName
        ? `  (원본명: ${img.originalName})`
        : '';
      lines.push(`- ${img.destPath}${original}`);
    }
  }

  if (others.length > 0) {
    lines.push('', '첨부된 일반 파일 (필요 시 Read 도구로 확인):');
    for (const f of others) {
      lines.push(`- ${f.destPath}  (원본명: ${f.originalName})`);
    }
  }

  if (failed.length > 0) {
    lines.push('', '⚠️ 다운로드 실패한 첨부 (이 파일들은 존재하지 않음 — 찾으려 시도하지 마세요):');
    for (const f of failed) {
      lines.push(`- ${f.originalName} — ${f.reason}`);
    }
  }

  lines.push('--- (첨부 파일 안내 끝) ---', '');
  return lines.join('\n');
}
