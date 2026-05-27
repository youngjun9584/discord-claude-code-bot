import 'dotenv/config';
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
} from 'discord.js';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { parsePlannerCommand } from './lib/plannerCommand.js';
import { extractFigmaUrls } from './lib/figmaUrl.js';
import {
  buildFigmaPromptAddon,
  setupFigmaMcpConfig,
  FIGMA_API_KEY_MISSING_NOTICE,
} from './lib/figmaIntegration.js';
import { processAttachments } from './lib/attachments.js';
import { extractTablesFromImages } from './lib/imageTableOcr.js';

const BOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIGMA_MCP_DIR = path.join(BOT_DIR, '.bot-mcp');

// userId → 한 번이라도 FIGMA_API_KEY 미설정 안내를 보냈는지 (스레드 도배 방지)
const figmaKeyNotified = new Set();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const CHANNEL_DIRS = {
  '생각정리': path.join(process.env.WORK_DIR, 'notion'),
  '코딩': path.join(process.env.WORK_DIR, 'code'),
};

const CHANNEL_MODELS = {
  '코딩': 'claude-opus-4-7',
  '생각정리': 'claude-haiku-4-5-20251001',
};

// 채널별 시스템 프롬프트 (프롬프트 앞에 자동으로 붙음)
const CHANNEL_SYSTEM_PROMPTS = {
  '코딩': '[규칙] TypeScript를 우선 사용하고, 필요시 테스트 코드를 포함하세요.\n\n',
  '생각정리': '[규칙] 생각을 체계적으로 정리하고 핵심을 명확하게 요약하세요.\n\n',
};

// 기획자 모드 시스템 프롬프트 — Claude에게 코드 수정 금지, 계획만 작성하라고 지시.
const PLANNER_SYSTEM_PROMPT = `[기획자 모드]
당신은 코딩 작업을 시작하기 전에 계획을 세우는 시니어 기획자입니다.

**규칙**:
- 절대로 코드를 수정하거나 파일을 변경하지 마세요. Edit/Write/MultiEdit/NotebookEdit, 그리고 파일을 변경하는 Bash 명령은 사용 금지.
- 필요하면 Read/Glob/Grep으로 현재 코드 상태를 조사하세요.
- 한국어로 답변하세요.

다음 형식으로만 응답하세요:

## 📋 요약
(한두 줄로 무엇을 만들 것인지)

## 🎯 동작 시나리오
(사용자 입장에서 어떻게 동작하는지, 단계별로)

## 🔧 변경 파일
- \`경로/파일\`: 어떤 변경

## ⚙️ 구현 방식
- 핵심 로직 / 자료구조 / 알고리즘 / 함수 시그니처

## ⚠️ 리스크 / 트레이드오프
(있을 경우만)

## ✅ 검증 방법
(테스트 또는 수동 확인 방법)

---
사용자 요청:
`;

// 기획자 멀티턴(수정 요청) reminder — 같은 세션에서 이어갈 때만 짧게 붙임.
const PLANNER_REVISE_REMINDER = '[기획자 모드 유지] 위와 같은 형식으로 계획을 다시 정리해주세요. 코드 수정은 여전히 금지.\n\n사용자 피드백:\n';

// userId → kill function
const runningProcesses = new Map();

// userId → Array<{ prompt, projectDir, targetMessage, isDM, model, existingThreadId }>
const userQueues = new Map();

// 프로젝트 선택 대기
const pendingProjectSelect = new Map();

// 새 프로젝트 이름 대기
const pendingNewProject = new Map();

// 프로젝트 삭제 확인 대기: userId → { projectName, projectDir, channelId }
const pendingDeleteConfirm = new Map();

// threadId → { projectDir, model, sessionId }
const botThreads = new Map();

// ─── 유틸 ────────────────────────────────────────────────────────────────────

