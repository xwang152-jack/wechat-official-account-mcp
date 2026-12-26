import express from 'express';
import { configureHttpAccess, listenHttpServer } from './http-access.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InitTransportServerFunction } from '../shared/index.js';
import { createAuthManager } from '../../auth/auth-manager.js';
import { logger } from '../../utils/logger.js';

export const initSSEServer: InitTransportServerFunction = async (
  getNewServer,
  options,
) => {
  const { appId, appSecret, port = '3000', host: requestedHost = '0.0.0.0' } = options;

  if (!appId || !appSecret) {
    throw new Error('Missing App ID or App Secret');
  }

  const app = express();
  const { host, requireAuth } = configureHttpAccess(
    app, requestedHost, 'Content-Type, Cache-Control, Authorization', 'GET, POST, OPTIONS',
  );
  const sharedAuthManager = await createAuthManager(appId, appSecret);

  // sessionId → transport，供 /messages 投递客户端消息
  const sseTransports = new Map<string, SSEServerTransport>();

  app.get('/sse', requireAuth, async (req, res) => {
    let transport: SSEServerTransport | undefined;
    let mcpServer: McpServer | undefined;
    let cleanedUp = false;

    // 在 getNewServer/connect 之前登记清理，初始化失败也不会漏掉 map 项与 server 实例
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (transport) sseTransports.delete(transport.sessionId);
      if (mcpServer) {
        try {
          await mcpServer.close();
        } catch (error) {
          logger.error('Error during SSE cleanup:', error);
        }
      }
    };

    try {
      // 响应头由 SSEServerTransport.start()（connect 时）写入，这里不能提前 writeHead
      transport = new SSEServerTransport("/messages", res);
      sseTransports.set(transport.sessionId, transport);
      res.once('close', () => { void cleanup(); });

      const result = await getNewServer({ ...options, mode: 'sse' }, sharedAuthManager);
      if (cleanedUp) {
        await result.mcpServer.close();
        return;
      }
      mcpServer = result.mcpServer;
      await mcpServer.connect(transport);
    } catch (error) {
      logger.error('Error in SSE handler:', error);
      await cleanup();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to establish SSE connection' });
      }
    }
  });

  // 客户端消息投递（SSE 模式必需，之前缺失导致该模式无法调用工具）
  app.post('/messages', requireAuth, express.json(), async (req, res) => {
    try {
      const sessionId = req.query.sessionId;
      const transport = typeof sessionId === 'string' ? sseTransports.get(sessionId) : undefined;
      if (!transport) {
        res.status(400).json({ error: 'Unknown or missing sessionId' });
        return;
      }
      await transport.handlePostMessage(req, res, req.body);
    } catch (error) {
      // 会话已断开时 SDK 会抛错；不能让一个 rejected promise 触发进程级 unhandledRejection
      logger.error('Error handling SSE message:', error);
      if (!res.headersSent) {
        res.status(410).json({ error: 'SSE session is closed' });
      }
    }
  });

  app.use(((error: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = (error as { status?: number })?.status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: 'Invalid request body' });
      return;
    }
    logger.error('SSE server error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }) satisfies express.ErrorRequestHandler);

  const server = await listenHttpServer(app, Number(port), host, sharedAuthManager);
  logger.info(`SSE server listening on ${host}:${port}`);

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
      server.close(async () => {
        try {
          await sharedAuthManager.dispose();
        } catch (error) {
          logger.error('Failed to dispose AuthManager:', error);
        }
        logger.info('HTTP server closed');
        process.exit(0);
      });

      for (const transport of sseTransports.values()) {
        void transport.close().catch(error => logger.error('Failed to close SSE stream:', error));
      }

      // 如果5秒后还没关闭,强制退出
      setTimeout(() => {
        logger.warn('Forcing shutdown after timeout');
        process.exit(1);
      }, 5000).unref();
    } catch (error) {
      logger.error('Error during shutdown:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};
