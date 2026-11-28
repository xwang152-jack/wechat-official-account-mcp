import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { InitTransportServerFunction } from '../shared/index.js';
import { logger } from '../../utils/logger.js';

export const initSSEServer: InitTransportServerFunction = async (
  getNewServer,
  options,
) => {
  const { appId, appSecret, port = '3000' } = options;

  if (!appId || !appSecret) {
    logger.error('Missing App ID or App Secret');
    process.exit(1);
  }

  const app = express();
  app.use(express.json());

  // 与 HTTP 传输一致的 Bearer 校验；未设置 MCP_HTTP_TOKEN 时保持开放并告警
  const httpToken = process.env.MCP_HTTP_TOKEN;
  if (!httpToken) {
    logger.warn(
      'MCP_HTTP_TOKEN is not set — the SSE endpoint is unauthenticated. ' +
      'Set it before exposing this server beyond localhost.',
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
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      logger.warn('Rejected SSE request with missing or invalid bearer token');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  // CORS 中间件
  app.use((req, res, next) => {
    const origin = process.env.CORS_ORIGIN || 'localhost';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    next();
  });

  // 错误处理中间件
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    void _next;
    logger.error('SSE server error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // sessionId → transport，供 /messages 投递客户端消息
  const sseTransports = new Map<string, SSEServerTransport>();

  app.get('/sse', requireAuth, async (req, res) => {
    try {
      // 响应头由 SSEServerTransport.start()（connect 时）写入，这里不能提前 writeHead
      const transport = new SSEServerTransport("/messages", res);
      sseTransports.set(transport.sessionId, transport);
      const result = await getNewServer(options);
      const mcpServer = result.mcpServer;

      await mcpServer.connect(transport);

      req.on('close', async () => {
        try {
          logger.info('SSE connection connection closed, cleaning up...');
          sseTransports.delete(transport.sessionId);
          await mcpServer.close();
          await result.authManager.dispose();
        } catch (error) {
          logger.error('Error during SSE cleanup:', error);
        }
      });

      req.on('error', (error) => {
        logger.error('SSE request error:', error);
      });
    } catch (error) {
      logger.error('Error in SSE handler:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to establish SSE connection' });
      }
    }
  });

  // 客户端消息投递（SSE 模式必需，之前缺失导致该模式无法调用工具）
  app.post('/messages', requireAuth, async (req, res) => {
    const sessionId = req.query.sessionId;
    const transport = typeof sessionId === 'string' ? sseTransports.get(sessionId) : undefined;
    if (!transport) {
      res.status(400).json({ error: 'Unknown or missing sessionId' });
      return;
    }
    await transport.handlePostMessage(req, res, req.body);
  });

  // 创建 HTTP 服务器
  const server = app.listen(port, () => {
    logger.info(`SSE server listening on port ${port}`);
  });

  // 处理服务器错误
  server.on('error', (error) => {
    logger.error('HTTP server error:', error);
  });

  logger.info(
    `[SSEServerTransport] Connecting to WeChat MCP Server, appId: ${appId.substring(0, 8)}...`,
  );

  // 优雅关闭处理
  const shutdown = async (signal: string) => {
    logger.info(`[SSEServerTransport] Received ${signal}, shutting down gracefully...`);

    try {
      server.close(() => {
        logger.info('HTTP server closed');
        process.exit(0);
      });

      // 如果5秒后还没关闭,强制退出
      setTimeout(() => {
        logger.warn('Forcing shutdown after timeout');
        process.exit(1);
      }, 5000);
    } catch (error) {
      logger.error('Error during shutdown:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};