function getProjectDirs(codeDir) {
  try {
    return fs.readdirSync(codeDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
  } catch {
    return [];
  }
}

/**
 * 메시지의 attachments(Discord Collection)를 lib/attachments.ts 모듈로 처리.
 * 반환: { promptNote, saved, failed } — 호출자가 thread에 실패 알림 가능.
 */
async function handleMessageAttachments(message, projectDir) {
  if (!message?.attachments?.size) return { promptNote: '', saved: [], failed: [] };
  const items = [];
  for (const [, att] of message.attachments) {
    items.push({ name: att.name, url: att.url, contentType: att.contentType, size: att.size });
  }
  const destDir = path.join(projectDir, '_attachments');
  return processAttachments({ attachments: items, destDir });
}

// ─── Claude Code 실행 ────────────────────────────────────────────────────────

function runClaudeCode(prompt, cwd, onProgress, model, sessionId, mcpConfigPath) {
  let proc;
  let killed = false;

  const promise = new Promise((resolve, reject) => {
    if (!fs.existsSync(cwd)) {
      return reject(new Error(`작업 디렉토리 없음: ${cwd}`));
    }

    const args = [
      '-p',
      '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json',
      '--verbose',
    ];
    if (model) args.push('--model', model);
    if (sessionId) args.push('--resume', sessionId);
    if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);

    proc = spawn('claude', args, {
      cwd,
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ANTHROPIC_API_KEY: '' },
    });

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdin.write(prompt, 'utf8');
    proc.stdin.end();

    let stdoutBuf = '';
    let fullText = '';
    let toolUses = [];
    let usage = null;
    let costUsd = 0;
    let rateLimit = null;
    let resolvedModel = null;
    let durationMs = 0;
    let numTurns = 0;
    let newSessionId = null;
    /** stream-json / CLI가 stderr 대신 stdout에 줄 단위로 쏠 때가 있음 */
    let streamErrorMsg = '';

    const appendStreamError = (msg) => {
      const parts = [];
      if (msg.message && typeof msg.message === 'string') parts.push(msg.message);
      if (msg.error && typeof msg.error === 'string') parts.push(msg.error);
      else if (msg.error && typeof msg.error === 'object') parts.push(JSON.stringify(msg.error));
      if (msg.subtype) parts.push(`subtype: ${msg.subtype}`);
      const s = parts.filter(Boolean).join(' — ') || JSON.stringify(msg).slice(0, 1200);
      if (s) streamErrorMsg = streamErrorMsg ? `${streamErrorMsg}\n${s}` : s;
    };

    const tryParse = (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'error' || msg.is_error) {
          appendStreamError(msg);
          return;
        }
        if (msg.type === 'assistant' && msg.message?.content) {
          for (const block of msg.message.content) {
            if (block.type === 'text') {
              fullText += block.text;
              onProgress({ text: fullText, toolUses });
            } else if (block.type === 'tool_use') {
              toolUses.push(block.name);
              onProgress({ text: fullText, toolUses });
            }
          }
        } else if (msg.type === 'result') {
          if (msg.is_error && Array.isArray(msg.errors)) {
            const errStr = msg.errors.filter((x) => typeof x === 'string').join('\n');
            if (errStr) streamErrorMsg = streamErrorMsg ? `${streamErrorMsg}\n${errStr}` : errStr;
          }
          if (msg.result && !fullText) fullText = msg.result;
          usage = msg.usage || null;
          costUsd = msg.total_cost_usd || 0;
          durationMs = msg.duration_ms || 0;
          numTurns = msg.num_turns || 0;
          newSessionId = msg.session_id || null;
          if (msg.modelUsage) {
            resolvedModel = Object.keys(msg.modelUsage)[0] || null;
          }
        } else if (msg.type === 'rate_limit_event') {
          rateLimit = msg.rate_limit_info || null;
        } else if (msg.type === 'system' && msg.subtype === 'error') {
          appendStreamError(msg);
        }
      } catch {}
    };

    let stdoutTail = '';
    proc.stdout.on('data', (data) => {
      stdoutTail = (stdoutTail + data).slice(-6000);
      stdoutBuf += data;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop();
      for (const line of lines) tryParse(line);
    });

    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d;
      console.error('[claude stderr]', d);
    });

    proc.on('close', (code) => {
      if (stdoutBuf.trim()) tryParse(stdoutBuf);
      if (killed) {
        resolve({ text: fullText, toolUses, usage, costUsd, rateLimit, model: resolvedModel, durationMs, numTurns, sessionId: newSessionId, cancelled: true });
      } else if (code === 0) {
        resolve({ text: fullText, toolUses, usage, costUsd, rateLimit, model: resolvedModel, durationMs, numTurns, sessionId: newSessionId });
      } else {
        const errStd = stderr.trim() || '(stderr 없음)';
        const errStream = streamErrorMsg.trim() || '(stream-json 오류 메시지 없음)';
        const outTail = stdoutTail.trim().slice(-2000) || '(stdout 없음)';
        reject(
          new Error(
            `Claude 종료 코드 ${code}\n` +
              `--- stderr ---\n${errStd.slice(-1500)}\n` +
              `--- stream-json 오류 ---\n${errStream.slice(-1500)}\n` +
              `--- stdout (끝 2000자) ---\n${outTail}`
          )
        );
      }
    });

    proc.on('error', reject);
  });

  return {
    promise,
    kill: () => { killed = true; if (proc) proc.kill('SIGTERM'); },
  };
}

/** `--resume` 세션이 만료·삭제되었거나 다른 환경의 ID일 때 */
function isStaleClaudeSessionError(err) {
  const m = err?.message || '';
  return /no conversation found with session id/i.test(m);
}

/**
 * 프롬프트에서 Figma URL을 감지해
 *  - 가이드 프롬프트 addon
 *  - Figma MCP 설정 파일 경로 (FIGMA_API_KEY가 있을 때만)
 *  - 사용자에게 보여줄 안내 메시지 (필요 시)
 * 를 반환한다. 부작용 없음(파일 쓰기는 setup 호출 시).
 */
function prepareFigmaContext(prompt, userId) {
  const urls = extractFigmaUrls(prompt);
  if (!urls.length) return { addon: '', mcpConfigPath: null, notice: null };

  const apiKey = process.env.FIGMA_API_KEY;
  const setup = setupFigmaMcpConfig({ apiKey, outDir: FIGMA_MCP_DIR });

  if (!setup.ok) {
    // 같은 유저에게 매 메시지마다 도배하지 않도록 1회만 안내
    const shouldNotify = !figmaKeyNotified.has(userId);
    if (shouldNotify) figmaKeyNotified.add(userId);
    return {
      addon: buildFigmaPromptAddon(urls),
      mcpConfigPath: null,
      notice: shouldNotify ? FIGMA_API_KEY_MISSING_NOTICE : null,
    };
  }

  return {
    addon: buildFigmaPromptAddon(urls),
    mcpConfigPath: setup.mcpConfigPath,
    notice: `🎨 Figma URL ${urls.length}개 감지 — MCP로 디자인을 읽어 작업합니다.`,
  };
}

// ─── 통계 ────────────────────────────────────────────────────────────────────

const stats = {
  totalRequests: 0,
  totalCostUsd: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheReadTokens: 0,
  totalCacheCreationTokens: 0,
  startedAt: Date.now(),
};

function formatNumber(n) { return (n || 0).toLocaleString('ko-KR'); }

function formatDuration(ms) {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  return `${min}분 ${sec % 60}초`;
}

