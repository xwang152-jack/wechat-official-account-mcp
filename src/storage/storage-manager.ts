import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'util';
import path from 'path';
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import CryptoJS from 'crypto-js';
import { WechatConfig, AccessTokenInfo, MediaInfo } from '../mcp-tool/types.js';
import { logger } from '../utils/logger.js';

const deriveKey = promisify<string, Buffer, number, Buffer>(scrypt);
const ENCRYPTION_PREFIX = 'enc:v2:';

function readSecretKey(keyPath: string): string {
  const key = readFileSync(keyPath, 'utf8').trim();
  if (!key) throw new Error(`Encryption key file is empty: ${keyPath}`);
  return key;
}

function loadOrCreateSecretKey(dbPath: string): string {
  if (process.env.WECHAT_MCP_SECRET_KEY !== undefined) {
    const envKey = process.env.WECHAT_MCP_SECRET_KEY.trim();
    // 空 key 会让 encryptValue 静默退化成明文，宁可启动失败
    if (!envKey) throw new Error('WECHAT_MCP_SECRET_KEY is set but empty');
    return envKey;
  }

  const keyPath = process.env.WECHAT_MCP_SECRET_KEY_FILE || path.join(path.dirname(dbPath), '.secret-key');

  if (existsSync(keyPath)) return readSecretKey(keyPath);

  const dataDir = path.dirname(keyPath);
  mkdirSync(dataDir, { recursive: true });
  const secretKey = randomBytes(32).toString('base64url');
  const tempDir = mkdtempSync(path.join(dataDir, '.secret-key-'));
  try {
    const tempKey = path.join(tempDir, 'key');
    writeFileSync(tempKey, `${secretKey}\n`, { mode: 0o600 });
    // 原子发布完整文件，多个进程同时启动也只会采用同一把密钥。
    linkSync(tempKey, keyPath);
    logger.info('Generated local storage encryption key');
    return secretKey;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readSecretKey(keyPath);
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 存储管理器
 * 使用 SQLite 数据库存储配置、令牌和素材信息
 */
export class StorageManager {
  private db: DatabaseSync | null = null;
  private dbPath: string;
  private secretKey: string;

  constructor() {
    // 默认路径基于**当前工作目录**，而非 __dirname。
    // 用 __dirname 时，开发态（tsx → src/storage）落在项目根 data/，
    // 生产态（node dist → dist/src/storage）却落在 dist/data/——
    // 同一份配置因启动方式不同而存到两个地方，且 dist/ 会随重新构建被清掉。
    this.dbPath = process.env.DB_PATH || path.resolve(process.cwd(), 'data/wechat-mcp.db');
    this.secretKey = loadOrCreateSecretKey(this.dbPath);
  }

  /**
   * 初始化数据库
   */
  async initialize(): Promise<void> {
    const { DatabaseSync } = await import('node:sqlite');
    if (this.db) return;
    mkdirSync(path.dirname(this.dbPath), { recursive: true });

    const db = new DatabaseSync(this.dbPath);
    try {
      if (this.dbPath !== ':memory:') {
        try {
          chmodSync(this.dbPath, 0o600);
        } catch {
          logger.warn('Failed to set restricted permissions on database file');
        }
      }
      db.exec('PRAGMA busy_timeout = 1000');
      this.createTables(db);
      this.db = db;
      logger.info('Storage manager initialized');
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private get database(): DatabaseSync {
    if (!this.db) throw new Error('Database not initialized');
    return this.db;
  }

  private createTables(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS config (
        id INTEGER PRIMARY KEY,
        app_id TEXT NOT NULL,
        app_secret TEXT NOT NULL,
        token TEXT,
        encoding_aes_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS access_tokens (
        id INTEGER PRIMARY KEY,
        access_token TEXT NOT NULL,
        expires_in INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media (
        media_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        url TEXT
      );

      CREATE TABLE IF NOT EXISTS permanent_media (
        media_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT,
        created_at INTEGER NOT NULL,
        update_time INTEGER,
        url TEXT
      );

      CREATE TABLE IF NOT EXISTS drafts (
        media_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        update_time INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS publishes (
        publish_id TEXT PRIMARY KEY,
        msg_data_id TEXT NOT NULL,
        idx INTEGER,
        article_url TEXT,
        content TEXT,
        publish_time INTEGER NOT NULL,
        publish_status INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_access_tokens_expires_at ON access_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_access_tokens_created_at ON access_tokens(created_at);
      CREATE INDEX IF NOT EXISTS idx_media_created_at ON media(created_at);
      CREATE INDEX IF NOT EXISTS idx_permanent_media_created_at ON permanent_media(created_at);
      CREATE INDEX IF NOT EXISTS idx_drafts_update_time ON drafts(update_time);
      CREATE INDEX IF NOT EXISTS idx_publishes_publish_time ON publishes(publish_time);
      CREATE INDEX IF NOT EXISTS idx_publishes_status ON publishes(publish_status);
    `);
  }

  private async encryptValue(value: string | null | undefined): Promise<string | null> {
    if (!value) return null;
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveKey(this.secretKey, salt, 32);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const fields = [salt, iv, cipher.getAuthTag(), encrypted].map(field => field.toString('base64url'));
    return ENCRYPTION_PREFIX + fields.join(':');
  }

  private async decryptValue(value: string | null | undefined): Promise<string | null> {
    if (!value) return null;
    if (!value.startsWith('enc:')) return value;
    try {
      if (value.startsWith(ENCRYPTION_PREFIX)) {
        const fields = value.slice(ENCRYPTION_PREFIX.length).split(':');
        if (fields.length !== 4) throw new Error('Invalid encrypted value');
        const [salt, iv, tag, encrypted] = fields.map(field => Buffer.from(field, 'base64url'));
        if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
          throw new Error('Invalid encrypted value');
        }
        const key = await deriveKey(this.secretKey, salt, 32);
        const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
      }

      // 兼容旧版数据库，旧格式只读。更新配置或 token 时写入新格式。
      const bytes = CryptoJS.AES.decrypt(value.slice(4), this.secretKey);
      const text = bytes.toString(CryptoJS.enc.Utf8);
      return text || null;
    } catch (error) {
      logger.error('Decryption failed:', error);
      return null;
    }
  }

  /**
   * 保存配置
   */
  async saveConfig(config: WechatConfig): Promise<void> {
    const now = Date.now();
    const [appSecret, token, encodingAESKey] = await Promise.all([
      this.encryptValue(config.appSecret),
      this.encryptValue(config.token),
      this.encryptValue(config.encodingAESKey),
    ]);

    this.database.prepare(`
      INSERT OR REPLACE INTO config (id, app_id, app_secret, token, encoding_aes_key, created_at, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
    `).run(config.appId, appSecret, token, encodingAESKey, now, now);
  }

  /**
   * 获取配置
   */
  async getConfig(): Promise<WechatConfig | null> {
    const row = this.database.prepare('SELECT * FROM config WHERE id = 1').get() as {
      app_id: string;
      app_secret: string;
      token?: string;
      encoding_aes_key?: string;
    } | undefined;

    if (!row) return null;

    const [appSecret, token, encodingAESKey] = await Promise.all([
      this.decryptValue(row.app_secret),
      this.decryptValue(row.token),
      this.decryptValue(row.encoding_aes_key),
    ]);

    if (!appSecret) {
      logger.error('Failed to decrypt appSecret, configuration may be corrupted');
      return null;
    }

    return {
      appId: row.app_id,
      appSecret,
      token: token || undefined,
      encodingAESKey: encodingAESKey || undefined,
    };
  }

  /**
   * 清除配置
   */
  async clearConfig(): Promise<void> {
    this.database.exec('DELETE FROM config WHERE id = 1');
  }

  /**
   * 保存 Access Token
   */
  async saveAccessToken(tokenInfo: AccessTokenInfo): Promise<void> {
    const accessToken = await this.encryptValue(tokenInfo.accessToken);
    this.database.prepare(`
      INSERT OR REPLACE INTO access_tokens (id, access_token, expires_in, expires_at, created_at)
      VALUES ((SELECT id FROM access_tokens ORDER BY created_at DESC, id DESC LIMIT 1), ?, ?, ?, ?)
    `).run(accessToken, tokenInfo.expiresIn, tokenInfo.expiresAt, Date.now());
  }

  /**
   * 获取 Access Token
   */
  async getAccessToken(): Promise<AccessTokenInfo | null> {
    const row = this.database.prepare('SELECT * FROM access_tokens ORDER BY created_at DESC, id DESC LIMIT 1').get() as {
      access_token: string;
      expires_in: number;
      expires_at: number;
    } | undefined;

    if (!row) return null;

    const accessToken = await this.decryptValue(row.access_token);
    if (!accessToken) {
      logger.error('Failed to decrypt access token');
      return null;
    }
    return {
      accessToken,
      expiresIn: row.expires_in,
      expiresAt: row.expires_at,
    };
  }

  /**
   * 清除 Access Token
   */
  async clearAccessToken(): Promise<void> {
    this.database.exec('DELETE FROM access_tokens');
  }

  /**
   * 保存素材信息
   */
  async saveMedia(media: MediaInfo): Promise<void> {
    this.database.prepare(
      'INSERT OR REPLACE INTO media (media_id, type, created_at, url) VALUES (?, ?, ?, ?)',
    ).run(media.mediaId, media.type, media.createdAt, media.url || null);
  }

  /**
   * 获取素材信息
   */
  async getMedia(mediaId: string): Promise<MediaInfo | null> {
    const row = this.database.prepare('SELECT * FROM media WHERE media_id = ?').get(mediaId) as {
      media_id: string;
      type: string;
      created_at: number;
      url?: string;
    } | undefined;

    if (!row) return null;

    return {
      mediaId: row.media_id,
      type: row.type as 'image' | 'voice' | 'video' | 'thumb',
      createdAt: row.created_at,
      url: row.url,
    };
  }

  /**
   * 列出素材
   */
  async listMedia(type?: string): Promise<MediaInfo[]> {
    const query = type 
      ? 'SELECT * FROM media WHERE type = ? ORDER BY created_at DESC'
      : 'SELECT * FROM media ORDER BY created_at DESC';
    const params = type ? [type] : [];
    
    const rows = this.database.prepare(query).all(...params) as Array<{
      media_id: string;
      type: string;
      created_at: number;
      url?: string;
    }>;

    return rows.map(row => ({
      mediaId: row.media_id,
      type: row.type as 'image' | 'voice' | 'video' | 'thumb',
      createdAt: row.created_at,
      url: row.url,
    }));
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    if (!this.db) return;
    this.db.close();
    this.db = null;
    logger.info('Database connection closed');
  }
}
