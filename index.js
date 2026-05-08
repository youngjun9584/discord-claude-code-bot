import 'dotenv/config';
import { Client, GatewayIntentBits, Partials, Events } from 'discord.js';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

// 채널명 → 작업 디렉토리 매핑
const CHANNEL_DIRS = {
  '생각정리': path.join(process.env.WORK_DIR, 'notion'),
  '코딩': path.join(process.env.WORK_DIR, 'code'),
};

// 동시 실행 방지 (사용자별)
const running = new Set();

/**
 * Claude Code CLI를 실행하고 stream-json 출력을 파싱
 */

function runClaudeCode(prompt, cwd, onProgress) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(cwd)) {
        return reject(new Error(`작업 디렉토리 없음: ${cwd}`));
      }

      const proc = spawn('claude', [
        '-p',
        '--permission-mode', 'bypassPermissions',
        '--output-format', 'stream-json',
        '--verbose',
      ], {
        cwd,
        shell: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ANTHROPIC_API_KEY: '' },
      });

      // UTF-8 인코딩 강제 (한글 깨짐 방지)
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');

      // prompt를 stdin으로 전달 후 즉시 닫기
      proc.stdin.write(prompt, 'utf8');
      proc.stdin.end();

      let stdoutBuf = '';
      let fullText = '';
      let toolUses = [];
      let usage = null;
      let costUsd = 0;
      let rateLimit = null;
      let model = null;
      let durationMs = 0;
      let numTurns = 0;

      const tryParse = (line) => {
        if (!line.trim()) return;
        try {
          const msg = JSON.parse(line);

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
            if (msg.result && !fullText) fullText = msg.result;
            usage = msg.usage || null;
            costUsd = msg.total_cost_usd || 0;
            durationMs = msg.duration_ms || 0;
            numTurns = msg.num_turns || 0;
            if (msg.modelUsage) {
              model = Object.keys(msg.modelUsage)[0] || null;
            }
          } else if (msg.type === 'rate_limit_event') {
            rateLimit = msg.rate_limit_info || null;
          }
        } catch (e) {
          // 파싱 실패 무시
        }
      };

      proc.stdout.on('data', (data) => {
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
        if (code === 0) {
          resolve({
            text: fullText,
            toolUses,
            usage,
            costUsd,
            rateLimit,
            model,
            durationMs,
            numTurns,
          });
        } else {
          reject(new Error(`Claude 종료 코드 ${code}: ${stderr.slice(-500)}`));
        }
      });

      proc.on('error', reject);
    });
  }


// 봇 시작 후 누적 통계
const stats = {
  totalRequests: 0,
  totalCostUsd: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheReadTokens: 0,
  totalCacheCreationTokens: 0,
  startedAt: Date.now(),
};

function formatNumber(n) {
  return (n || 0).toLocaleString('ko-KR');
}

function formatDuration(ms) {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  const s = sec % 60;
  return `${min}분 ${s}초`;
}

function formatResetTime(resetsAt) {
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  const date = new Date(ms);
  const now = Date.now();
  const remainMs = ms - now;

  if (remainMs <= 0) return '곧 갱신';

  const remainMin = Math.floor(remainMs / 1000 / 60);
  const h = Math.floor(remainMin / 60);
  const m = remainMin % 60;
  const remainStr = h > 0 ? `${h}시간 ${m}분 후` : `${m}분 후`;

  const timeStr = date.toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  return `${remainStr} (${timeStr})`;
}

function formatUsageReport(result) {
  const lines = [];

  if (result.model) {
    lines.push(`🤖 **모델**: \`${result.model}\``);
  }

  if (result.usage) {
    const u = result.usage;
    const totalIn =
      (u.input_tokens || 0) +
      (u.cache_creation_input_tokens || 0) +
      (u.cache_read_input_tokens || 0);
    lines.push(
      `📊 **이번 요청**: 입력 ${formatNumber(totalIn)} / 출력 ${formatNumber(
        u.output_tokens
      )} 토큰` +
        (u.cache_read_input_tokens
          ? ` (캐시 ${formatNumber(u.cache_read_input_tokens)})`
          : '')
    );
  }

  if (result.costUsd != null) {
    lines.push(
      `💰 **비용**: $${Number(result.costUsd).toFixed(4)} (구독제는 청구 X, 참고용)`
    );
  }

  if (result.durationMs != null && result.durationMs > 0) {
    lines.push(
      `⏱ **소요**: ${formatDuration(result.durationMs)} / ${result.numTurns ?? 0}턴`
    );
  }

  if (result.rateLimit) {
    const r = result.rateLimit;
    const status =
      r.status === 'allowed'
        ? '✅ 정상'
        : r.status === 'allowed_warning'
        ? '⚠️ 한도 임박'
        : '🚫 초과';
    const resetStr = r.resetsAt ? formatResetTime(r.resetsAt) : '?';
    lines.push(`🪙 **5시간 한도**: ${status} (리셋: ${resetStr})`);
  }

  lines.push(
    `📈 **누적(봇 시작 이후)**: ${stats.totalRequests}회 요청 / 출력 ${formatNumber(
      stats.totalOutputTokens
    )} 토큰 / $${stats.totalCostUsd.toFixed(4)}`
  );

  return lines.join('\n');
}