function formatResetTime(resetsAt) {
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  const remainMs = ms - Date.now();
  if (remainMs <= 0) return '곧 갱신';
  const remainMin = Math.floor(remainMs / 60000);
  const h = Math.floor(remainMin / 60);
  const m = remainMin % 60;
  const remainStr = h > 0 ? `${h}시간 ${m}분 후` : `${m}분 후`;
  const timeStr = new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${remainStr} (${timeStr})`;
}

function formatUsageReport(result) {
  const lines = [];
  if (result.model) lines.push(`🤖 **모델**: \`${result.model}\``);
  if (result.usage) {
    const u = result.usage;
    const totalIn = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    lines.push(
      `📊 **이번 요청**: 입력 ${formatNumber(totalIn)} / 출력 ${formatNumber(u.output_tokens)} 토큰` +
      (u.cache_read_input_tokens ? ` (캐시 ${formatNumber(u.cache_read_input_tokens)})` : '')
    );
  }
  if (result.costUsd != null) lines.push(`💰 **비용**: $${Number(result.costUsd).toFixed(4)} (구독제는 청구 X, 참고용)`);
  if (result.durationMs) lines.push(`⏱ **소요**: ${formatDuration(result.durationMs)} / ${result.numTurns ?? 0}턴`);
  if (result.rateLimit) {
    const r = result.rateLimit;
    const status = r.status === 'allowed' ? '✅ 정상' : r.status === 'allowed_warning' ? '⚠️ 한도 임박' : '🚫 초과';
    lines.push(`🪙 **5시간 한도**: ${status}${r.resetsAt ? ` (리셋: ${formatResetTime(r.resetsAt)})` : ''}`);
  }
  lines.push(`📈 **누적**: ${stats.totalRequests}회 / 출력 ${formatNumber(stats.totalOutputTokens)} 토큰 / $${stats.totalCostUsd.toFixed(4)}`);
  return lines.join('\n');
}

function updateStats(result) {
  stats.totalRequests += 1;
  stats.totalCostUsd += result.costUsd || 0;
  if (result.usage) {
    stats.totalInputTokens += result.usage.input_tokens || 0;
    stats.totalOutputTokens += result.usage.output_tokens || 0;
    stats.totalCacheReadTokens += result.usage.cache_read_input_tokens || 0;
    stats.totalCacheCreationTokens += result.usage.cache_creation_input_tokens || 0;
  }
}

function chunkText(text, size = 1900) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

/** Discord 2000자 제한 대비 — 긴 Claude 진단 로그를 여러 메시지로 전송 */
async function sendThreadError(thread, err) {
  const raw = err?.message || String(err);
  const chunks = chunkText(raw, 1650);
  for (let i = 0; i < chunks.length; i++) {
    const head = i === 0 ? '❌ 오류' : '❌ 오류 (이어서)';
    await thread.send(`${head}:\n\`\`\`\n${chunks[i]}\n\`\`\``).catch(() => {});
  }
}

// ─── executeInProject ─────────────────────────────────────────────────────────

