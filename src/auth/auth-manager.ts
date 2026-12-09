import { WechatConfig, AccessTokenInfo } from '../mcp-tool/types.js';
import { StorageManager } from '../storage/storage-manager.js';
import { logger } from '../utils/logger.js';
import axios from 'axios';

/**
 * 微信公众号认证管理器
 * 负责管理 AppID、AppSecret 和 Access Token
 */
export class AuthManager {
  private storageManager: StorageManager;
  private config: WechatConfig | null = null;
  private tokenInfo: AccessTokenInfo | null = null;
  private refreshPromise: Promise<AccessTokenInfo> | null = null; // Token 刷新锁

  constructor() {
    this.storageManager = new StorageManager();
  }

  /**
   * 初始化认证管理器
   */
  async initialize(): Promise<void> {
    await this.storageManager.initialize();
    
    // 加载配置
    this.config = await this.storageManager.getConfig();
    
    // 加载 Access Token
    this.tokenInfo = await this.storageManager.getAccessToken();
    
    logger.info('AuthManager initialized');
  }

  /**
   * 设置微信公众号配置
   */
  async setConfig(config: WechatConfig): Promise<void> {
    this.config = config;
    await this.storageManager.saveConfig(config);
    
    // 配置更新后清除旧的 Access Token
    this.tokenInfo = null;
    await this.storageManager.clearAccessToken();
    
    logger.info('Wechat config updated');
  }

  /**
   * 获取微信公众号配置
   */
  async getConfig(): Promise<WechatConfig | null> {
    if (!this.config) {
      this.config = await this.storageManager.getConfig();
    }
    return this.config;
  }

  /**
   * 获取有效的 Access Token
   * 使用缓存和后台刷新策略优化性能
   */
  async getAccessToken(): Promise<AccessTokenInfo> {
    // 检查是否有有效的 Token (提前5分钟刷新)
    const REFRESH_BEFORE_EXPIRY = 5 * 60 * 1000; // 5分钟

    if (this.tokenInfo && this.tokenInfo.expiresAt > Date.now() + REFRESH_BEFORE_EXPIRY) {
      return this.tokenInfo;
    }

    // 如果正在刷新,等待刷新完成
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    // 启动后台刷新
    this.refreshPromise = this.refreshAccessToken();

    try {
      const tokenInfo = await this.refreshPromise;
      return tokenInfo;
    } finally {
      this.refreshPromise = null;
    }
  }

  /**
   * 刷新 Access Token
   */
  async refreshAccessToken(): Promise<AccessTokenInfo> {
    if (!this.config) {
      throw new Error('Wechat config not found. Please configure first.');
    }

    try {
      // 稳定版 token 与 getAccessToken 互相隔离：多次获取不会使旧 token 失效，
      // 适合多实例/多客户端并发场景。设置 WECHAT_STABLE_TOKEN=true 启用。
      const useStableToken = process.env.WECHAT_STABLE_TOKEN === 'true' || process.env.WECHAT_STABLE_TOKEN === '1';

      const response = useStableToken
        ? await axios.post('https://api.weixin.qq.com/cgi-bin/stable_token', {
            grant_type: 'client_credential',
            appid: this.config.appId,
            secret: this.config.appSecret,
            force_refresh: false,
          }, { timeout: 10000 })
        : await axios.get('https://api.weixin.qq.com/cgi-bin/token', {
            params: {
              grant_type: 'client_credential',
              appid: this.config.appId,
              secret: this.config.appSecret,
            },
            timeout: 10000,
          });

      if (response.data.errcode) {
        throw new Error(`Failed to get access token: ${response.data.errmsg} (${response.data.errcode})`);
      }

      // 200 但返回 HTML/网关页时 data 是字符串，errcode 为 undefined；
      // 不校验会把 undefined token 存进缓存，之后每次请求都重新刷新（旧接口下互相顶掉）。
      const { access_token, expires_in } = response.data ?? {};
      if (
        typeof access_token !== 'string' || access_token.length === 0 ||
        !Number.isFinite(expires_in) || expires_in <= 0
      ) {
        throw new Error('Failed to get access token: unexpected response from token endpoint');
      }

      const expiresAt = Date.now() + (expires_in * 1000);

      this.tokenInfo = {
        accessToken: access_token,
        expiresIn: expires_in,
        expiresAt,
      };

      // 保存到存储
      await this.storageManager.saveAccessToken(this.tokenInfo);
      
      logger.info('Access token refreshed successfully');
      return this.tokenInfo;
    } catch (error) {
      logger.error('Failed to refresh access token:', error);
      throw error;
    }
  }

  /**
   * 丢弃缓存并强制刷新（token 被微信判定失效时用）。
   * 复用 getAccessToken 的 refreshPromise 锁，并发请求只刷新一次。
   */
  async refreshAccessTokenOnce(usedToken?: string): Promise<AccessTokenInfo> {
    // 别的请求已经换过 token 时不再重复刷新，否则旧接口下会把新 token 又顶掉
    if (usedToken && this.tokenInfo && this.tokenInfo.accessToken !== usedToken) {
      return this.tokenInfo;
    }
    this.tokenInfo = null;
    return this.getAccessToken();
  }

  /**
   * 获取 AppId
   */
  getAppId(): string {
    if (!this.config?.appId) {
      throw new Error('Wechat config not found. Please configure first.');
    }
    return this.config.appId;
  }

  /**
   * 检查配置是否完整
   */
  isConfigured(): boolean {
    return !!(this.config?.appId && this.config?.appSecret);
  }

  /**
   * 清除所有认证信息
   */
  async clearAuth(): Promise<void> {
    this.config = null;
    this.tokenInfo = null;
    await this.storageManager.clearConfig();
    await this.storageManager.clearAccessToken();
    logger.info('Auth cleared');
  }

  /**
   * 获取存储管理器实例
   */
  getStorageManager(): StorageManager {
    return this.storageManager;
  }

  /**
   * 释放资源
   */
  async dispose(): Promise<void> {
    await this.storageManager.close();
  }
}

/**
 * 初始化 AuthManager；仅当持久化配置与传入凭据不一致时才写入。
 * 每次 setConfig 都会清空缓存的 access_token，所以配置未变时必须跳过，
 * 否则每个请求都会强制重新获取 token。
 */
export async function createAuthManager(appId: string, appSecret: string): Promise<AuthManager> {
  const authManager = new AuthManager();
  await authManager.initialize();
  const saved = await authManager.getConfig();
  if (!saved || saved.appId !== appId || saved.appSecret !== appSecret) {
    await authManager.setConfig({ appId, appSecret });
  }
  return authManager;
}