function updateStats(result) {
  stats.totalRequests += 1;
  stats.totalCostUsd += result.costUsd || 0;
  if (result.usage) {
    stats.totalInputTokens += result.usage.input_tokens || 0;
    stats.totalOutputTokens += result.usage.output_tokens || 0;
    stats.totalCacheReadTokens += result.usage.cache_read_input_tokens || 0;
    stats.totalCacheCreationTokens +=
      result.usage.cache_creation_input_tokens || 0;
  }
}

/**
 * 긴 텍스트를 Discord 메시지 한도(2000자)로 분할
 */
function chunkText(text, size = 1900) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

// 사용량 조회 명령어 (Claude 호출 없이 즉답)
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const isMentioned = message.mentions.users.has(client.user.id);
  const isDM = !message.guild;
  if (!isMentioned && !isDM) return;

  const text = message.content.replace(/<@!?\d+>/g, '').trim().toLowerCase();
  if (text === 'usage' || text === '사용량' || text === '/usage') {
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
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.content.trim()) return;

  const isMentioned = message.mentions.users.has(client.user.id);
  const isDM = !message.guild;
  if (!isMentioned && !isDM) return;

  const userId = message.author.id;
  if (running.has(userId)) {
    await message.reply('⏳ 이전 작업 처리 중입니다. 잠시 후 다시 시도해주세요.');
    return;
  }

  const prompt = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!prompt) {
    await message.reply('💬 무엇을 도와드릴까요?');
    return;
  }

  // 사용량 조회 명령어는 위 핸들러가 처리 — Claude 실행 스킵
  const lowered = prompt.toLowerCase();
  if (lowered === 'usage' || lowered === '사용량' || lowered === '/usage') {
    return;
  }

  // 채널명으로 작업 디렉토리 결정
  const channelName = message.channel.name || 'default';
  const cwd = CHANNEL_DIRS[channelName] || process.env.WORK_DIR;

  // 스레드 만들기 (DM에서는 스킵)
  let thread = message.channel;
  if (!isDM && message.channel.type === 0) {
    try {
      thread = await message.startThread({
        name: prompt.slice(0, 80),
        autoArchiveDuration: 1440, // 24시간
      });
    } catch (e) {
      console.error('스레드 생성 실패, 채널에서 진행:', e.message);
    }
  }

  await message.react('👀').catch(() => {});
  running.add(userId);

  const startTime = Date.now();
  let progressMsg = await thread.send('🤔 작업 시작...');
  let lastUpdate = 0;

  try {
    const result = await runClaudeCode(prompt, cwd, async ({ text, toolUses }) => {
      const now = Date.now();
      if (now - lastUpdate < 2000) return; // 2초마다 업데이트
      lastUpdate = now;

      const tools = toolUses.length > 0
        ? `🔧 사용 도구: ${[...new Set(toolUses)].join(', ')}\n\n`
        : '';
      const tail = text.slice(-1500);
      try {
        await progressMsg.edit(`💭 작업 중...\n${tools}\`\`\`\n${tail || '...'}\n\`\`\``);
      } catch (e) {
        // 메시지 편집 실패는 무시
      }
    });

    await progressMsg.delete().catch(() => {});

    // 최종 결과 분할 전송
    const finalText = result.text || '(출력 없음)';
    const chunks = chunkText(finalText);
    for (const chunk of chunks) {
      await thread.send(chunk);
    }

    // 누적 통계 업데이트
    updateStats(result);

    // 사용량 리포트
    const report = formatUsageReport(result);
    await thread.send(`✅ 완료\n\n${report}`);

    await message.react('✅').catch(() => {});
  } catch (err) {
    console.error('작업 실패:', err);
    await thread.send(`❌ 오류: \`\`\`\n${err.message}\n\`\`\``);
    await message.react('❌').catch(() => {});
  } finally {
    try {
      await message.reactions.cache.get('👀')?.users.remove(client.user.id);
    } catch (e) {}
    running.delete(userId);
  }
});

client.once(Events.ClientReady, (c) => {
  console.log(`✅ ${c.user.tag} 준비 완료`);
  console.log(`📂 작업 디렉토리: ${process.env.WORK_DIR}`);
  console.log(`📋 채널 매핑:`, CHANNEL_DIRS);
});

client.on('error', (e) => console.error('Discord 클라이언트 오류:', e));

client.login(process.env.DISCORD_TOKEN);