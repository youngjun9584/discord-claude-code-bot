import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProgressStreamer } from '../lib/progressStreamer.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test('pushText: ring buffer keeps only tailSize chars', () => {
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    tailSize: 100,
    render: async () => {},
  });
  for (let i = 0; i < 10_000; i++) s.pushText('x');
  assert.equal(s.snapshot().text.length, 100);
});

test('pushText: under tailSize → keep everything', () => {
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    tailSize: 100,
    render: async () => {},
  });
  s.pushText('hello');
  s.pushText(' world');
  assert.equal(s.snapshot().text, 'hello world');
});

test('pushText: large delta single-shot is also capped', () => {
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    tailSize: 10,
    render: async () => {},
  });
  s.pushText('a'.repeat(1000));
  assert.equal(s.snapshot().text.length, 10);
});

test('addTool: deduplicates tools', () => {
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    render: async () => {},
  });
  s.addTool('Read');
  s.addTool('Read');
  s.addTool('Grep');
  s.addTool('Read');
  assert.deepEqual(s.snapshot().tools, ['Read', 'Grep']);
});

test('render is throttled by intervalMs', async () => {
  let renderCount = 0;
  const s = new ProgressStreamer({
    intervalMs: 30,
    tailSize: 100,
    render: async () => { renderCount++; },
  });
  s.start();
  for (let i = 0; i < 100; i++) s.pushText('x');
  await sleep(150);
  await s.stop({ flush: false });
  // ~150ms / 30ms ≈ 5 intervals — 100번 push 동안 render는 한 자리 수에 머물러야 함.
  assert.ok(renderCount >= 1, `expected ≥1 renders, got ${renderCount}`);
  assert.ok(renderCount <= 8, `expected ≤8 renders, got ${renderCount}`);
});

test('skips tick when previous render is still in flight', async () => {
  let renderCount = 0;
  let resolveFirst!: () => void;
  const firstHang = new Promise<void>((r) => { resolveFirst = r; });
  const s = new ProgressStreamer({
    intervalMs: 20,
    tailSize: 100,
    render: async () => {
      renderCount++;
      if (renderCount === 1) await firstHang;
    },
  });
  s.start();
  s.pushText('a');
  await sleep(50);
  assert.equal(renderCount, 1, 'first render should have started');
  for (let i = 0; i < 5; i++) {
    s.pushText('b');
    await sleep(25);
  }
  assert.equal(renderCount, 1, 'no concurrent renders while first hangs');
  resolveFirst();
  await sleep(60);
  assert.ok(renderCount >= 2, 'render resumed after first finished');
  await s.stop({ flush: false });
});

test('stop() flushes one final render by default', async () => {
  let renderCount = 0;
  let lastText = '';
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    tailSize: 100,
    render: async ({ text }) => { renderCount++; lastText = text; },
  });
  s.start();
  s.pushText('final state');
  assert.equal(renderCount, 0, 'no render before stop (interval too long)');
  await s.stop();
  assert.equal(renderCount, 1);
  assert.equal(lastText, 'final state');
});

test('stop({ flush: false }) does not render', async () => {
  let renderCount = 0;
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    render: async () => { renderCount++; },
  });
  s.start();
  s.pushText('hi');
  await s.stop({ flush: false });
  assert.equal(renderCount, 0);
});

test('no render calls after stop()', async () => {
  let renderCount = 0;
  const s = new ProgressStreamer({
    intervalMs: 20,
    tailSize: 100,
    render: async () => { renderCount++; },
  });
  s.start();
  s.pushText('a');
  await sleep(60);
  const countAfterFirst = renderCount;
  await s.stop({ flush: false });
  await sleep(80);
  assert.equal(renderCount, countAfterFirst, 'no renders after stop');
});

test('stop() is idempotent', async () => {
  let renderCount = 0;
  const s = new ProgressStreamer({
    intervalMs: 100_000,
    render: async () => { renderCount++; },
  });
  s.start();
  s.pushText('x');
  await s.stop();
  await s.stop();
  assert.equal(renderCount, 1);
});

test('render errors are swallowed and do not stop the streamer', async () => {
  let renderCount = 0;
  const s = new ProgressStreamer({
    intervalMs: 20,
    tailSize: 100,
    render: async () => {
      renderCount++;
      throw new Error('boom');
    },
  });
  s.start();
  s.pushText('a');
  await sleep(60);
  s.pushText('b');
  await sleep(60);
  assert.ok(renderCount >= 2, `expected ≥2 renders despite errors, got ${renderCount}`);
  await s.stop({ flush: false });
});
