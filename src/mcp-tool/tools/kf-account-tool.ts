import { z } from 'zod';
import { McpTool } from '../types.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import { jsonResult } from '../json-result.js';

const kfAccountSchema = z.string()
  .regex(/^[A-Za-z0-9_]{1,10}@[A-Za-z0-9_-]{1,30}$/, '格式：账号前缀@公众号微信号（前缀不超过 10 位字母/数字/下划线，需先在后台设置微信号）')
  .describe('客服账号（格式：账号前缀@公众号微信号）');

const kfAccountToolSchema = z.object({
  action: z.enum(['add', 'update', 'delete', 'get_list']),
  kfAccount: kfAccountSchema.optional(),
  nickname: z.string().max(16, '客服昵称不能超过16个字符').optional().describe('客服昵称（最多16个字符）'),
});

export const kfAccountMcpTool: McpTool = {
  name: 'wechat_kf_account',
  description: '微信公众号客服账号管理工具。添加、修改、删除客服账号，获取客服列表。客服账号用于管理多客服人员。',
  inputSchema: {
    action: z.enum(['add', 'update', 'delete', 'get_list']).describe('操作类型：add(添加), update(修改), delete(删除), get_list(客服账号列表)'),
    kfAccount: kfAccountSchema.optional(),
    nickname: z.string().max(16).optional().describe('客服昵称（最多16个字符）'),
  },
  handler: async (params: unknown, apiClient: WechatApiClient) => {
    const args = kfAccountToolSchema.parse(params);

    switch (args.action) {
      case 'add': {
        if (!args.kfAccount || !args.nickname) {
          throw new Error('添加客服需要提供 kfAccount 和 nickname');
        }
        await apiClient.addKfAccount(args.kfAccount, args.nickname);
        return jsonResult({
          action: 'add',
          kfAccount: args.kfAccount,
          nickname: args.nickname,
        });
      }
      case 'update': {
        if (!args.kfAccount || !args.nickname) {
          throw new Error('修改客服需要提供 kfAccount 和 nickname');
        }
        await apiClient.updateKfAccount(args.kfAccount, args.nickname);
        return jsonResult({
          action: 'update',
          kfAccount: args.kfAccount,
          nickname: args.nickname,
        });
      }
      case 'delete': {
        if (!args.kfAccount) {
          throw new Error('删除客服需要提供 kfAccount');
        }
        await apiClient.deleteKfAccount(args.kfAccount);
        return jsonResult({
          action: 'delete',
          kfAccount: args.kfAccount,
        });
      }
      case 'get_list': {
        const result = await apiClient.getKfList();
        const kfList = result.kf_list ?? [];
        return jsonResult({
          action: 'get_list',
          count: kfList.length,
          accounts: kfList.map(kf => ({
            kfAccount: kf.kf_account,
            nickname: kf.kf_nick,
            kfId: kf.kf_id,
            headImgUrl: kf.kf_headimgurl ?? null,
            kfWx: kf.kf_wx ?? null,
            kfOpenid: kf.kf_openid ?? null,
            inviteWx: kf.invite_wx ?? null,
            inviteExpireTime: kf.invite_expire_time ?? null,
            inviteStatus: kf.invite_status ?? null,
          })),
        });
      }
      default:
        throw new Error(`不支持的操作: ${args.action}`);
    }
  },
};
