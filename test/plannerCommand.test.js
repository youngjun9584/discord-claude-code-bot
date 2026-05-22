import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlannerCommand, isPlannerCommand } from '../lib/plannerCommand.js';

test('parsePlannerCommand: /기획 + 내용 → plan 모드', () => {
  const r = parsePlannerCommand('/기획 로그인 버그 수정해줘');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, '로그인 버그 수정해줘');
});

test('parsePlannerCommand: /plan + 내용 → plan 모드', () => {
  const r = parsePlannerCommand('/plan add dark mode');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, 'add dark mode');
});

test('parsePlannerCommand: /PLAN (대소문자 무시) → plan 모드', () => {
  const r = parsePlannerCommand('/PLAN refactor auth');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, 'refactor auth');
});

test('parsePlannerCommand: /기획만 있고 내용 없음 → 빈 prompt', () => {
  const r = parsePlannerCommand('/기획');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, '');
});

test('parsePlannerCommand: /기획   (공백만) → 빈 prompt', () => {
  const r = parsePlannerCommand('/기획   ');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, '');
});

test('parsePlannerCommand: 앞뒤 공백 트림', () => {
  const r = parsePlannerCommand('   /기획   API 캐싱 추가  ');
  assert.equal(r.mode, 'plan');
  assert.equal(r.prompt, 'API 캐싱 추가');
});

test('parsePlannerCommand: 일반 텍스트 → dev 모드 + 원본 prompt', () => {
  const r = parsePlannerCommand('그냥 일반 요청입니다');
  assert.equal(r.mode, 'dev');
  assert.equal(r.prompt, '그냥 일반 요청입니다');
});

test('parsePlannerCommand: 다른 슬래시 명령 → dev 모드', () => {
  const r = parsePlannerCommand('/usage');
  assert.equal(r.mode, 'dev');
  assert.equal(r.prompt, '/usage');
});

test('parsePlannerCommand: prefix가 단어의 일부면 plan 아님', () => {
  const r = parsePlannerCommand('/planning 어쩌고');
  assert.equal(r.mode, 'dev');
  assert.equal(r.prompt, '/planning 어쩌고');
});

test('parsePlannerCommand: null / undefined / 빈 문자열 안전 처리', () => {
  assert.deepEqual(parsePlannerCommand(null), { mode: 'dev', prompt: '' });
  assert.deepEqual(parsePlannerCommand(undefined), { mode: 'dev', prompt: '' });
  assert.deepEqual(parsePlannerCommand(''), { mode: 'dev', prompt: '' });
});

test('isPlannerCommand: 비-문자열 입력은 false', () => {
  assert.equal(isPlannerCommand(null), false);
  assert.equal(isPlannerCommand(undefined), false);
  assert.equal(isPlannerCommand(123), false);
});
