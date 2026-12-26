import { z } from 'zod';
import { McpTool } from '../types.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import { jsonResult } from '../json-result.js';
import { beijingDate } from '../../wechat/api-client.js';

/** rid 详情里的请求 URL/请求体可能带 access_token，返回前脱敏 */
function redactSecrets(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value
    .replace(/((?:access_token|appsecret|secret)=)[^&\s"']+/gi, '$1***')
    .replace(/("(?:access_token|appsecret|secret)"\s*:\s*")[^"]*"/gi, '$1***"');
}

const accountToolSchema = z.object({
  action: z.enum([
    'clear_quota',
    'get_quota',
    'clear_api_quota',
    'get_rid_info',
    'get_api_domain_ip',
    'change_openid',
    'check_capabilities',
  ]),
  cgiPath: z.string().optional().describe('API 路径（如 /cgi-bin/message/custom/send）'),
  rid: z.string().optional().describe('接口报错返回的 rid'),
  fromAppId: z.string().optional().describe('原账号的原始ID（gh_ 开头，不是 AppID）'),
  openIdList: z.array(z.string()).max(100, '一次最多转换 100 个 openid').optional()
    .describe('需要转换的 openid 列表（一次最多 100 个，且必须是旧账号当前关注的用户）'),
  detail: z.boolean().optional(),
});

type CapabilityStatus = 'ok' | 'unauthorized' | 'quota' | 'unknown';

interface Capability {
  key: string;
  label: string;
  status: CapabilityStatus;
  /** 微信返回的错误码；网络层失败为 null */
  errcode?: number | null;
  /** 无权限以外的失败原因；detail=true 时也带上微信原文 */
  detail?: string | null;
}

/** 每项能力用一个最小的只读调用探测。不用需要真实业务参数的接口，否则「参数错误」和「无权限」分不清 */
const CAPABILITY_PROBES: Array<{ key: string; label: string; method: 'get' | 'post'; path: string; data?: unknown }> = [
  { key: 'draft', label: '草稿', method: 'get', path: '/cgi-bin/draft/count' },
  { key: 'publish', label: '发布', method: 'post', path: '/cgi-bin/freepublish/batchget', data: { offset: 0, count: 1 } },
  { key: 'material', label: '永久素材', method: 'get', path: '/cgi-bin/material/get_materialcount' },
  { key: 'user', label: '用户管理', method: 'get', path: '/cgi-bin/user/get' },
  { key: 'tag', label: '用户标签', method: 'get', path: '/cgi-bin/tags/get' },
  { key: 'blacklist', label: '黑名单', method: 'post', path: '/cgi-bin/tags/members/getblacklist', data: { begin_openid: '' } },
  { key: 'menu', label: '自定义菜单', method: 'get', path: '/cgi-bin/menu/get' },
  { key: 'template_msg', label: '模板消息', method: 'get', path: '/cgi-bin/template/get_all_private_template' },
  { key: 'customer_service', label: '客服消息', method: 'get', path: '/cgi-bin/customservice/getkflist' },
  { key: 'mass', label: '群发', method: 'post', path: '/cgi-bin/message/mass/speed/get' },
  // datacube 只能查昨天及以前
  { key: 'statistics', label: '数据统计', method: 'post', path: '/datacube/getusersummary', data: { begin_date: beijingDate(1), end_date: beijingDate(1) } },
];

/**
 * 探测本账号哪些能力可用。
 * 微信没有「列出我的接口权限」的接口，只能逐项试：48001 是没权限，40164 是 IP 不在白名单（部署问题），
 * 其余错误码说明权限校验已经通过。探测只读，也不保留任何业务数据。
 */
async function checkCapabilities(apiClient: WechatApiClient, detail: boolean) {
  const capabilities = await Promise.all(CAPABILITY_PROBES.map(async (probe): Promise<Capability> => {
    const base = { key: probe.key, label: probe.label };
    try {
      const { errcode, errmsg } = await apiClient.probe(probe.method, probe.path, probe.data);
      if (errcode === 0) return { ...base, status: 'ok' };
      // 46003「菜单不存在」：有权限，只是还没建菜单
      if (errcode === 46003) return { ...base, status: 'ok', detail: '尚未创建菜单' };
      if (errcode === 48001) {
        // 每项的微信原文都一样，默认只在 note 里解释一次
        return { ...base, status: 'unauthorized', ...(detail ? { errcode, detail: errmsg } : {}) };
      }
      return { ...base, status: errcode === 45009 ? 'quota' : 'unknown', errcode, detail: errmsg };
    } catch (error) {
      // 网络层失败不能当成「无权限」
      return { ...base, status: 'unknown', errcode: null, detail: (error as Error).message };
    }
  }));

  const labelsOf = (status: CapabilityStatus) => capabilities.filter((c) => c.status === status).map((c) => c.label);
  const unauthorized = labelsOf('unauthorized');
  const quota = labelsOf('quota');
  const unknown = labelsOf('unknown');
  // 所有探测都报 40164 是部署问题（出口 IP 不在白名单），与账号权限无关
  const ipBlocked = capabilities.length > 0 && capabilities.every((c) => c.errcode === 40164);

  let note: string;
  if (ipBlocked) {
    note = '所有接口都返回 40164：运行本服务的机器出口 IP 不在公众号白名单。把它加入公众平台「基本配置 → IP 白名单」后重新自检；加入之前其他动作都会失败。';
  } else if (unauthorized.length > 0) {
    note = `有 ${unauthorized.length} 项能力返回 48001（api unauthorized）：当前公众号没有这些接口的权限，未认证订阅号尤其常见。` +
      '对应的动作会直接失败，重试没有用；在公众平台「接口权限」里确认，或完成微信认证。';
  } else if (unknown.length > 0) {
    note = '部分探测没有拿到明确结果（见 unknown），稍后重新自检。';
  } else {
    note = '探测的能力全部可用。';
  }
  if (quota.length > 0) {
    note += `「${quota.join('、')}」今日调用次数已用完，次日恢复。`;
  }

  return {
    action: 'check_capabilities',
    checkedAt: new Date().toISOString(),
    // null 表示探测里没有出现 40164，无法据此判断白名单
    ipWhitelist: ipBlocked ? false : null,
    capabilities,
    available: labelsOf('ok'),
    unauthorized,
    unknown,
    note,
  };
}

export const accountMcpTool: McpTool = {
  name: 'wechat_account',
  description:
    '微信公众号账号与接口管理工具。查询/重置 API 调用配额、用 rid 定位接口报错、获取微信 API 服务器 IP、转换 openid。' +
    '用于监控调用频率与排查接口故障。',
  inputSchema: {
    action: z.enum([
      'clear_quota',
      'get_quota',
      'clear_api_quota',
      'get_rid_info',
      'get_api_domain_ip',
      'change_openid',
      'check_capabilities'
    ]).describe(
      '操作类型：clear_quota(重置全部接口调用次数), get_quota(查询指定接口配额), ' +
      'clear_api_quota(重置指定接口调用次数), get_rid_info(用rid查询报错详情), ' +
      'get_api_domain_ip(获取微信API服务器IP), change_openid(转换openid), check_capabilities(探测本账号哪些能力可用)'
    ),
    cgiPath: z.string().optional().describe('API 路径（get_quota、clear_api_quota 时必需）'),
  detail: z.boolean().optional().describe('check_capabilities 时附上每项探测的 errcode 与微信原文'),
    rid: z.string().optional().describe('接口报错返回的 rid（get_rid_info 时必需）'),
    fromAppId: z.string().optional().describe('原账号的原始ID（gh_ 开头，不是 AppID；change_openid 时必需）'),
    openIdList: z.array(z.string()).optional()
      .describe('需要转换的 openid 列表（change_openid 时必需，一次最多 100 个）'),
  },
  handler: async (params: unknown, apiClient: WechatApiClient) => {
    const args = accountToolSchema.parse(params);

    switch (args.action) {
      case 'clear_quota': {
        await apiClient.clearQuota();
        return jsonResult({
          action: 'clear_quota',
          cleared: true,
        });
      }

      case 'get_quota': {
        if (!args.cgiPath) {
          throw new Error('查询配额需要提供 cgiPath 参数（如 /cgi-bin/message/custom/send）');
        }
        const result = await apiClient.getApiQuota(args.cgiPath);
        return jsonResult({
          action: 'get_quota',
          cgiPath: args.cgiPath,
          dailyLimit: result.quota?.daily_limit ?? null,
          used: result.quota?.used ?? null,
          remain: result.quota?.remain ?? null,
          rateLimit: result.rate_limit ?? null,
        });
      }

      case 'clear_api_quota': {
        if (!args.cgiPath) {
          throw new Error('重置指定接口配额需要提供 cgiPath 参数（如 /cgi-bin/message/custom/send）');
        }
        await apiClient.clearApiQuota(args.cgiPath);
        return jsonResult({
          action: 'clear_api_quota',
          cgiPath: args.cgiPath,
          cleared: true,
        });
      }

      case 'get_rid_info': {
        if (!args.rid) {
          throw new Error('查询 rid 详情需要提供 rid 参数');
        }
        const result = await apiClient.getRidInfo(args.rid);
        const request = result.request || {} as any;
        return jsonResult({
          action: 'get_rid_info',
          rid: args.rid,
          invokeTime: request.invoke_time
            ? new Date(request.invoke_time * 1000).toISOString()
            : null,
          costInMs: request.cost_in_ms ?? null,
          requestUrl: redactSecrets(request.request_url),
          requestBody: redactSecrets(request.request_body),
          responseBody: redactSecrets(request.response_body),
          clientIp: request.client_ip || null,
        });
      }

      case 'get_api_domain_ip': {
        const result = await apiClient.getApiDomainIp();
        const ipList = result.ip_list || [];
        return jsonResult({
          action: 'get_api_domain_ip',
          count: ipList.length,
          ipList,
        });
      }

      case 'check_capabilities': {
        return jsonResult(await checkCapabilities(apiClient, args.detail ?? false));
      }

      case 'change_openid': {
        if (!args.fromAppId) {
          throw new Error('转换 openid 需要提供 fromAppId 参数');
        }
        if (!args.openIdList?.length) {
          throw new Error('转换 openid 需要提供非空的 openIdList 参数');
        }
        const result = await apiClient.changeOpenId(args.fromAppId, args.openIdList);
        const items = (result.result_list || []).map(item => ({
          oriOpenid: item.ori_openid,
          newOpenid: item.new_openid || null,
          error: item.err_msg || null,
        }));
        return jsonResult({
          action: 'change_openid',
          fromAppId: args.fromAppId,
          count: args.openIdList.length,
          total: args.openIdList.length,
          items,
        });
      }

      default:
        throw new Error(`不支持的操作: ${args.action}`);
    }
  },
};