async function executeInProject(prompt, projectDir, targetMessage, isDM, model, existingThreadId = null) {
  const userId = targetMessage.author.id;
  const channel = targetMessage.channel;

  // 큐잉
  if (runningProcesses.has(userId)) {
    const queue = userQueues.get(userId) || [];
    queue.push({ prompt, projectDir, targetMessage, isDM, model, existingThreadId });
    userQueues.set(userId, queue);
    await targetMessage.reply(`⏳ 현재 작업이 진행 중입니다. **${queue.length}번째** 대기열에 추가되었습니다.`);
    return;
  }
  // TOCTOU 방지: 셋업 await 동안 같은 유저의 후속 요청이 동시에 진입하지 못하도록 즉시 슬롯을 점유.
  // 실제 kill 함수는 runClaudeCode 호출 후에 덮어쓴다.
  runningProcesses.set(userId, () => {});

  let thread = channel;
  let progressMsg = null;
  let cancelCollector = null;

  try {
    // 스레드 결정
    if (!isDM) {
      if (existingThreadId) {
        try { thread = await client.channels.fetch(existingThreadId); } catch { thread = channel; }
      } else if (channel.type === 0) {
        try {
          thread = await targetMessage.startThread({ name: prompt.slice(0, 80), autoArchiveDuration: 1440 });
        } catch (e) {
          console.error('스레드 생성 실패:', e.message);
        }
      }
    }

    // 봇 스레드 등록 (멀티턴용)
    const threadId = thread.id;
    if (threadId !== channel.id && !botThreads.has(threadId)) {
      botThreads.set(threadId, { projectDir, model, sessionId: null, mode: 'dev' });
    }

    await targetMessage.react('👀').catch(() => {});

    // 취소 버튼
    const cancelBtn = new ButtonBuilder()
      .setCustomId(`cancel:${userId}`)
      .setLabel('❌ 취소')
      .setStyle(ButtonStyle.Danger);
    const cancelRow = new ActionRowBuilder().addComponents(cancelBtn);

    progressMsg = await thread.send({ content: '🤔 작업 시작...', components: [cancelRow] });
    let lastUpdate = 0;

    // 세션 ID (멀티턴 컨텍스트)
    const threadInfo = botThreads.get(threadId) || {};
    const sessionId = threadInfo.sessionId || null;

    // 파일 첨부 처리 — 다운로드 실패는 무음으로 삼키지 않고 사용자에게 알린다.
    const attach = await handleMessageAttachments(targetMessage, projectDir).catch((err) => {
      console.error('첨부 처리 실패:', err);
      return { promptNote: '', saved: [], failed: [] };
    });
    if (attach.saved.length > 0) {
      const imgCount = attach.saved.filter((s) => s.isImage).length;
      const otherCount = attach.saved.length - imgCount;
      const parts = [];
      if (imgCount) parts.push(`이미지 ${imgCount}개`);
      if (otherCount) parts.push(`파일 ${otherCount}개`);
      await thread.send(`📎 ${parts.join(', ')} 첨부 확인 — Claude가 읽고 분석합니다.`).catch(() => {});
      await targetMessage.react('📎').catch(() => {});
    }
    if (attach.failed.length > 0) {
      const failedList = attach.failed.map((f) => `• ${f.originalName} (${f.reason})`).join('\n');
      await thread.send(`⚠️ 첨부 다운로드 실패:\n${failedList}`).catch(() => {});
    }

    // 이미지에서 표 OCR 추출 — ANTHROPIC_API_KEY 없으면 조용히 skip
    const savedImages = attach.saved.filter((s) => s.isImage);
    if (savedImages.length > 0) {
      const ocrResults = await extractTablesFromImages(
        savedImages.map((s) => s.destPath),
      ).catch(() => []);
      for (const { imagePath, table } of ocrResults) {
        const orig = savedImages.find((s) => s.destPath === imagePath)?.originalName || imagePath;
        const header = `📊 **표 OCR 추출** (${orig}):`;
        await thread.send(`${header}\n${table}`).catch(() => {});
      }
    }

    // 채널 시스템 프롬프트 적용
    const channelName = targetMessage.channel?.name || thread.parent?.name || '';
    const sysPrompt = CHANNEL_SYSTEM_PROMPTS[channelName] || '';

    // Figma URL 감지 → MCP 설정 + 가이드 프롬프트 자동 주입
    const figma = prepareFigmaContext(prompt, userId);
    if (figma.notice) await thread.send(figma.notice).catch(() => {});

    // 첨부 안내를 사용자 프롬프트 **앞에** 두어 Claude가 요청을 읽기 전에 이미지 존재를 인지하게 함.
    const fullPrompt = sysPrompt + figma.addon + attach.promptNote + prompt;

    const onProgress = async ({ text, toolUses }) => {
      const now = Date.now();
      if (now - lastUpdate < 2000) return;
      lastUpdate = now;
      const tools = toolUses.length > 0 ? `🔧 사용 도구: ${[...new Set(toolUses)].join(', ')}\n\n` : '';
      const tail = text.slice(-1500);
      try {
        await progressMsg.edit({ content: `💭 작업 중...\n${tools}\`\`\`\n${tail || '...'}\n\`\`\``, components: [cancelRow] });
      } catch {}
    };

    const killRef = { current: () => {} };
    cancelCollector = progressMsg.createMessageComponentCollector({
      componentType: ComponentType.Button,
      filter: (i) => i.user.id === userId,
    });
    cancelCollector.on('collect', async (interaction) => {
      killRef.current();
      await interaction.update({ content: '⏹ 취소 요청 중...', components: [] }).catch(() => {});
    });

    let result;
    let activeSessionId = sessionId;
    let sessionStaleRetried = false;
    for (;;) {
      const { promise, kill } = runClaudeCode(fullPrompt, projectDir, onProgress, model, activeSessionId, figma.mcpConfigPath);
      killRef.current = kill;
      runningProcesses.set(userId, () => { killRef.current(); });

      try {
        result = await promise;
        break;
      } catch (err) {
        if (activeSessionId && isStaleClaudeSessionError(err) && !sessionStaleRetried) {
          sessionStaleRetried = true;
          const prev = botThreads.get(threadId) || {};
          botThreads.set(threadId, { ...prev, sessionId: null });
          activeSessionId = null;
          await thread.send(
            'ℹ️ 저장된 대화 세션을 찾을 수 없어 **새 세션**으로 다시 시작합니다. ' +
              '(만료, 다른 PC에서 만든 세션, 또는 로컬 세션 데이터 삭제 등으로 이전 맥락은 이어지지 않습니다.)'
          );
          continue;
        }
        throw err;
      }
    }
    cancelCollector.stop();
    await progressMsg.delete().catch(() => {});

    if (result.cancelled) {
      await thread.send('⏹ 작업이 취소되었습니다.');
      await targetMessage.react('⏹').catch(() => {});
    } else {
      // 세션 ID 저장 → 다음 요청에서 컨텍스트 유지 (mode는 기존 값 보존)
      if (result.sessionId) {
        const prev = botThreads.get(threadId) || {};
        botThreads.set(threadId, { ...prev, projectDir, model, sessionId: result.sessionId, mode: prev.mode || 'dev' });
      }

      const chunks = chunkText(result.text || '(출력 없음)');
      for (const chunk of chunks) await thread.send(chunk);

      updateStats(result);
      await thread.send(`✅ 완료\n\n${formatUsageReport(result)}`);
      await targetMessage.react('✅').catch(() => {});
    }
  } catch (err) {
    cancelCollector?.stop();
    console.error('작업 실패:', err);
    if (progressMsg) await progressMsg.delete().catch(() => {});
    await sendThreadError(thread, err);
    await targetMessage.react('❌').catch(() => {});
  } finally {
    try { await targetMessage.reactions.cache.get('👀')?.users.remove(client.user.id); } catch {}
    runningProcesses.delete(userId);

    // 다음 큐 처리
    dispatchNextQueued(userId);
  }
}

function dispatchNextQueued(userId) {
  const queue = userQueues.get(userId);
  if (!queue?.length) return;
  const next = queue.shift();
  if (queue.length === 0) userQueues.delete(userId);
  setImmediate(() => {
    if (next.mode === 'plan') {
      executePlanner(next.prompt, next.projectDir, next.targetMessage, next.model, next.existingThreadId);
    } else {
      executeInProject(next.prompt, next.projectDir, next.targetMessage, next.isDM, next.model, next.existingThreadId);
    }
  });
}

// ─── executePlanner ──────────────────────────────────────────────────────────
// 기획 모드: Claude에게 코드 수정 없이 계획만 작성시키고, 결과에 승인 버튼을 부착.
// 승인 시 같은 세션 ID로 executeInProject를 호출해 컨텍스트를 이어 구현 단계로 진입.

