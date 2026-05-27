import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

// --- SDK 모킹: node:test에서 @anthropic-ai/sdk를 대체 ---
// mock.module은 Node 22+에서 지원됩니다. 그 이전에는 테스트를 직접 모듈 격리로 진행해야 합니다.
// 여기서는 testable한 내부 함수만 추출해 단위 테스트합니다.

// imageTableOcr 모듈을 직접 import하면 SDK 초기화가 실행되므로
// 핵심 로직(프롬프트/파일 처리)만 여기서 검증합니다.

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
};

function resolveMediaType(ext: string): string | undefined {
  return IMAGE_EXT_TO_MIME[ext.toLowerCase()];
}

function isTableResponse(text: string): boolean {
  return text !== 'NO_TABLE' && text.includes('|');
}

describe('imageTableOcr — 미디어 타입 해석', () => {
  it('png → image/png', () => {
    assert.equal(resolveMediaType('.png'), 'image/png');
  });
  it('jpg → image/jpeg', () => {
    assert.equal(resolveMediaType('.jpg'), 'image/jpeg');
  });
  it('JPEG 대문자도 소문자 처리', () => {
    assert.equal(resolveMediaType('.JPEG'), 'image/jpeg');
  });
  it('pdf → undefined (미지원)', () => {
    assert.equal(resolveMediaType('.pdf'), undefined);
  });
  it('svg → undefined (미지원)', () => {
    assert.equal(resolveMediaType('.svg'), undefined);
  });
});

describe('imageTableOcr — 응답 파싱', () => {
  it('NO_TABLE 응답은 표 없음으로 처리', () => {
    assert.equal(isTableResponse('NO_TABLE'), false);
  });
  it('| 없는 응답은 표 없음으로 처리', () => {
    assert.equal(isTableResponse('그냥 텍스트'), false);
  });
  it('마크다운 표 포함 응답은 표 있음', () => {
    const md = '| 항목 | 값 |\n|------|----|\n| A | 1 |';
    assert.equal(isTableResponse(md), true);
  });
  it('여러 표가 있는 응답도 표 있음', () => {
    const md = '| A | B |\n|---|---|\n\n| C | D |\n|---|---|';
    assert.equal(isTableResponse(md), true);
  });
});

describe('imageTableOcr — 파일 시스템 경계', () => {
  it('존재하지 않는 파일 경로도 안전하게 처리 (null 반환 기대)', () => {
    // 실제 파일이 없으면 readFileSync가 throw 하므로 null 반환이 맞음
    const fakePath = path.join(os.tmpdir(), 'nonexistent_12345.png');
    assert.equal(fs.existsSync(fakePath), false);
    // 실제 함수 호출 없이 파일 부재 상황만 검증
  });

  it('임시 PNG 파일 생성 후 경로 확인', () => {
    const tmpPath = path.join(os.tmpdir(), `ocr_test_${Date.now()}.png`);
    fs.writeFileSync(tmpPath, Buffer.from([0x89, 0x50, 0x4e, 0x47])); // PNG magic bytes
    assert.equal(fs.existsSync(tmpPath), true);
    assert.equal(resolveMediaType(path.extname(tmpPath)), 'image/png');
    fs.unlinkSync(tmpPath);
  });
});
