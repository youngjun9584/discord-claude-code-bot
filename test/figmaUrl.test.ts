import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFigmaUrls, hasFigmaUrl } from '../lib/figmaUrl.js';

test('extractFigmaUrls: design URL with node-id (dash form)', () => {
  const r = extractFigmaUrls(
    'https://www.figma.com/design/abc123XYZ/My-Mock?node-id=12-345&t=foo'
  );
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'design');
  assert.equal(r[0].fileKey, 'abc123XYZ');
  assert.equal(r[0].nodeIdRaw, '12-345');
  assert.equal(r[0].nodeId, '12:345');
});

test('extractFigmaUrls: file URL without node-id', () => {
  const r = extractFigmaUrls('https://www.figma.com/file/ABCdef/Some-Title');
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'file');
  assert.equal(r[0].fileKey, 'ABCdef');
  assert.equal(r[0].nodeId, undefined);
});

test('extractFigmaUrls: proto and board kinds recognized', () => {
  const p = extractFigmaUrls('https://www.figma.com/proto/aaa/Flow?node-id=1-2');
  const b = extractFigmaUrls('https://www.figma.com/board/bbb/Brain');
  assert.equal(p[0].kind, 'proto');
  assert.equal(b[0].kind, 'board');
});

test('extractFigmaUrls: url-encoded node-id (0%3A1) is normalized', () => {
  const r = extractFigmaUrls(
    'https://www.figma.com/design/key1/title?node-id=0%3A1'
  );
  assert.equal(r[0].nodeId, '0:1');
});

test('extractFigmaUrls: without www subdomain', () => {
  const r = extractFigmaUrls('https://figma.com/design/keyX/T?node-id=1-1');
  assert.equal(r.length, 1);
  assert.equal(r[0].fileKey, 'keyX');
});

test('extractFigmaUrls: multiple urls in same text — both returned', () => {
  const r = extractFigmaUrls(
    '먼저 https://www.figma.com/design/k1/T1?node-id=1-2 다음 https://www.figma.com/file/k2/T2'
  );
  assert.equal(r.length, 2);
  assert.equal(r[0].fileKey, 'k1');
  assert.equal(r[1].fileKey, 'k2');
});

test('extractFigmaUrls: dedupes same fileKey + nodeId', () => {
  const r = extractFigmaUrls(
    'https://www.figma.com/design/dup/T?node-id=1-2 그리고 다시 https://www.figma.com/design/dup/T?node-id=1-2'
  );
  assert.equal(r.length, 1);
});

test('extractFigmaUrls: same fileKey different nodeId → 둘 다 유지', () => {
  const r = extractFigmaUrls(
    'https://www.figma.com/design/same/T?node-id=1-2 https://www.figma.com/design/same/T?node-id=9-9'
  );
  assert.equal(r.length, 2);
});

test('extractFigmaUrls: 비-Figma URL은 무시', () => {
  const r = extractFigmaUrls('https://example.com/figma/abc 그리고 일반 텍스트');
  assert.equal(r.length, 0);
});

test('extractFigmaUrls: 비-문자열 입력 안전 처리', () => {
  assert.deepEqual(extractFigmaUrls(null), []);
  assert.deepEqual(extractFigmaUrls(undefined), []);
  assert.deepEqual(extractFigmaUrls(123), []);
  assert.deepEqual(extractFigmaUrls(''), []);
});

test('hasFigmaUrl: true / false', () => {
  assert.equal(hasFigmaUrl('https://www.figma.com/design/k/T'), true);
  assert.equal(hasFigmaUrl('그냥 텍스트'), false);
  assert.equal(hasFigmaUrl(''), false);
});
