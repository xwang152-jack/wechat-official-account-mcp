/**
 * SSE 传输自检
 *
 *   npm run build && node scripts/verify-sse-transport.mjs
 *
 * 校验已废弃但保留的 SSE 模式不再裸奔：
 *  1. /sse 无 token / 错误 token → 401
 *  2. 正确 token 可建立事件流
 *  3. /messages 缺少 sessionId → 400（路由存在，消息可达）
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 3997;
const TOKEN = 'verify-sse-token-0123456789';
const BASE = `http://127.0.0.1:${PORT}`;

// 用临时库跑：真实凭据存在 cwd/data/wechat-mcp.db，假 appId 会把它们覆盖掉
const dbPath = path.join(os.tmpdir(), `wechat-mcp-verify-sse-${process.pid}.db`);

const proc = spawn('node', [path.join(root, 'dist/src/cli.js'), 'mcp',
  '-a', 'wx1234567890abcdef',
  '-s', '0123456789abcdef0123456789abcdef',
  '-m', 'sse', '-p', String(PORT),
], {
  env: {
    ...process.env,
    MCP_HTTP_TOKEN: TOKEN,
    CORS_ORIGIN: 'https://claude.ai',
    DB_PATH: dbPath,
    WECHAT_MCP_SECRET_KEY: 'verify-only-key',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
proc.stdout.on('data', (d) => { serverLog += d; });
proc.stderr.on('data', (d) => { serverLog += d; });

try {
  // 无 token 的 /sse 正好可用作就绪探测
  let noToken;
  for (let i = 0; i < 40; i++) {
    try {
      noToken = await fetch(`${BASE}/sse`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  assert.equal(noToken?.status, 401, '/sse 无 token 应为 401');
  console.log('✓ /sse 无 token → 401');

  const badToken = await fetch(`${BASE}/sse`, { headers: { Authorization: 'Bearer wrong-token' } });
  assert.equal(badToken.status, 401, '/sse 错误 token 应为 401');
  console.log('✓ /sse 错误 token → 401');

  const forbidden = await fetch(`${BASE}/sse`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://unlisted.example' },
    signal: AbortSignal.timeout(2000),
  });
  await forbidden.body?.cancel();
  assert.equal(forbidden.status, 403);
  const malformed = await fetch(`${BASE}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 401, 'SSE 应先鉴权，再解析请求体');
  const authorizedMalformed = await fetch(`${BASE}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(authorizedMalformed.status, 400);
  assert.deepEqual(await authorizedMalformed.json(), { error: 'Invalid request body' });
  console.log('✓ SSE 拒绝白名单外来源并在解析消息前验证令牌');

  const ok = await fetch(`${BASE}/sse`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://claude.ai' },
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(ok.status, 200, '/sse 正确 token 应建立事件流');
  assert.match(ok.headers.get('content-type') || '', /text\/event-stream/);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://claude.ai');
  console.log('✓ /sse 正确 token → 事件流');

  const reader = ok.body.pipeThrough(new TextDecoderStream()).getReader();
  let events = '';
  const readUntil = async (pattern) => {
    while (!pattern.test(events)) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'SSE 事件流提前关闭');
      events += value;
    }
  };
  await readUntil(/event: endpoint\ndata: [^\n]+\n/);
  const endpoint = events.match(/event: endpoint\ndata: ([^\n]+)\n/)[1];
  const deniedMessage = await fetch(new URL(endpoint, BASE), {
    method: 'POST',
    headers: { Origin: 'https://unlisted.example', Authorization: `Bearer ${TOKEN}` },
    body: '{',
  });
  assert.equal(deniedMessage.status, 403);
  const initialize = await fetch(new URL(endpoint, BASE), {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' } },
    }),
  });
  assert.equal(initialize.status, 202);
  await readUntil(/WeChat Official Account MCP Server/);
  console.log('✓ SSE 会话可接收 /messages 请求并返回协议响应');

  const msgNoToken = await fetch(`${BASE}/messages?sessionId=x`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  assert.equal(msgNoToken.status, 401, '/messages 无 token 应为 401');

  const msg = await fetch(`${BASE}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  assert.equal(msg.status, 400, '/messages 缺少 sessionId 应为 400');
  console.log('✓ /messages 无 token → 401；缺 sessionId → 400');

  const exited = once(proc, 'exit', { signal: AbortSignal.timeout(7000) });
  proc.kill();
  const [code] = await exited;
  assert.equal(code, 0, '服务应主动关闭 SSE 流再退出');
  console.log('✓ SSE 有活动会话时可以优雅退出');

  console.log('\nSSE 传输检查全部通过。');
} catch (err) {
  console.error('\n服务端日志：\n' + serverLog.slice(-800));
  throw err;
} finally {
  proc.kill();
  fs.rmSync(dbPath, { force: true });
}
