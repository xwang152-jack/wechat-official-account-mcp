import { z } from 'zod';
import { McpTool } from '../types.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import { jsonResult } from '../json-result.js';

const blacklistOpenIdsSchema = z.array(z.string().min(1, 'OpenID不能为空'))
  .max(20, '一次最多 20 个 openid');

const blacklistToolSchema = z.object({
  action: z.enum(['get_list', 'block', 'unblock']),
  openIdList: blacklistOpenIdsSchema.optional().describe('用户OpenID列表（block/unblock时必填，最多20个）'),
  beginOpenId: z.string().optional().describe('分页起始OpenID，第一次请求不填'),
  nextOpenId: z.string().optional().describe('上一页返回的 nextOpenId（与 beginOpenId 等价，任填其一）'),
});

export const blacklistMcpTool: McpTool = {
  name: 'wechat_blacklist',
  description: '微信公众号黑名单管理工具。查看黑名单列表、拉黑/取消拉黑用户。被拉黑的用户无法收到公众号消息。',
  inputSchema: {
    action: z.enum(['get_list', 'block', 'unblock']).describe('操作类型：get_list(黑名单列表), block(拉黑), unblock(取消拉黑)'),
    openIdList: blacklistOpenIdsSchema.optional().describe('用户OpenID列表（block/unblock时必填，最多20个）'),
    beginOpenId: z.string().optional().describe('分页起始OpenID'),
    nextOpenId: z.string().optional().describe('上一页返回的 nextOpenId（与 beginOpenId 等价，任填其一）'),
  },
  handler: async (params: unknown, apiClient: WechatApiClient) => {
    const args = blacklistToolSchema.parse(params);

    switch (args.action) {
      case 'get_list': {
        const result = await apiClient.getBlackList(args.beginOpenId ?? args.nextOpenId);
        return jsonResult({
          action: 'get_list',
          total: result.total,
          count: result.count,
          openids: result.data?.openid ?? [],
          nextOpenId: result.next_openid || null,
        });
      }
      case 'block': {
        if (!args.openIdList || args.openIdList.length === 0) {
          throw new Error('拉黑用户需要提供 openIdList');
        }
        await apiClient.batchBlackList(args.openIdList);
        return jsonResult({
          action: 'block',
          blocked: args.openIdList.length,
          openids: args.openIdList,
        });
      }
      case 'unblock': {
        if (!args.openIdList || args.openIdList.length === 0) {
          throw new Error('取消拉黑需要提供 openIdList');
        }
        await apiClient.batchUnBlackList(args.openIdList);
        return jsonResult({
          action: 'unblock',
          unblocked: args.openIdList.length,
          openids: args.openIdList,
        });
      }
      default:
        throw new Error(`不支持的操作: ${args.action}`);
    }
  },
};