async function executePlanner(prompt, projectDir, targetMessage, model, existingThreadId = null) {
  const userId = targetMessage.author.id;
  const channel = targetMessage.channel;

  // 큐잉 (이미 다른 작업 실행 중)
  if (runningProcesses.has(userId)) {
    const queue = userQueues.get(userId) || [];
    queue.push({ prompt, projectDir, targetMessage, isDM: false, model, existingThreadId, mode: 'plan' });
    userQueues.set(userId, queue);
    await targetMessage.reply(`⏳ 현재 작업이 진행 중입니다. **${queue.length}번째** 대기열에 추가되었습니다. (기획 모드)`);
    return;
  }
  // TOCTOU 방지: 셋업 await 동안 동일 유저의 후속 요청이 동시 진입하지 않도록 즉시 점유.
  runningProcesses.set(userId, () => {});

  let thread = channel;
  let progressMsg = null;
  let cancelCollector = null;
  let threadId = null;

  try {
    // 스레드 결정 (새로 생성하거나 기존 스레드 재사용)
    if (existingThreadId) {
      try { thread = await client.channels.fetch(existingThreadId); } catch { thread = channel; }
    } else if (channel.type === 0) {
      try {
        thread = await targetMessage.startThread({ name: `📋 기획: ${prompt.slice(0, 70)}`, autoArchiveDuration: 1440 });
      } catch (e) {
        console.error('기획 스레드 생성 실패:', e.message);
      }
    }

    // 봇 스레드 등록 (mode='plan')
    threadId = thread.id;
    if (threadId !== channel.id) {
      const prev = botThreads.get(threadId) || {};
      botThreads.set(threadId, { ...prev, projectDir, model, mode: 'plan' });
    }

    await targetMessage.react('🧠').catch(() => {});

    // 취소 버튼
    const cancelBtn = new ButtonBuilder()
      .setCustomId(`cancel:${userId}`)
      .setLabel('❌ 취소')
      .setStyle(ButtonStyle.Danger);
    const cancelRow = new ActionRowBuilder().addComponents(cancelBtn);

    progressMsg = await thread.send({ content: '🧠 기획 작성 중...', components: [cancelRow] });
    let lastUpdate = 0;

    // 세션 ID (멀티턴 컨텍스트)
    const threadInfo = botThreads.get(threadId) || {};
    const sessionId = threadInfo.sessionId || null;

    // 첨부 — 다운로드 실패는 사용자에게 알린다.
    const attach = await handleMessageAttachments(targetMessage, projectDir).catch((err) => {
      console.error('첨부 처리 실패:', err);
      return { promptNote: '', saved: [], failed: [] };
    });
    if (attach.saved.length > 0) {
      const imgCount = attach.saved.filter((s) => s.isImage).length;
      const otherCount = attach.saved.length - imgCount;
      const parts = [];
      if (imgCount) parts.push(`이미지 ${imgCount}개`);
      if (otherCount) parts.push(`파일 ${otherCount}개`);
      await thread.send(`📎 ${parts.join(', ')} 첨부 확인 — 기획에 반영합니다.`).catch(() => {});
      await targetMessage.react('📎').catch(() => {});
    }
    if (attach.failed.length > 0) {
      const failedList = attach.failed.map((f) => `• ${f.originalName} (${f.reason})`).join('\n');
      await thread.send(`⚠️ 첨부 다운로드 실패:\n${failedList}`).catch(() => {});
    }

    // 이미지에서 표 OCR 추출 — ANTHROPIC_API_KEY 없으면 조용히 skip
    const savedImages = attach.saved.filter((s) => s.isImage);
    if (savedImages.length > 0) {
      const ocrResults = await extractTablesFromImages(
        savedImages.map((s) => s.destPath),
      ).catch(() => []);
      for (const { imagePath, table } of ocrResults) {
        const orig = savedImages.find((s) => s.destPath === imagePath)?.originalName || imagePath;
        const header = `📊 **표 OCR 추출** (${orig}):`;
        await thread.send(`${header}\n${table}`).catch(() => {});
      }
    }

    // 프롬프트 조립: 첫 진입엔 풀 PLANNER_SYSTEM_PROMPT, 멀티턴 수정 요청엔 짧은 reminder만.
    const channelName = targetMessage.channel?.name || thread.parent?.name || '';
    const channelSysPrompt = CHANNEL_SYSTEM_PROMPTS[channelName] || '';
    const plannerHeader = sessionId ? PLANNER_REVISE_REMINDER : PLANNER_SYSTEM_PROMPT;

    // Figma URL 감지 (기획 단계에서도 디자인을 미리 읽어보고 계획 가능)
    const figma = prepareFigmaContext(prompt, userId);
    if (figma.notice) await thread.send(figma.notice).catch(() => {});

    // 첨부 안내를 사용자 프롬프트 **앞에** 두어 Claude가 계획을 짜기 전에 이미지를 먼저 보도록 함.
    const fullPrompt = plannerHeader + channelSysPrompt + figma.addon + attach.promptNote + prompt;

    const onPlannerProgress = async ({ text, toolUses }) => {
      const now = Date.now();
      if (now - lastUpdate < 2000) return;
      lastUpdate = now;
      const tools = toolUses.length > 0 ? `🔧 ${[...new Set(toolUses)].join(', ')}\n\n` : '';
      const tail = text.slice(-1500);
      try {
        await progressMsg.edit({ content: `💭 기획 중...\n${tools}\`\`\`\n${tail || '...'}\n\`\`\``, components: [cancelRow] });
      } catch {}
    };

    const killRef = { current: () => {} };
    cancelCollector = progressMsg.createMessageComponentCollector({
      componentType: ComponentType.Button,
      filter: (i) => i.user.id === userId,
    });
    cancelCollector.on('collect', async (interaction) => {
      killRef.current();
      await interaction.update({ content: '⏹ 취소 요청 중...', components: [] }).catch(() => {});
    });

    let result;
    let activeSessionId = sessionId;
    let sessionStaleRetried = false;
    for (;;) {
      const { promise, kill } = runClaudeCode(fullPrompt, projectDir, onPlannerProgress, model, activeSessionId, figma.mcpConfigPath);
      killRef.current = kill;
      runningProcesses.set(userId, () => { killRef.current(); });

      try {
        result = await promise;
        break;
      } catch (err) {
        if (activeSessionId && isStaleClaudeSessionError(err) && !sessionStaleRetried) {
          sessionStaleRetried = true;
          const prev = botThreads.get(threadId) || {};
          botThreads.set(threadId, { ...prev, sessionId: null });
          activeSessionId = null;
          await thread.send(
            'ℹ️ 저장된 대화 세션을 찾을 수 없어 **새 세션**으로 다시 시작합니다. ' +
              '(기획 멀티턴 맥락은 이어지지 않을 수 있습니다.)'
          );
          continue;
        }
        throw err;
      }
    }
    cancelCollector.stop();
    await progressMsg.delete().catch(() => {});

    if (result.cancelled) {
      await thread.send('⏹ 기획이 취소되었습니다.');
      await targetMessage.react('⏹').catch(() => {});
      botThreads.delete(threadId);
      return;
    }

    // 세션 ID 갱신 (mode 유지)
    if (result.sessionId) {
      const prev = botThreads.get(threadId) || {};
      botThreads.set(threadId, { ...prev, projectDir, model, mode: 'plan', sessionId: result.sessionId });
    }

    // 기획 결과 출력
    const planText = result.text || '(기획 출력 없음)';
    for (const chunk of chunkText(planText)) await thread.send(chunk);

    updateStats(result);

    // 승인 / 수정 / 거절 버튼
    const approveBtn = new ButtonBuilder()
      .setCustomId(`plan_approve:${userId}`)
      .setLabel('✅ 승인 - 개발 시작')
      .setStyle(ButtonStyle.Success);
    const reviseBtn = new ButtonBuilder()
      .setCustomId(`plan_revise:${userId}`)
      .setLabel('✏️ 수정 요청')
      .setStyle(ButtonStyle.Primary);
    const rejectBtn = new ButtonBuilder()
      .setCustomId(`plan_reject:${userId}`)
      .setLabel('❌ 거절')
      .setStyle(ButtonStyle.Secondary);
    const approvalRow = new ActionRowBuilder().addComponents(approveBtn, reviseBtn, rejectBtn);

    const approvalMsg = await thread.send({
      content:
        `📋 **위 계획을 검토해주세요.**\n` +
        `• **승인** → 같은 세션 컨텍스트로 바로 구현 시작\n` +
        `• **수정 요청** → 이 스레드에 피드백을 적으면 같은 세션으로 계획을 다시 작성\n` +
        `• **거절** → 기획 종료\n\n` +
        formatUsageReport(result),
      components: [approvalRow],
    });

    await targetMessage.react('✅').catch(() => {});

    const approvalCollector = approvalMsg.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: 30 * 60 * 1000, // 30분 후 만료
      filter: (i) => i.user.id === userId,
    });

    approvalCollector.on('collect', async (interaction) => {
      const action = interaction.customId.split(':')[0];

      if (action === 'plan_approve') {
        approvalCollector.stop('approved');
        await interaction.update({
          content: '✅ **승인됨** — 위 계획대로 개발을 시작합니다. (같은 세션 컨텍스트 유지)',
          components: [],
        });
        // mode를 dev로 전환해 멀티턴이 일반 모드로 흐르게 함
        const prev = botThreads.get(threadId) || {};
        botThreads.set(threadId, { ...prev, mode: 'dev' });
        const implPrompt =
          '위에서 너가 제안한 계획대로 구현을 진행해줘. 변경 사항을 모두 적용하고, ' +
          '필요하면 테스트 코드도 작성해줘. 진행 중 막히는 부분이 있으면 짧게 알려줘.';
        await executeInProject(implPrompt, projectDir, targetMessage, false, model, threadId);
      } else if (action === 'plan_reject') {
        approvalCollector.stop('rejected');
        await interaction.update({
          content: '❌ **거절됨** — 기획이 종료되었습니다. 새로 시작하려면 `/기획 <요청>`을 보내주세요.',
          components: [],
        });
        botThreads.delete(threadId);
      } else if (action === 'plan_revise') {
        approvalCollector.stop('revise');
        await interaction.update({
          content:
            '✏️ **수정 요청 모드** — 이 스레드에 어떻게 수정/보강할지 적어주세요.\n' +
            '같은 세션 컨텍스트로 계획을 다시 작성합니다.',
          components: [],
        });
        // mode는 'plan' 유지 → 멀티턴 핸들러에서 다음 메시지가 자동으로 executePlanner로 라우팅됨
      }
    });

    approvalCollector.on('end', (_, reason) => {
      if (reason === 'time') {
        approvalMsg.edit({
          content: '⏰ **승인 대기 시간 초과** — 다시 시작하려면 `/기획 <요청>`을 보내주세요.',
          components: [],
        }).catch(() => {});
      }
    });
  } catch (err) {
    cancelCollector?.stop();
    console.error('기획 실패:', err);
    if (progressMsg) await progressMsg.delete().catch(() => {});
    await sendThreadError(thread, err);
    await targetMessage.react('❌').catch(() => {});
  } finally {
    try { await targetMessage.reactions.cache.get('🧠')?.users.remove(client.user.id); } catch {}
    runningProcesses.delete(userId);
    dispatchNextQueued(userId);
  }
}

