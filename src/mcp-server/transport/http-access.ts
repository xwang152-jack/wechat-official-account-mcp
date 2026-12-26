import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { Express, RequestHandler } from 'express';
import type { AuthManager } from '../../auth/auth-manager.js';
import { logger } from '../../utils/logger.js';

export function configureHttpAccess(
  app: Express,
  requestedHost: string,
  allowedHeaders: string,
  allowedMethods: string,
) {
  const token = process.env.MCP_HTTP_TOKEN;
  const expected = token ? Buffer.from(token) : undefined;
  const allowAnonymous = process.env.MCP_HTTP_ALLOW_ANONYMOUS === '1';
  const host = !expected && !allowAnonymous ? '127.0.0.1' : requestedHost;
  const allowedOrigins = new Set(
    (process.env.CORS_ORIGIN ?? '').split(',').map(origin => origin.trim()).filter(origin => {
      try {
        const url = new URL(origin);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin;
      } catch {
        return false;
      }
    }),
  );
  if (!expected) {
    logger.warn(allowAnonymous
      ? 'MCP_HTTP_TOKEN is not set — the endpoint is unauthenticated (MCP_HTTP_ALLOW_ANONYMOUS=1).'
      : `MCP_HTTP_TOKEN is not set — binding to ${host} only.`);
  }

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    // Origin 缺省时兼容原生 MCP 客户端；浏览器来源必须明确列入白名单。
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', allowedHeaders);
      res.setHeader('Access-Control-Allow-Methods', allowedMethods);
      res.status(204).end();
      return;
    }
    next();
  });

  const requireAuth: RequestHandler = (req, res, next) => {
    if (expected) {
      const header = req.headers.authorization ?? '';
      const presented = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
    }
    next();
  };
  return { host, requireAuth, authenticated: Boolean(expected) };
}

export async function listenHttpServer(app: Express, port: number, host: string, authManager: AuthManager) {
  try {
    const server = app.listen(port, host);
    await once(server, 'listening');
    return server;
  } catch (error) {
    await authManager.dispose().catch(disposeError => logger.error('Failed to dispose AuthManager:', disposeError));
    throw error;
  }
}
