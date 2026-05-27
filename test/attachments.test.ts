import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSafeFilename,
  isImageAttachment,
  buildAttachmentNote,
  processAttachments,
  type DiscordAttachmentLike,
} from '../lib/attachments.js';

// ─── isImageAttachment ──────────────────────────────────────────────────────

test('isImageAttachment: contentType image/* 면 true', () => {
  assert.equal(isImageAttachment({ contentType: 'image/png' }), true);
  assert.equal(isImageAttachment({ contentType: 'image/jpeg' }), true);
  assert.equal(isImageAttachment({ contentType: 'image/webp; charset=binary' }), true);
});

test('isImageAttachment: 확장자만으로도 이미지 인식', () => {
  assert.equal(isImageAttachment({ name: 'foo.PNG' }), true);
  assert.equal(isImageAttachment({ name: 'a.jpg' }), true);
  assert.equal(isImageAttachment({ name: 'b.jpeg' }), true);
  assert.equal(isImageAttachment({ name: 'c.svg' }), true);
});

test('isImageAttachment: 이미지가 아니면 false', () => {
  assert.equal(isImageAttachment({ name: 'doc.pdf', contentType: 'application/pdf' }), false);
  assert.equal(isImageAttachment({ name: 'data.json' }), false);
  assert.equal(isImageAttachment({}), false);
});

// ─── buildSafeFilename ──────────────────────────────────────────────────────

test('buildSafeFilename: ASCII 이름은 그대로 (접두어만 추가)', () => {
  const r = buildSafeFilename('photo.png', 0, 'image/png', 1700000000000);
  assert.equal(r, '1700000000000-0-photo.png');
});

test('buildSafeFilename: 한글 이름이 같아도 index/timestamp로 충돌 방지', () => {
  const a = buildSafeFilename('스크린샷.png', 0, 'image/png', 1700000000000);
  const b = buildSafeFilename('스크린샷.png', 1, 'image/png', 1700000000000);
  assert.notEqual(a, b);
  assert.match(a, /\.png$/);
  assert.match(b, /\.png$/);
});

test('buildSafeFilename: 확장자 없으면 contentType으로 추론 (클립보드 이미지 케이스)', () => {
  const r = buildSafeFilename('image', 0, 'image/png', 1700000000000);
  assert.match(r, /\.png$/);
});

test('buildSafeFilename: contentType의 charset 등 파라미터 안전 처리', () => {
  const r = buildSafeFilename('clip', 0, 'image/jpeg; charset=binary', 1700000000000);
  assert.match(r, /\.jpg$/);
});

test('buildSafeFilename: 빈/누락 이름도 fallback', () => {
  assert.match(buildSafeFilename('', 0, 'image/png', 1700000000000), /^1700000000000-0-file\.png$/);
  assert.match(buildSafeFilename(null, 1, 'image/png', 1700000000000), /^1700000000000-1-file\.png$/);
  assert.match(buildSafeFilename(undefined, 2, null, 1700000000000), /^1700000000000-2-file$/);
});

test('buildSafeFilename: 위험 문자 제거 (공백, 슬래시 등)', () => {
  const r = buildSafeFilename('hello world (1)/x.png', 0, 'image/png', 1700000000000);
  assert.match(r, /\.png$/);
  // 슬래시/괄호/공백이 결과 파일명에 살아남으면 안 됨
  assert.doesNotMatch(r, /[\/\\()\s]/);
});

// ─── buildAttachmentNote ────────────────────────────────────────────────────

test('buildAttachmentNote: 빈 입력 → 빈 문자열', () => {
  assert.equal(buildAttachmentNote([], []), '');
});

test('buildAttachmentNote: 이미지 안내문은 Read + 시각적 분석 지시 포함', () => {
  const note = buildAttachmentNote(
    [
      { originalName: '디자인.png', destPath: 'C:/tmp/1-0-file.png', isImage: true, contentType: 'image/png' },
    ],
    [],
  );
  assert.match(note, /이미지 1개/);
  assert.match(note, /Read 도구/);
  assert.match(note, /시각적/);
  assert.match(note, /C:\/tmp\/1-0-file\.png/);
  assert.match(note, /원본명: 디자인\.png/);
});

test('buildAttachmentNote: 이미지/일반 파일/실패가 모두 별도 섹션으로 표시', () => {
  const note = buildAttachmentNote(
    [
      { originalName: 'a.png', destPath: '/x/a.png', isImage: true, contentType: 'image/png' },
      { originalName: 'b.pdf', destPath: '/x/b.pdf', isImage: false, contentType: 'application/pdf' },
    ],
    [{ originalName: 'broken.png', reason: 'HTTP 403' }],
  );
  assert.match(note, /이미지 1개/);
  assert.match(note, /일반 파일/);
  assert.match(note, /다운로드 실패/);
  assert.match(note, /broken\.png — HTTP 403/);
  // 실패한 파일은 Claude가 헛수고하지 않도록 명시
  assert.match(note, /존재하지 않음/);
});