// ─── 핸들러 1: 봇 스레드 내 멀티턴 메시지 ───────────────────────────────────
// 봇이 만든 스레드 안에서 멘션 없이 보내도 대화가 이어집니다.
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const threadId = message.channel.id;
  if (!botThreads.has(threadId)) return;

  const isMentioned = message.mentions.users.has(client.user.id);
  const rawText = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!rawText && !message.attachments?.size) return;

  // 시스템 명령어는 여기서 처리하지 않음 (아래 핸들러에서 처리)
  if (isMentioned && (rawText.startsWith('/') || ['usage', '사용량'].includes(rawText.toLowerCase()))) return;

  const threadInfo = botThreads.get(threadId);
  if (threadInfo.mode === 'plan') {
    await executePlanner(rawText, threadInfo.projectDir, message, threadInfo.model, threadId);
  } else {
    await executeInProject(rawText, threadInfo.projectDir, message, false, threadInfo.model, threadId);
  }
});

// ─── 핸들러 2: /delete 확인 응답 ────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const userId = message.author.id;
  if (!pendingDeleteConfirm.has(userId)) return;
  const state = pendingDeleteConfirm.get(userId);
  if (message.channel.id !== state.channelId) return;

  pendingDeleteConfirm.delete(userId);
  const answer = message.content.trim().toLowerCase();
  if (answer !== '확인' && answer !== 'yes' && answer !== 'y') {
    await message.reply('취소되었습니다.');
    return;
  }

  try {
    fs.rmSync(state.projectDir, { recursive: true, force: true });
    await message.reply(`🗑 **${state.projectName}** 프로젝트가 삭제되었습니다.`);
  } catch (e) {
    await message.reply(`❌ 삭제 실패: ${e.message}`);
  }
});

