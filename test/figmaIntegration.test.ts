import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildFigmaPromptAddon,
  setupFigmaMcpConfig,
} from '../lib/figmaIntegration.js';
import { extractFigmaUrls } from '../lib/figmaUrl.js';

test('buildFigmaPromptAddon: 빈 배열 → 빈 문자열', () => {
  assert.equal(buildFigmaPromptAddon([]), '');
});

test('buildFigmaPromptAddon: URL과 노드 ID가 본문에 포함된다', () => {
  const urls = extractFigmaUrls(
    'https://www.figma.com/design/abc/T?node-id=1-23'
  );
  const out = buildFigmaPromptAddon(urls);
  assert.ok(out.includes('Figma'));
  assert.ok(out.includes('abc'), 'fileKey 노출');
  assert.ok(out.includes('1:23'), 'normalized nodeId 노출');
  assert.ok(out.includes('mcp__figma__'), 'MCP 도구 접두사 가이드 포함');
});

test('buildFigmaPromptAddon: nodeId 없는 URL은 "전체 파일"로 표시', () => {
  const urls = extractFigmaUrls('https://www.figma.com/file/onlyfile/T');
  const out = buildFigmaPromptAddon(urls);
  assert.ok(out.includes('전체 파일'));
});

test('setupFigmaMcpConfig: API 키 없으면 ok:false', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-mcp-test-'));
  try {
    const r = setupFigmaMcpConfig({ apiKey: '', outDir: tmp });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'missing-api-key');
    // 파일이 생기지 않아야 함
    assert.equal(fs.existsSync(path.join(tmp, 'figma.mcp.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setupFigmaMcpConfig: API 키 있으면 설정 파일 작성', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-mcp-test-'));
  try {
    const r = setupFigmaMcpConfig({ apiKey: 'figd_TEST_KEY', outDir: tmp });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.serverName, 'figma');
    assert.ok(fs.existsSync(r.mcpConfigPath));
    const written = JSON.parse(fs.readFileSync(r.mcpConfigPath, 'utf8'));
    assert.ok(written.mcpServers?.figma, 'figma 서버 키 존재');
    assert.equal(written.mcpServers.figma.command, 'npx');
    assert.ok(
      written.mcpServers.figma.args.some((a: string) =>
        a.includes('figd_TEST_KEY')
      ),
      'API 키가 args에 주입됨'
    );
    assert.ok(
      written.mcpServers.figma.args.includes('--stdio'),
      'stdio 모드로 실행'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setupFigmaMcpConfig: outDir 가 없으면 생성', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-mcp-test-'));
  const nested = path.join(tmp, 'a', 'b', 'c');
  try {
    const r = setupFigmaMcpConfig({ apiKey: 'k', outDir: nested });
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(nested));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setupFigmaMcpConfig: 공백뿐인 키는 미설정으로 취급', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-mcp-test-'));
  try {
    const r = setupFigmaMcpConfig({ apiKey: '   ', outDir: tmp });
    assert.equal(r.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
