import { z } from 'zod';
import { McpTool, WechatApiClient, WechatToolResult } from '../types.js';
import { jsonResult } from '../json-result.js';

// 验证 Schema
const openIdSchema = z.string().min(1, 'OpenID不能为空');
const remarkSchema = z.string()
  .refine(v => Buffer.byteLength(v, 'utf8') < 30, '备注名必须小于 30 字节（中文约 10 个字以内）')
  .optional()
  .describe('备注名（小于 30 字节；仅认证服务号可调用）');
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式不正确，应为YYYY-MM-DD');
const langSchema = z.enum(['zh_CN', 'zh_TW', 'en']);

// datacube 用户数据接口限制：日期跨度最多 7 天（含首尾）
function assertSevenDaySpan(action: string, beginDate: string, endDate: string) {
  const span = Math.round((Date.parse(endDate) - Date.parse(beginDate)) / 86400000) + 1;
  if (span > 7) {
    throw new Error(`${action} 的日期跨度最多 7 天（当前 ${beginDate} ~ ${endDate}）`);
  }
}

// 用户工具参数 Schema
const userToolSchema = z.object({
  action: z.enum([
    'get_user_list',
    'get_user_info',
    'batch_get_user_info',
    'set_remark',
    'get_user_summary',
    'get_user_cumulate'
  ]),
  nextOpenId: z.string().optional(),
  openId: openIdSchema.optional(),
  openIdList: z.array(openIdSchema).optional(),
  remark: remarkSchema,
  lang: langSchema.optional(),
  beginDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
});

export const userMcpTool: McpTool = {
  name: 'wechat_user',
  description: '微信公众号用户管理 - 获取用户列表、用户信息、设置备注名、查看用户增减数据等',
  inputSchema: {
    action: z.enum([
      'get_user_list',
      'get_user_info',
      'batch_get_user_info',
      'set_remark',
      'get_user_summary',
      'get_user_cumulate'
    ]),
    nextOpenId: z.string().optional().describe('分页游标：首次不填，下一页传上一页返回的 nextOpenId（get_user_list）'),
    openId: openIdSchema.optional().describe('用户 openid（get_user_info、set_remark 时必需）'),
    openIdList: z.array(openIdSchema).optional().describe('用户 openid 列表（batch_get_user_info 时必需，最多 100 个）'),
    remark: remarkSchema,
    lang: langSchema.optional().describe('返回的语言版本：zh_CN 简体（默认）、zh_TW 繁体、en 英文'),
    beginDate: dateSchema.optional().describe('起始日期 YYYY-MM-DD（get_user_summary、get_user_cumulate 时必需）'),
    endDate: dateSchema.optional().describe('结束日期 YYYY-MM-DD（同上，跨度最多 7 天）'),
  },
  handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
    const validated = userToolSchema.parse(params);

    switch (validated.action) {
      case 'get_user_list': {
        const result = await apiClient.getUserList(validated.nextOpenId);
        return jsonResult({
          action: 'get_user_list',
          total: result.total,
          count: result.count,
          openids: result.data?.openid ?? [],
          nextOpenId: result.nextOpenid || null,
        });
      }

      case 'get_user_info': {
        if (!validated.openId) {
          throw new Error('get_user_info 需要 openId 参数');
        }

        const user = await apiClient.getUserInfo(validated.openId, validated.lang);
        return jsonResult({
          action: 'get_user_info',
          openid: user.openid,
          nickname: user.nickname,
          subscribe: user.subscribe,
          subscribed: user.subscribe === 1,
          sex: user.sex,
          language: user.language ?? null,
          city: user.city ?? null,
          province: user.province ?? null,
          country: user.country ?? null,
          headImgUrl: user.headImgUrl ?? null,
          subscribeTime: user.subscribeTime ?? null,
          unionId: user.unionId ?? null,
          remark: user.remark ?? null,
          groupId: user.groupId ?? null,
          tagidList: user.tagidList ?? [],
          subscribeScene: user.subscribeScene ?? null,
          qrScene: user.qrScene ?? null,
          qrSceneStr: user.qrSceneStr ?? null,
        });
      }

      case 'batch_get_user_info': {
        if (!validated.openIdList || validated.openIdList.length === 0) {
          throw new Error('batch_get_user_info 需要 openIdList 参数');
        }

        if (validated.openIdList.length > 100) {
          throw new Error('批量获取用户信息最多支持100个用户');
        }

        const result = await apiClient.batchGetUserInfo(validated.openIdList, validated.lang);
        const users = result.user_info_list.map(user => ({
          openid: user.openid,
          nickname: user.nickname ?? null,
          subscribe: user.subscribe ?? null,
          subscribed: user.subscribe === 1,
          sex: user.sex ?? null,
          language: user.language ?? null,
          city: user.city ?? null,
          province: user.province ?? null,
          country: user.country ?? null,
          headImgUrl: user.headImgUrl ?? null,
          subscribeTime: user.subscribeTime ?? null,
          unionId: user.unionId ?? null,
          remark: user.remark ?? null,
          groupId: user.groupId ?? null,
          tagidList: user.tagidList ?? [],
          subscribeScene: user.subscribeScene ?? null,
          qrScene: user.qrScene ?? null,
          qrSceneStr: user.qrSceneStr ?? null,
        }));

        return jsonResult({
          action: 'batch_get_user_info',
          requested: validated.openIdList.length,
          count: users.length,
          openids: validated.openIdList,
          users,
        });
      }

      case 'set_remark': {
        if (!validated.openId) {
          throw new Error('set_remark 需要 openId 参数');
        }
        if (validated.remark === undefined) {
          throw new Error('set_remark 需要 remark 参数');
        }

        await apiClient.updateUserRemark(validated.openId, validated.remark);
        return jsonResult({
          action: 'set_remark',
          openid: validated.openId,
          remark: validated.remark,
        });
      }

      case 'get_user_summary': {
        if (!validated.beginDate || !validated.endDate) {
          throw new Error('get_user_summary 需要 beginDate 和 endDate 参数');
        }
        assertSevenDaySpan('get_user_summary', validated.beginDate, validated.endDate);

        const result = await apiClient.getUserSummary(validated.beginDate, validated.endDate);
        const items = result.list.map(item => ({
          refDate: item.ref_date,
          userSource: item.user_source,
          newUser: item.new_user,
          cancelUser: item.cancel_user,
        }));

        return jsonResult({
          action: 'get_user_summary',
          beginDate: validated.beginDate,
          endDate: validated.endDate,
          count: items.length,
          total: items.length,
          items,
        });
      }

      case 'get_user_cumulate': {
        if (!validated.beginDate || !validated.endDate) {
          throw new Error('get_user_cumulate 需要 beginDate 和 endDate 参数');
        }
        assertSevenDaySpan('get_user_cumulate', validated.beginDate, validated.endDate);

        const result = await apiClient.getUserCumulate(validated.beginDate, validated.endDate);
        const items = result.list.map(item => ({
          refDate: item.ref_date,
          cumulateUser: item.cumulate_user,
        }));

        return jsonResult({
          action: 'get_user_cumulate',
          beginDate: validated.beginDate,
          endDate: validated.endDate,
          count: items.length,
          total: items.length,
          items,
        });
      }

      default:
        throw new Error(`未知的操作: ${validated.action}`);
    }
  }
};
