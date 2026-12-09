import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { InitTransportServerFunction } from '../shared/index.js';
import { createAuthManager } from '../../auth/auth-manager.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import { logger } from '../../utils/logger.js';
import { isValidMediaType, isValidFileSize, FILE_SIZE_LIMITS } from '../../utils/validation.js';

/**
 * Streamable HTTP 传输（MCP 规范当前推荐的远程传输）
 *
 * 取代已废弃的 SSE 传输。默认按**无状态**方式工作：每个请求建一个独立的
 * server + transport，请求结束即回收，不跨请求保存会话。
 *
 * 部署形态是**单租户自托管**：部署者自己持有 appId/appSecret，通过环境变量或
 * CLI 传入。这与微信的 IP 白名单约束天然契合——部署者把自己的服务器出口 IP
 * 加进公众号后台即可，无需第三方代持凭据。
 */
export const initHttpServer: InitTransportServerFunction = async (
  getNewServer,
  options,
) => {
  const { port = '3000', host: requestedHost = '0.0.0.0' } = options;
  const httpToken = process.env.MCP_HTTP_TOKEN;
  // 未设 token 时默认只监听回环，避免漏配一个环境变量就把持凭据的服务暴露到局域网/公网。
  // 确实要无鉴权对外提供时显式设置 MCP_HTTP_ALLOW_ANONYMOUS=1。
  const allowAnonymous = process.env.MCP_HTTP_ALLOW_ANONYMOUS === '1';
  const host = !httpToken && !allowAnonymous ? '127.0.0.1' : requestedHost;

  // 凭据层全进程共享：SQLite 连接与 token 刷新锁只建一次，
  // 否则并发请求各取一次 token 会互相失效（40001），中断时还会关掉别人在用的库。
  const sharedAuthManager = await createAuthManager(options.appId, options.appSecret);

  const app = express();

  // ---- CORS ----
  // 生产环境必须显式配置 CORS_ORIGIN（逗号分隔白名单）；未配置时仅允许同源访问，
  // 不使用通配符，避免任意站点携带凭据调用本服务。
  const allowedOrigins = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version, Last-Event-ID, Mcp-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // ---- 鉴权 ----
  // 设置 MCP_HTTP_TOKEN 后，所有 /mcp 请求必须带 `Authorization: Bearer <token>`。
  // 本服务持有公众号凭据，暴露到公网时**应当**设置该变量。
  if (!httpToken) {
    logger.warn(
      allowAnonymous
        ? 'MCP_HTTP_TOKEN is not set — the HTTP endpoint is unauthenticated (MCP_HTTP_ALLOW_ANONYMOUS=1).'
        : `MCP_HTTP_TOKEN is not set — binding to ${host} only. ` +
          'Set MCP_HTTP_TOKEN before exposing this server beyond localhost.',
    );
  }

  const requireAuth: express.RequestHandler = (req, res, next) => {
    if (!httpToken) {
      next();
      return;
    }
    const header = req.headers.authorization ?? '';
    const presented = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
    const expected = Buffer.from(httpToken);
    // 定长比较，避免计时侧信道
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      logger.warn('Rejected HTTP request with missing or invalid bearer token');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  // ---- 健康检查 ----（不鉴权，供负载均衡/探活使用）
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', server: 'wechat-mcp' });
  });

  // ---- 文件上传端点 ----
  // 接收 raw body 文件，直接上传到微信永久素材库。
  // 用法: curl -X POST -H "Authorization: Bearer <token>"
  //        -H "Content-Type: image/jpeg" --data-binary @cover.jpg
  //        "https://host:port/upload?filename=cover.jpg&type=image"
  // 反向代理需允许大于 10m 的请求体（如 nginx client_max_body_size 12m），否则会被 413 拦截。
  const MEDIA_TYPES = ['image', 'voice', 'video', 'thumb'] as const;
  type MediaType = typeof MEDIA_TYPES[number];

  app.post('/upload', requireAuth, express.raw({ type: () => true, limit: '10mb' }), async (req, res) => {
    const buffer = req.body as Buffer;
    try {
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        res.status(400).json({ error: 'Empty file body' });
        return;
      }

      const rawFilename = req.query.filename;
      const rawType = req.query.type;
      if ((rawFilename !== undefined && typeof rawFilename !== 'string') ||
          (rawType !== undefined && typeof rawType !== 'string')) {
        res.status(400).json({ error: 'filename and type must each be a single string value' });
        return;
      }

      const filename = typeof rawFilename === 'string' && rawFilename ? rawFilename : 'upload.bin';
      const mediaType = (typeof rawType === 'string' && rawType ? rawType : 'image') as MediaType;
      // 去掉 charset 等参数后再比对白名单
      const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();

      if (!MEDIA_TYPES.includes(mediaType)) {
        res.status(400).json({
          error: `Unsupported media type "${mediaType}". Allowed: ${MEDIA_TYPES.join(', ')}`,
        });
        return;
      }
      if (!isValidMediaType(contentType)) {
        res.status(400).json({
          error: `Unsupported Content-Type "${contentType}" for type "${mediaType}"`,
        });
        return;
      }
      if (!isValidFileSize(buffer.length, mediaType)) {
        res.status(400).json({
          error: `${mediaType} files must be <= ${FILE_SIZE_LIMITS[mediaType]} bytes (got ${buffer.length})`,
        });
        return;
      }

      const apiClient = new WechatApiClient(sharedAuthManager);

      const result = await apiClient.addPermanentMaterial({
        type: mediaType,
        media: buffer,
        fileName: filename,
      });

      logger.info(`Uploaded permanent material: ${result.mediaId} (${filename}, ${buffer.length} bytes)`);
      res.json({
        mediaId: result.mediaId,
        url: result.url ?? null,
        fileName: filename,
        size: buffer.length,
        type: mediaType,
      });
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      logger.error(
        `Upload endpoint error${status ? ` (HTTP ${status})` : ''}: ${(error as Error)?.message ?? String(error)}`,
      );
      if (!res.headersSent) {
        res.status(500).json({
          error: (error as Error).message || 'Upload failed',
        });
      }
    } finally {
      if (Buffer.isBuffer(buffer)) {
        buffer.fill(0); // 清零内存中的文件数据
      }
      req.body = null;
    }
  });

  // ---- MCP 端点 ----
  // 解析放在鉴权之后：未授权请求不应触发 4MB body 解析。
  // 微信图文正文可能较大，放宽请求体上限。
  app.post('/mcp', requireAuth, express.json({ limit: '4mb' }), async (req, res) => {
    try {
      const { mcpServer } = await getNewServer(options, sharedAuthManager);

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // 无状态
      });

      res.on('close', () => {
        transport.close().catch((e) => logger.error('Failed to close transport:', e));
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // 无状态模式下不存在可恢复的会话，GET/DELETE 一律拒绝
  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode.' },
      id: null,
    });
  };
  app.get('/mcp', requireAuth, methodNotAllowed);
  app.delete('/mcp', requireAuth, methodNotAllowed);

  // 统一错误出口：body-parser 错误（含 /upload 的 raw 解析）和未捕获异常都回 JSON，
  // 避免 Express 默认处理器输出含绝对路径的 HTML 堆栈。
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    void _next; // Express 通过四参数签名识别错误处理中间件
    const type = err?.type;
    if (type === 'entity.parse.failed' || type === 'entity.too.large' || type === 'charset.unsupported') {
      const tooLarge = type === 'entity.too.large';
      res.status(tooLarge ? 413 : 400).json({
        jsonrpc: '2.0',
        error: { code: tooLarge ? -32000 : -32700, message: tooLarge ? 'Request body too large' : 'Parse error' },
        id: null,
      });
      return;
    }
    logger.error('Unhandled HTTP error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  });

  // ---- 启动 ----
  const server = app.listen(Number(port), host, () => {
    logger.info(`Streamable HTTP server listening on ${host}:${port}`);
    logger.info(`  MCP endpoint: http://${host}:${port}/mcp`);
    logger.info(`  Upload endpoint: http://${host}:${port}/upload`);
    logger.info(`  Auth: ${httpToken ? 'bearer token required' : '⚠️  NONE (set MCP_HTTP_TOKEN)'}`);
  });

  server.on('error', (error) => {
    logger.error('HTTP server error:', error);
  });

  // ---- 优雅关闭 ----
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      try {
        await sharedAuthManager.dispose();
      } catch (error) {
        logger.error('Failed to dispose AuthManager:', error);
      }
      logger.info('HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => {
      logger.warn('Forcing shutdown after timeout');
      process.exit(1);
    }, 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};
