import sqlite3 from 'sqlite3';
import { promisify } from 'util';
import path from 'path';
import { randomBytes } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import CryptoJS from 'crypto-js';
import { WechatConfig, AccessTokenInfo, MediaInfo } from '../mcp-tool/types.js';
import { logger } from '../utils/logger.js';

function loadOrCreateSecretKey(dbPath: string): string {
  if (process.env.WECHAT_MCP_SECRET_KEY !== undefined) {
    const envKey = process.env.WECHAT_MCP_SECRET_KEY.trim();
    // 空 key 会让 encryptValue 静默退化成明文，宁可启动失败
    if (!envKey) throw new Error('WECHAT_MCP_SECRET_KEY is set but empty');
    return envKey;
  }

  const keyPath = process.env.WECHAT_MCP_SECRET_KEY_FILE || path.join(path.dirname(dbPath), '.secret-key');

  if (existsSync(keyPath)) {
    const fileKey = readFileSync(keyPath, 'utf8').trim();
    if (!fileKey) throw new Error(`Encryption key file is empty: ${keyPath}`);
    return fileKey;
  }

  const dataDir = path.dirname(keyPath);
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  const secretKey = randomBytes(32).toString('base64url');
  writeFileSync(keyPath, `${secretKey}\n`, { mode: 0o600 });

  try {
    chmodSync(keyPath, 0o600);
  } catch {
    logger.warn('Failed to set restricted permissions on generated secret key file');
  }

  logger.info('Generated local storage encryption key');
  return secretKey;
}

/**
 * 存储管理器
 * 使用 SQLite 数据库存储配置、令牌和素材信息
 */