// ─── 핸들러 3: 새 프로젝트 이름 입력 ────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const userId = message.author.id;
  if (!pendingNewProject.has(userId)) return;
  const state = pendingNewProject.get(userId);
  if (message.channel.id !== state.channelId) return;

  pendingNewProject.delete(userId);
  const projectName = message.content.trim();
  if (!projectName || /[/\\.]/.test(projectName)) {
    await message.reply('❌ 유효하지 않은 프로젝트 이름입니다.');
    return;
  }

  const codeDir = path.join(process.env.WORK_DIR, 'code');
  const newProjectDir = path.join(codeDir, projectName);
  try {
    fs.mkdirSync(newProjectDir, { recursive: true });
  } catch (e) {
    await message.reply(`❌ 폴더 생성 실패: ${e.message}`);
    return;
  }

  if (state.mode === 'plan') {
    await message.reply(`📁 프로젝트 **${projectName}** 생성 완료! 기획자가 계획을 작성합니다.`);
    await executePlanner(state.prompt, newProjectDir, state.originalMessage, CHANNEL_MODELS['코딩']);
  } else {
    await message.reply(`📁 프로젝트 **${projectName}** 생성 완료! 작업을 시작합니다.`);
    await executeInProject(state.prompt, newProjectDir, state.originalMessage, false, CHANNEL_MODELS['코딩']);
  }
});

