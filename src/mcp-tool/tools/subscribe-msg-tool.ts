import { z } from 'zod';
import { McpTool, WechatApiClient, WechatToolResult } from '../types.js';
import { jsonResult } from '../json-result.js';

// 验证 Schema
const templateIdSchema = z.string().min(1, '模板ID不能为空');
const openIdSchema = z.string().min(1, 'OpenID不能为空');

// 公众号一次性订阅消息（/cgi-bin/message/template/subscribe）参数
const subscribeSendSchema = z.object({
  action: z.enum(['send']),
  toUser: openIdSchema.describe('接收消息的用户 openid'),
  templateId: templateIdSchema.describe('订阅消息模板 ID'),
  scene: z.string().min(1, '订阅场景值不能为空').describe('订阅场景值（必填）'),
  title: z.string().min(1, '标题不能为空').max(15, '标题不超过15个字').describe('消息标题（≤15字）'),
  content: z.string().min(1, '内容不能为空').max(200, '内容不超过200字').describe('消息正文（≤200字）'),
  contentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, '颜色格式应为 #RRGGBB').optional()
    .describe('字体颜色，如 #FF0000'),
  url: z.string().url('URL格式不正确').optional().describe('点击消息跳转链接（需 ICP 备案）'),
  miniProgramAppId: z.string().optional().describe('跳转小程序的 appid（与 pagePath 同时提供）'),
  miniProgramPagePath: z.string().optional().describe('跳转小程序的页面路径'),
});

export const subscribeMsgMcpTool: McpTool = {
  name: 'wechat_subscribe_msg',
  description: '微信公众号一次性订阅通知 - 给已授权用户发送订阅消息（仅认证公众号/服务号）',
  inputSchema: subscribeSendSchema.shape,
  handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
    const validated = subscribeSendSchema.parse(params);

    const result = await apiClient.sendSubscribeMessage({
      touser: validated.toUser,
      templateId: validated.templateId,
      scene: validated.scene,
      title: validated.title,
      content: {
        value: validated.content,
        ...(validated.contentColor ? { color: validated.contentColor } : {}),
      },
      ...(validated.url ? { url: validated.url } : {}),
      ...(validated.miniProgramAppId && validated.miniProgramPagePath
        ? { miniprogram: { appId: validated.miniProgramAppId, pagePath: validated.miniProgramPagePath } }
        : {}),
    });

    return jsonResult({
      action: 'send',
      sent: true,
      toUser: validated.toUser,
      templateId: validated.templateId,
      errcode: result.errcode,
      errmsg: result.errmsg,
    });
  },
};