// ─── processAttachments (mocked downloader) ─────────────────────────────────

function makeTmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bot-att-${label}-`));
}

test('processAttachments: 비어있으면 빈 결과 (디렉토리도 안 만듦)', async () => {
  const tmp = path.join(os.tmpdir(), 'bot-att-empty-' + Date.now());
  const result = await processAttachments({
    attachments: [],
    destDir: tmp,
    downloader: async () => {
      throw new Error('should not be called');
    },
  });
  assert.equal(result.promptNote, '');
  assert.equal(result.saved.length, 0);
  assert.equal(result.failed.length, 0);
  assert.equal(fs.existsSync(tmp), false);
});

test('processAttachments: 성공 케이스 — 이미지 다운로드, 안내문 생성', async () => {
  const tmp = makeTmpDir('ok');
  try {
    const calls: Array<{ url: string; destPath: string }> = [];
    const downloader = async (url: string, destPath: string) => {
      calls.push({ url, destPath });
      fs.writeFileSync(destPath, 'fake-image-bytes');
    };
    const result = await processAttachments({
      attachments: [
        { name: '스크린샷.png', url: 'https://cdn.discord/x.png', contentType: 'image/png' },
        { name: 'note.txt', url: 'https://cdn.discord/n.txt', contentType: 'text/plain' },
      ] satisfies DiscordAttachmentLike[],
      destDir: tmp,
      downloader,
      now: () => 1700000000000,
    });

    assert.equal(result.saved.length, 2);
    assert.equal(result.failed.length, 0);
    assert.equal(result.saved[0].isImage, true);
    assert.equal(result.saved[1].isImage, false);
    assert.equal(calls.length, 2);
    // 실제 파일이 디스크에 있어야 함
    for (const s of result.saved) {
      assert.equal(fs.existsSync(s.destPath), true);
    }
    // 두 파일은 같은 timestamp라도 index가 달라 충돌하지 않음
    assert.notEqual(result.saved[0].destPath, result.saved[1].destPath);
    assert.match(result.promptNote, /Read 도구/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('processAttachments: 일부 실패해도 나머지는 저장되고 failed에 기록됨', async () => {
  const tmp = makeTmpDir('partial');
  try {
    const downloader = async (url: string, destPath: string) => {
      if (url.includes('bad')) throw new Error('HTTP 403');
      fs.writeFileSync(destPath, 'ok');
    };
    const result = await processAttachments({
      attachments: [
        { name: 'good.png', url: 'https://x/good.png', contentType: 'image/png' },
        { name: 'bad.png', url: 'https://x/bad.png', contentType: 'image/png' },
      ],
      destDir: tmp,
      downloader,
      now: () => 1700000000000,
    });
    assert.equal(result.saved.length, 1);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].originalName, 'bad.png');
    assert.match(result.failed[0].reason, /403/);
    assert.match(result.promptNote, /good\.png|file\.png/); // 성공한 것은 안내문에 포함
    assert.match(result.promptNote, /다운로드 실패/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('processAttachments: 같은 한글 이름 두 개도 충돌 없이 둘 다 저장', async () => {
  const tmp = makeTmpDir('collide');
  try {
    const downloader = async (_url: string, destPath: string) => {
      fs.writeFileSync(destPath, 'data');
    };
    const result = await processAttachments({
      attachments: [
        { name: '스크린샷.png', url: 'https://x/a', contentType: 'image/png' },
        { name: '스크린샷.png', url: 'https://x/b', contentType: 'image/png' },
      ],
      destDir: tmp,
      downloader,
      now: () => 1700000000000,
    });
    assert.equal(result.saved.length, 2);
    assert.notEqual(result.saved[0].destPath, result.saved[1].destPath);
    assert.equal(fs.existsSync(result.saved[0].destPath), true);
    assert.equal(fs.existsSync(result.saved[1].destPath), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('processAttachments: 확장자 없는 클립보드 이미지도 .png가 붙음', async () => {
  const tmp = makeTmpDir('clip');
  try {
    const downloader = async (_url: string, destPath: string) => {
      fs.writeFileSync(destPath, 'data');
    };
    const result = await processAttachments({
      attachments: [{ name: 'image', url: 'https://x/clip', contentType: 'image/png' }],
      destDir: tmp,
      downloader,
      now: () => 1700000000000,
    });
    assert.equal(result.saved.length, 1);
    assert.match(result.saved[0].destPath, /\.png$/);
    assert.equal(result.saved[0].isImage, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