export class StorageManager {
  private db: sqlite3.Database | null = null;
  private dbPath: string;
  private secretKey: string | undefined;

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
    return new Promise((resolve, reject) => {
      // 确保数据目录存在
      const dataDir = path.dirname(this.dbPath);
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
      }

      this.db = new sqlite3.Database(this.dbPath, (err) => {
        if (err) {
          logger.error('Failed to open database:', err);
          reject(err);
          return;
        }

        // 库里有加密后的凭据，限制为仅属主可读写（新建文件受 umask 影响可能是 0644）
        try {
          chmodSync(this.dbPath, 0o600);
        } catch {
          logger.warn('Failed to set restricted permissions on database file');
        }

        this.createTables()
          .then(() => {
            logger.info('Storage manager initialized');
            resolve();
          })
          .catch(reject);
      });
    });
  }

  /**
   * 创建数据表
   */
  private async createTables(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;

    // 配置表
    await run(`
      CREATE TABLE IF NOT EXISTS config (
        id INTEGER PRIMARY KEY,
        app_id TEXT NOT NULL,
        app_secret TEXT NOT NULL,
        token TEXT,
        encoding_aes_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Access Token 表
    await run(`
      CREATE TABLE IF NOT EXISTS access_tokens (
        id INTEGER PRIMARY KEY,
        access_token TEXT NOT NULL,
        expires_in INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // 临时素材表
    await run(`
      CREATE TABLE IF NOT EXISTS media (
        media_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        url TEXT
      )
    `);

    // 永久素材表
    await run(`
      CREATE TABLE IF NOT EXISTS permanent_media (
        media_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT,
        created_at INTEGER NOT NULL,
        update_time INTEGER,
        url TEXT
      )
    `);

    // 草稿表
    await run(`
      CREATE TABLE IF NOT EXISTS drafts (
        media_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        update_time INTEGER NOT NULL
      )
    `);

    // 发布记录表
    await run(`
      CREATE TABLE IF NOT EXISTS publishes (
        publish_id TEXT PRIMARY KEY,
        msg_data_id TEXT NOT NULL,
        idx INTEGER,
        article_url TEXT,
        content TEXT,
        publish_time INTEGER NOT NULL,
        publish_status INTEGER NOT NULL
      )
    `);

    // 创建索引以提升查询性能
    await this.createIndexes();
  }

  /**
   * 创建数据库索引
   */
  private async createIndexes(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;

    // access_tokens 表索引
    await run(`CREATE INDEX IF NOT EXISTS idx_access_tokens_expires_at ON access_tokens(expires_at)`)
      .catch(err => logger.warn('Failed to create index on access_tokens.expires_at:', err.message));
    await run(`CREATE INDEX IF NOT EXISTS idx_access_tokens_created_at ON access_tokens(created_at)`)
      .catch(err => logger.warn('Failed to create index on access_tokens.created_at:', err.message));

    // media 表索引
    await run(`CREATE INDEX IF NOT EXISTS idx_media_created_at ON media(created_at)`)
      .catch(err => logger.warn('Failed to create index on media.created_at:', err.message));

    // permanent_media 表索引
    await run(`CREATE INDEX IF NOT EXISTS idx_permanent_media_created_at ON permanent_media(created_at)`)
      .catch(err => logger.warn('Failed to create index on permanent_media.created_at:', err.message));

    // drafts 表索引
    await run(`CREATE INDEX IF NOT EXISTS idx_drafts_update_time ON drafts(update_time)`)
      .catch(err => logger.warn('Failed to create index on drafts.update_time:', err.message));

    // publishes 表索引
    await run(`CREATE INDEX IF NOT EXISTS idx_publishes_publish_time ON publishes(publish_time)`)
      .catch(err => logger.warn('Failed to create index on publishes.publish_time:', err.message));
    await run(`CREATE INDEX IF NOT EXISTS idx_publishes_status ON publishes(publish_status)`)
      .catch(err => logger.warn('Failed to create index on publishes.publish_status:', err.message));

    logger.info('Database indexes created successfully');
  }

  private encryptValue(value: string | null | undefined): string | null {
    if (!value) return null;
    if (!this.secretKey) return value;
    const cipher = CryptoJS.AES.encrypt(value, this.secretKey).toString();
    return `enc:${cipher}`;
  }

  private decryptValue(value: string | null | undefined): string | null {
    if (!value) return null;
    if (!this.secretKey) return value;
    if (!value.startsWith('enc:')) return value;
    const cipher = value.slice(4);
    try {
      const bytes = CryptoJS.AES.decrypt(cipher, this.secretKey);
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
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;
    const now = Date.now();

    await run(
      `INSERT OR REPLACE INTO config (id, app_id, app_secret, token, encoding_aes_key, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)`,
      [
        config.appId,
        this.encryptValue(config.appSecret),
        this.encryptValue(config.token || null),
        this.encryptValue(config.encodingAESKey || null),
        now,
        now,
      ]
    );
  }

  /**
   * 获取配置
   */
  async getConfig(): Promise<WechatConfig | null> {
    if (!this.db) throw new Error('Database not initialized');

    const get = promisify(this.db.get.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<unknown>;
    const row = await get('SELECT * FROM config WHERE id = 1') as {
      app_id: string;
      app_secret: string;
      token?: string;
      encoding_aes_key?: string;
    } | undefined;

    if (!row) return null;

    const appSecret = this.decryptValue(row.app_secret);
    const token = this.decryptValue(row.token);
    const encodingAESKey = this.decryptValue(row.encoding_aes_key);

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
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;
    await run('DELETE FROM config WHERE id = 1');
  }

  /**
   * 保存 Access Token
   */
  async saveAccessToken(tokenInfo: AccessTokenInfo): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;
    await run('DELETE FROM access_tokens');
    await run(
      'INSERT INTO access_tokens (access_token, expires_in, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [this.encryptValue(tokenInfo.accessToken), tokenInfo.expiresIn, tokenInfo.expiresAt, Date.now()]
    );
  }

  /**
   * 获取 Access Token
   */
  async getAccessToken(): Promise<AccessTokenInfo | null> {
    if (!this.db) throw new Error('Database not initialized');

    const get = promisify(this.db.get.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<unknown>;
    const row = await get('SELECT * FROM access_tokens ORDER BY created_at DESC LIMIT 1') as {
      access_token: string;
      expires_in: number;
      expires_at: number;
    } | undefined;

    if (!row) return null;

    const accessToken = this.decryptValue(row.access_token);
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
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;
    await run('DELETE FROM access_tokens');
  }

  /**
   * 保存素材信息
   */
  async saveMedia(media: MediaInfo): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    const run = promisify(this.db.run.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<void>;
    await run(
      'INSERT OR REPLACE INTO media (media_id, type, created_at, url) VALUES (?, ?, ?, ?)',
      [media.mediaId, media.type, media.createdAt, media.url || null]
    );
  }

  /**
   * 获取素材信息
   */
  async getMedia(mediaId: string): Promise<MediaInfo | null> {
    if (!this.db) throw new Error('Database not initialized');

    const get = promisify(this.db.get.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<unknown>;
    const row = await get('SELECT * FROM media WHERE media_id = ?', [mediaId]) as {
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
    if (!this.db) throw new Error('Database not initialized');

    const all = promisify(this.db.all.bind(this.db)) as (sql: string, params?: unknown[]) => Promise<unknown[]>;
    const query = type 
      ? 'SELECT * FROM media WHERE type = ? ORDER BY created_at DESC'
      : 'SELECT * FROM media ORDER BY created_at DESC';
    const params = type ? [type] : [];
    
    const rows = await all(query, params) as Array<{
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
    if (this.db) {
      return new Promise((resolve, reject) => {
        this.db!.close((err) => {
          if (err) {
            logger.error('Failed to close database:', err);
            reject(err);
          } else {
            logger.info('Database connection closed');
            resolve();
          }
        });
      });
    }
  }
}
