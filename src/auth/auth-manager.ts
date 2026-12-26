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
  private configRevision = 0;
  private authOperation: Promise<unknown> = Promise.resolve();
  private pendingToken: Promise<AccessTokenInfo> | undefined;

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
    this.tokenInfo = this.config ? await this.storageManager.getAccessToken() : null;
    
    logger.info('AuthManager initialized');
  }

  /**
   * 设置微信公众号配置
   */
  async setConfig(config: WechatConfig): Promise<void> {
    const nextConfig = { ...config };
    this.pendingToken = undefined;
    return this.inAuthOrder(async () => {
      // 先持久化清除旧 token，即使写入配置失败也不会留下配置和 token 不匹配的状态。
      await this.storageManager.clearAccessToken();
      this.tokenInfo = null;
      await this.storageManager.saveConfig(nextConfig);
      this.config = nextConfig;
      this.configRevision++;
      logger.info('Wechat config updated');
    });
  }

  /**
   * 获取微信公众号配置
   */
  async getConfig(): Promise<WechatConfig | null> {
    return this.config;
  }

  /**
   * 获取有效的 Access Token
   */
  async getAccessToken(): Promise<AccessTokenInfo> {
    if (this.pendingToken) return this.pendingToken;
    const previous = this.tokenInfo;
    const pending = this.inAuthOrder(async () => {
      const now = Date.now();
      if (this.tokenInfo && this.tokenInfo.expiresAt > now &&
          (this.tokenInfo !== previous || this.tokenInfo.expiresAt > now + 5 * 60 * 1000)) {
        return this.tokenInfo;
      }
      return this.fetchAccessToken();
    }).finally(() => {
      if (this.pendingToken === pending) this.pendingToken = undefined;
    });
    this.pendingToken = pending;
    return pending;
  }

  /**
   * 重新获取 Access Token。
   * 稳定版接口的普通模式下，有效期内会拿回同一个 token，不会让旧 token 失效。
   */
  async refreshAccessToken(): Promise<AccessTokenInfo> {
    return this.inAuthOrder(() => this.fetchAccessToken());
  }

  private async fetchAccessToken(forceRefresh = false): Promise<AccessTokenInfo> {
    const config = this.config;
    if (!config) {
      throw new Error('Wechat config not found. Please configure first.');
    }

    try {
      // 默认用稳定版接口（官方推荐）：它与 getAccessToken 互相隔离，多次获取不会使旧 token 失效，
      // 本机与服务器共用一个公众号时不会互相顶掉。WECHAT_STABLE_TOKEN=false 才回到旧的 getAccessToken。
      const useStableToken = process.env.WECHAT_STABLE_TOKEN !== 'false' && process.env.WECHAT_STABLE_TOKEN !== '0';

      const response = useStableToken
        ? await axios.post('https://api.weixin.qq.com/cgi-bin/stable_token', {
            grant_type: 'client_credential',
            appid: config.appId,
            secret: config.appSecret,
            // 强制刷新会让上一个 token 立即失效，且每天限 25 次；只在旧 token 已被微信拒绝时才用
            force_refresh: forceRefresh,
          }, { timeout: 10000 })
        : await axios.get('https://api.weixin.qq.com/cgi-bin/token', {
            params: {
              grant_type: 'client_credential',
              appid: config.appId,
              secret: config.appSecret,
            },
            timeout: 10000,
          });

      if (typeof response.data?.errcode === 'number' && response.data.errcode !== 0) {
        const detail = typeof response.data.errmsg === 'string'
          ? response.data.errmsg.split(config.appSecret).join('[REDACTED]')
          : 'Wechat API error';
        throw new Error(`Failed to get access token: ${detail} (${response.data.errcode})`);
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

      const tokenInfo = {
        accessToken: access_token,
        expiresIn: expires_in,
        expiresAt,
      };

      // 保存到存储
      await this.storageManager.saveAccessToken(tokenInfo);
      this.tokenInfo = tokenInfo;
      
      logger.info('Access token refreshed successfully');
      return tokenInfo;
    } catch (error) {
      // Axios 错误对象可能包含完整的 token 请求参数。
      const failure = axios.isAxiosError(error)
        ? new Error(`Failed to get access token: ${error.response ? `HTTP ${error.response.status}` : error.code ?? 'network error'}`)
        : error;
      logger.error('Failed to refresh access token:', failure);
      throw failure;
    }
  }

  /**
   * 刷新被拒绝的 token。若排队期间已换过 token，则复用新 token。
   */
  async refreshAccessTokenOnce(usedToken?: string, expectedRevision?: number): Promise<AccessTokenInfo> {
    return this.inAuthOrder(async () => {
      this.assertConfigRevision(expectedRevision);
      if (this.tokenInfo && this.tokenInfo.expiresAt > Date.now() &&
          usedToken !== undefined && this.tokenInfo.accessToken !== usedToken) {
        return this.tokenInfo;
      }
      this.tokenInfo = null;
      const fresh = await this.fetchAccessToken();
      // 稳定版普通模式在有效期内会发回同一个 token，而它刚被微信拒绝过：
      // 不强制换新的话，每次重试都会撞在同一个坏 token 上
      if (fresh.accessToken === usedToken) return this.fetchAccessToken(true);
      return fresh;
    });
  }

  getConfigRevision(): number {
    return this.configRevision;
  }

  private assertConfigRevision(expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== this.configRevision) {
      throw new Error('公众号配置已变更，请确认当前公众号后重新发起操作');
    }
  }

  private inAuthOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.authOperation.then(operation);
    this.authOperation = result.catch(() => {});
    return result;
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
    this.pendingToken = undefined;
    return this.inAuthOrder(async () => {
      await this.storageManager.clearAccessToken();
      this.tokenInfo = null;
      await this.storageManager.clearConfig();
      this.config = null;
      this.configRevision++;
      logger.info('Auth cleared');
    });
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
    await this.inAuthOrder(() => this.storageManager.close());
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