// ─── 핸들러 4: 메인 ──────────────────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const isMentioned = message.mentions.users.has(client.user.id);
  const isDM = !message.guild;
  if (!isMentioned && !isDM) return;

  // 봇 스레드 멀티턴은 핸들러 1에서 처리 (중복 방지)
  if (botThreads.has(message.channel.id) && !isMentioned) return;

  // 대기 중 상태는 위 핸들러에서 처리
  const userId = message.author.id;
  if (pendingNewProject.has(userId) && !isDM) return;
  if (pendingDeleteConfirm.has(userId)) return;

  const rawText = message.content.replace(/<@!?\d+>/g, '').trim();
  const prompt = rawText;
  const lower = rawText.toLowerCase();

  // ── /usage ──
  if (!rawText || lower === 'usage' || lower === '사용량' || lower === '/usage') {
    if (!rawText) {
      await message.reply('💬 무엇을 도와드릴까요? 요청 내용을 함께 적어주세요.\n예) `@봇 로그인 버그 수정해줘`');
      return;
    }
    const uptime = formatDuration(Date.now() - stats.startedAt);
    await message.reply(
      `📊 **봇 사용량 통계**\n\n` +
      `⏱ 실행 시간: ${uptime}\n` +
      `🔢 요청 수: ${stats.totalRequests}회\n` +
      `📥 입력 토큰: ${formatNumber(stats.totalInputTokens)}\n` +
      `📤 출력 토큰: ${formatNumber(stats.totalOutputTokens)}\n` +
      `💾 캐시 읽기: ${formatNumber(stats.totalCacheReadTokens)}\n` +
      `💰 누적 비용: $${stats.totalCostUsd.toFixed(4)}`
    );
    return;
  }

  const channelName = message.channel.name || '';
  const codeDir = path.join(process.env.WORK_DIR, 'code');

  // /기획 명령은 코딩 채널에서만 동작
  if (parsePlannerCommand(rawText).mode === 'plan' && (isDM || channelName !== '코딩')) {
    await message.reply('`/기획` (또는 `/plan`) 명령은 **코딩 채널**에서만 동작합니다. 코딩 채널에서 `@봇 /기획 <요청>`을 보내주세요.');
    return;
  }

  // ── 프로젝트 관리 명령어 (/projects, /delete, /rename) ──
  if (lower === '/projects') {
    const projects = getProjectDirs(codeDir);
    const lines = [`• \`🤖 봇 소스\` (${BOT_DIR})`];
    lines.push(...projects.map(p => `• \`${p}\``));
    await message.reply(`📂 **프로젝트 목록** (${lines.length}개)\n\n` + lines.join('\n'));
    return;
  }

  if (lower.startsWith('/delete ')) {
    const projectName = rawText.slice('/delete '.length).trim();
    const projectDir = path.join(codeDir, projectName);
    if (!fs.existsSync(projectDir)) {
      await message.reply(`❌ 프로젝트 \`${projectName}\` 를 찾을 수 없습니다.`);
      return;
    }
    pendingDeleteConfirm.set(userId, { projectName, projectDir, channelId: message.channel.id });
    await message.reply(
      `⚠️ **정말로 \`${projectName}\` 프로젝트를 삭제할까요?**\n` +
      `폴더와 내부 파일이 모두 삭제됩니다.\n\n` +
      `삭제하려면 \`확인\` 을 입력하세요. 취소하려면 다른 내용을 입력하세요.`
    );
    return;
  }

  if (lower.startsWith('/rename ')) {
    const parts = rawText.slice('/rename '.length).trim().split(/\s+/);
    if (parts.length < 2) {
      await message.reply('사용법: `/rename 기존이름 새이름`');
      return;
    }
    const [oldName, newName] = parts;
    const oldDir = path.join(codeDir, oldName);
    const newDir = path.join(codeDir, newName);
    if (!fs.existsSync(oldDir)) {
      await message.reply(`❌ 프로젝트 \`${oldName}\` 를 찾을 수 없습니다.`);
      return;
    }
    if (fs.existsSync(newDir)) {
      await message.reply(`❌ \`${newName}\` 이름이 이미 존재합니다.`);
      return;
    }
    try {
      fs.renameSync(oldDir, newDir);
      await message.reply(`✏️ \`${oldName}\` → \`${newName}\` 이름 변경 완료.`);
    } catch (e) {
      await message.reply(`❌ 이름 변경 실패: ${e.message}`);
    }
    return;
  }

  // ── 코딩 채널: 프로젝트 선택 UI ──
  if (!isDM && channelName === '코딩') {
    const { mode: cmdMode, prompt: parsedPrompt } = parsePlannerCommand(rawText);
    const planMode = cmdMode === 'plan';
    if (planMode && !parsedPrompt) {
      await message.reply(
        '사용법: `@봇 /기획 <요청 내용>` 또는 `@봇 /plan <요청 내용>`\n' +
        '기획자가 먼저 계획을 제안하고, 승인 버튼을 누르면 개발이 시작됩니다.'
      );
      return;
    }
    const effectivePrompt = parsedPrompt;

    if (runningProcesses.has(userId)) {
      await message.reply(`⏳ 현재 작업이 진행 중입니다. 프로젝트를 먼저 선택해주세요.`);
    }

    const projects = getProjectDirs(codeDir);
    const options = [{ label: '🤖 봇 소스', value: 'bot_source' }];
    options.push(...projects.map(name => ({ label: `📁 ${name}`, value: `project:${name}` })));
    options.push({ label: '✨ 새 프로젝트 만들기', value: 'new_project' });

    const selectMenu = new StringSelectMenuBuilder()
      .setCustomId(`project_select:${userId}`)
      .setPlaceholder(planMode ? '🧠 기획할 프로젝트를 선택하세요' : '프로젝트를 선택하세요')
      .addOptions(options);

    const row = new ActionRowBuilder().addComponents(selectMenu);
    const promptPreview = effectivePrompt.length > 60 ? effectivePrompt.slice(0, 60) + '...' : effectivePrompt;
    const modeBadge = planMode ? '🧠 **기획 모드** — 계획만 받고 승인 후 개발 시작\n' : '';
    const selectorMsg = await message.reply({
      content: `📋 **프로젝트 선택**\n${modeBadge}요청: \`${promptPreview}\`\n\n작업할 프로젝트를 선택해주세요:`,
      components: [row],
    });

    pendingProjectSelect.set(userId, { prompt: effectivePrompt, message, mode: cmdMode });

    const dispatch = (p, dir, msg) => planMode
      ? executePlanner(p, dir, msg, CHANNEL_MODELS['코딩'])
      : executeInProject(p, dir, msg, false, CHANNEL_MODELS['코딩']);

    const collector = selectorMsg.createMessageComponentCollector({
      componentType: ComponentType.StringSelect,
      time: 60_000,
      filter: (i) => i.user.id === userId,
    });

    collector.on('collect', async (interaction) => {
      collector.stop();
      const selected = interaction.values[0];

      if (selected === 'new_project') {
        pendingProjectSelect.delete(userId);
        pendingNewProject.set(userId, {
          prompt: effectivePrompt,
          channelId: message.channel.id,
          originalMessage: message,
          mode: cmdMode,
        });
        await interaction.update({
          content: planMode
            ? '✨ **새 프로젝트 이름을 입력해주세요.**\n프로젝트 생성 후 기획자가 계획을 제안합니다.'
            : '✨ **새 프로젝트 이름을 입력해주세요.**\n요청은 프로젝트 생성 후 바로 실행됩니다.',
          components: [],
        });
      } else if (selected === 'bot_source') {
        pendingProjectSelect.delete(userId);
        const label = planMode ? '🧠 **봇 소스**에 대한 기획을 시작합니다.' : '✅ **봇 소스** 프로젝트에서 작업을 시작합니다.';
        await interaction.update({ content: label, components: [] });
        await dispatch(effectivePrompt, BOT_DIR, message);
      } else {
        const projectName = selected.replace('project:', '');
        const projectDir = path.join(codeDir, projectName);
        pendingProjectSelect.delete(userId);
        const label = planMode
          ? `🧠 **${projectName}**에 대한 기획을 시작합니다.`
          : `✅ **${projectName}** 프로젝트에서 작업을 시작합니다.`;
        await interaction.update({ content: label, components: [] });
        await dispatch(effectivePrompt, projectDir, message);
      }
    });

    collector.on('end', (_, reason) => {
      if (reason === 'time' && pendingProjectSelect.has(userId)) {
        pendingProjectSelect.delete(userId);
        selectorMsg.edit({ content: '⏰ 프로젝트 선택 시간이 초과되었습니다.', components: [] }).catch(() => {});
      }
    });

    return;
  }

  // ── 그 외 채널 / DM ──
  const cwd = CHANNEL_DIRS[channelName] || process.env.WORK_DIR;
  const model = CHANNEL_MODELS[channelName];
  await executeInProject(prompt, cwd, message, isDM, model);
});

// ─── 봇 준비 ─────────────────────────────────────────────────────────────────
client.once(Events.ClientReady, (c) => {
  console.log(`✅ ${c.user.tag} 준비 완료`);
  console.log(`📂 작업 디렉토리: ${process.env.WORK_DIR}`);
  console.log(`📋 채널 매핑:`, CHANNEL_DIRS);
  console.log(`🤖 채널별 모델:`, CHANNEL_MODELS);
});

client.on('error', (e) => console.error('Discord 클라이언트 오류:', e));

client.login(process.env.DISCORD_TOKEN);
