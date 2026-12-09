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

  const ac = new AbortController();
  const ok = await fetch(`${BASE}/sse`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: ac.signal,
  });
  assert.equal(ok.status, 200, '/sse 正确 token 应建立事件流');
  assert.match(ok.headers.get('content-type') || '', /text\/event-stream/);
  ac.abort();
  console.log('✓ /sse 正确 token → 事件流');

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

  console.log('\nSSE 传输检查全部通过。');
} catch (err) {
  console.error('\n服务端日志：\n' + serverLog.slice(-800));
  throw err;
} finally {
  proc.kill();
  fs.rmSync(dbPath, { force: true });
}
