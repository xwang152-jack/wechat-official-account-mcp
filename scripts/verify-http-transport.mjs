/**
 * Streamable HTTP 传输自检
 *
 *   npm run build && node scripts/verify-http-transport.mjs
 *
 * 校验鉴权边界——这是暴露到公网后唯一挡住未授权调用的东西：
 *  1. /healthz 不鉴权可访问
 *  2. 无 token / 错误 token 的 /mcp 请求被拒
 *  3. 正确 token 可完成完整 MCP 握手，并拿到工具列表
 *  4. 无状态模式下 GET /mcp 返回 405
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 3998;
const TOKEN = 'verify-token-0123456789abcdef';
const BASE = `http://127.0.0.1:${PORT}`;

// 用临时库跑：真实凭据存在 cwd/data/wechat-mcp.db，假 appId 会把它们覆盖掉
const dbPath = path.join(os.tmpdir(), `wechat-mcp-verify-${process.pid}.db`);

const proc = spawn('node', [path.join(root, 'dist/src/cli.js'), 'mcp',
  '-a', 'wx1234567890abcdef',
  '-s', '0123456789abcdef0123456789abcdef',
  '-m', 'http', '-p', String(PORT), '--host', '127.0.0.1',
], {
  env: {
    ...process.env,
    MCP_HTTP_TOKEN: TOKEN,
    LOG_LEVEL: 'INFO',
    CORS_ORIGIN: 'https://claude.ai',
    DB_PATH: dbPath,
    WECHAT_MCP_SECRET_KEY: 'verify-only-key',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
proc.stdout.on('data', (d) => { serverLog += d; });
proc.stderr.on('data', (d) => { serverLog += d; });

let anonLog = '';
let anonProc;
let anonDbPath;

const post = (body, token, origin) => fetch(`${BASE}/mcp`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(origin ? { Origin: origin } : {}),
  },
  body: JSON.stringify(body),
});

const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });

try {
  // 等待监听
  for (let i = 0; i < 40; i++) {
    try {
      const h = await fetch(`${BASE}/healthz`);
      if (h.ok) break;
    } catch { /* 尚未就绪 */ }
    await new Promise((r) => setTimeout(r, 150));
  }

  const health = await fetch(`${BASE}/healthz`);
  assert.equal(health.status, 200, '/healthz 应免鉴权返回 200');
  console.log('✓ /healthz 免鉴权可访问');

  const noToken = await post(rpc(1, 'initialize'));
  assert.equal(noToken.status, 401, '无 token 的 /mcp 请求应被拒绝');
  console.log('✓ 无 token → 401');

  const noTokenUpload = await fetch(`${BASE}/upload?filename=x.jpg&type=image`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: Buffer.from([0xff, 0xd8, 0xff]),
  });
  assert.equal(noTokenUpload.status, 401, '/upload 无 token 应为 401');
  console.log('✓ /upload 无 token → 401');

  const badToken = await post(rpc(1, 'initialize'), 'wrong-token');
  assert.equal(badToken.status, 401, '错误 token 的 /mcp 请求应被拒绝');
  console.log('✓ 错误 token → 401');

  const ok = await post(rpc(1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' },
  }), TOKEN);
  assert.equal(ok.status, 200, '正确 token 应握手成功');
  const text = await ok.text();
  assert.match(text, /WeChat Official Account MCP Server/, '握手响应未包含 serverInfo');
  assert.match(text, /instructions/, '握手响应未包含 instructions');
  console.log('✓ 正确 token → 握手成功并返回 instructions');

  const allowed = await post(rpc(2, 'tools/list'), TOKEN, 'https://claude.ai');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://claude.ai');
  assert.match(await allowed.text(), /wechat_content_read/);

  const forbidden = await post(rpc(3, 'tools/list'), TOKEN, 'https://unlisted.example');
  assert.equal(forbidden.status, 403);
  const forbiddenUpload = await fetch(`${BASE}/upload?filename=x.jpg&type=image`, {
    method: 'POST',
    headers: { Origin: 'https://unlisted.example', Authorization: `Bearer ${TOKEN}` },
    body: 'invalid body',
  });
  assert.equal(forbiddenUpload.status, 403);
  console.log('✓ HTTP 拒绝白名单外来源，允许白名单来源');

  for (const [name, args] of [
    ['wechat_media_write', { action: 'upload', type: 'image', filePath: dbPath }],
    ['wechat_media_write', { action: 'add', type: 'image', filePath: dbPath }],
    ['execute_write_action', { action_id: 'wechat_upload_img', params: { filePath: dbPath } }],
  ]) {
    const response = await post(rpc(4, 'tools/call', { name, arguments: args }), TOKEN);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /filePath is disabled over HTTP and SSE/);
  }
  console.log('✓ HTTP 工具限制服务器本地文件访问');

  const getResp = await fetch(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(getResp.status, 405, '无状态模式下 GET /mcp 应为 405');
  console.log('✓ GET /mcp → 405（无状态模式）');

  // body-parser 错误必须回 JSON，不能落到 Express 默认的 HTML 堆栈页
  const big = Buffer.alloc(11 * 1024 * 1024, 1);
  const bigResp = await fetch(`${BASE}/upload?filename=x.jpg&type=image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'image/jpeg' },
    body: big,
  });
  assert.equal(bigResp.status, 413, '/upload 超过 10MB 应为 413');
  assert.equal((await bigResp.json()).error.code, -32000, '413 响应体应为 JSON');
  console.log('✓ /upload 超过 10MB → JSON 413');

  const badCharset = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json; charset=foo' },
    body: '{}',
  });
  assert.equal(badCharset.status, 400, '不支持的 charset 应为 400');
  assert.match(await badCharset.text(), /Parse error/, '400 响应体应为 JSON-RPC 错误');
  console.log('✓ 不支持 charset → JSON 400');

  // 凭据层必须全进程共享：每请求新建会让并发 token 刷新互相失效
  const authInitCount = (serverLog.match(/AuthManager initialized/g) || []).length;
  assert.equal(authInitCount, 1, `AuthManager 应只初始化一次（实际 ${authInitCount} 次）`);
  console.log('✓ AuthManager 全进程只初始化一次');

  const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-mcp-startup-'));
  try {
    const runCli = (...args) => spawnSync(process.execPath, [path.join(root, 'dist/src/cli.js'), 'mcp', ...args], {
      encoding: 'utf8',
      timeout: 4000,
      env: {
        ...process.env,
        WECHAT_APP_ID: 'wx1234567890abcdef',
        WECHAT_APP_SECRET: '0123456789abcdef0123456789abcdef',
        WECHAT_MCP_SECRET_KEY: 'verify-only-key',
        MCP_HTTP_TOKEN: TOKEN,
        DB_PATH: path.join(startupDir, 'startup.db'),
      },
    });
    for (const [args, message] of [
      [['-m', 'htp'], /Invalid mode/],
      [['-m', 'http', '-p', '3000x'], /Invalid port/],
      [['-m', 'http', '-p', String(PORT), '--host', '127.0.0.1'], /EADDRINUSE/],
      [['-m', 'sse', '-p', String(PORT), '--host', '127.0.0.1'], /EADDRINUSE/],
    ]) {
      const result = runCli(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, message);
    }
  } finally {
    fs.rmSync(startupDir, { recursive: true, force: true });
  }
  console.log('✓ 无效 CLI 参数和监听失败返回非零退出码');

  // 未设置 MCP_HTTP_TOKEN 时必须只监听回环，避免漏配环境变量就把服务暴露到局域网/公网
  const PORT2 = 3999;
  const dbPath2 = path.join(os.tmpdir(), `wechat-mcp-verify-anon-${process.pid}.db`);
  const anon = spawn('node', [path.join(root, 'dist/src/cli.js'), 'mcp',
    '-a', 'wx1234567890abcdef',
    '-s', '0123456789abcdef0123456789abcdef',
    '-m', 'http', '-p', String(PORT2), '--host', '0.0.0.0',
  ], {
    env: {
      ...process.env,
      MCP_HTTP_TOKEN: '',
      LOG_LEVEL: 'INFO',
      MCP_HTTP_ALLOW_ANONYMOUS: '',
      CORS_ORIGIN: '',
      DB_PATH: dbPath2,
      WECHAT_MCP_SECRET_KEY: 'verify-only-key',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  anonLog = '';
  anon.stdout.on('data', (d) => { anonLog += d; });
  anon.stderr.on('data', (d) => { anonLog += d; });
  anonProc = anon;
  anonDbPath = dbPath2;

  let anonReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      const h = await fetch(`http://127.0.0.1:${PORT2}/healthz`);
      if (h.ok) { anonReady = true; break; }
    } catch { /* 尚未就绪 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(anonReady, '无 token 的服务应仍可在回环上访问');
  assert.match(anonLog, /binding to 127\.0\.0\.1 only/, '无 token 且 --host 0.0.0.0 时应改为只监听回环');
  const denied = await fetch(`http://127.0.0.1:${PORT2}/mcp`, {
    method: 'POST', headers: { Origin: 'https://unlisted.example' },
  });
  assert.equal(denied.status, 403);
  console.log('✓ 无 MCP_HTTP_TOKEN → 强制只监听 127.0.0.1');

  console.log('\nHTTP 传输检查全部通过。');
} catch (err) {
  console.error('\n服务端日志：\n' + serverLog.slice(-800));
  throw err;
} finally {
  proc.kill();
  fs.rmSync(dbPath, { force: true });
  anonProc?.kill();
  if (anonDbPath) fs.rmSync(anonDbPath, { force: true });
}
