import { z } from 'zod';
import { McpTool, WechatApiClient, WechatToolResult } from '../types.js';
import { jsonResult } from '../json-result.js';

// 验证 Schema
const mediaIdSchema = z.string().min(1, 'MediaID不能为空');
const tagIdSchema = z.number().int().positive('标签ID必须为正整数');

/** 群发是异步的：提交成功不等于送达，要拿 msgId 再查状态 */
const MASS_STATUS_NOTE = '群发是异步提交：用 get_mass_status 传入 msgId 查询发送结果';
const MASS_STATUS_TEXT: Record<string, string> = {
  SENDING: '发送中',
  SEND_SUCCESS: '发送成功',
  SEND_FAIL: '发送失败',
  DELETE: '已删除',
};

// 群发消息数据类型 - 按标签群发
interface MassMessageByTagData {
  filter: { isToAll: boolean; tagId?: number };
  msgtype: 'mpnews' | 'text' | 'voice' | 'image' | 'mpvideo' | 'wxcard';
  mpnews?: { mediaId: string };
  text?: { content: string };
  voice?: { mediaId: string };
  image?: { mediaId: string };
  mpvideo?: { mediaId: string };
  wxcard?: { cardId: string };
  sendIgnoreReprint?: number;
  [key: string]: unknown;
}

// 群发消息数据类型 - 按OpenID群发
interface MassMessageByOpenIdData {
  touser: string[];
  msgtype: 'mpnews' | 'text' | 'voice' | 'image' | 'mpvideo' | 'wxcard';
  mpnews?: { mediaId: string };
  text?: { content: string };
  voice?: { mediaId: string };
  image?: { mediaId: string };
  mpvideo?: { mediaId: string };
  wxcard?: { cardId: string };
  sendIgnoreReprint?: number;
  [key: string]: unknown;
}

export const massSendMcpTool: McpTool = {
  name: 'wechat_mass_send',
  description: '微信公众号群发消息 - 根据标签或OpenID列表群发图文、文本、图片等消息，支持预览、查询发送状态和删除',
  inputSchema: {
    action: z.enum([
      'send_by_tag',
      'send_by_openid',
      'get_mass_status',
      'delete',
      'preview'
    ]),
    // 根据标签群发参数
    isToAll: z.boolean().optional().describe('向全部用户群发（send_by_tag）；不为 true 时必须给 tagId'),
    tagId: tagIdSchema.optional().describe('标签 ID（send_by_tag，isToAll 不为 true 时必需）'),
    // 根据OpenID群发参数
    toUser: z.array(z.string().min(1, 'OpenID不能为空')).optional().describe('接收者 openid 列表（send_by_openid，2~10000 个）'),
    // 通用消息参数
    msgtype: z.enum(['mpnews', 'text', 'voice', 'image', 'mpvideo', 'wxcard']).optional().describe('消息类型（群发与预览时必需）'),
    mediaId: mediaIdSchema.optional().describe('素材 mediaId（mpnews、voice、image、mpvideo、wxcard 类型）'),
    content: z.string().optional().describe('文本内容（text 类型）'),
    sendIgnoreReprint: z.number().int().min(0).max(1).optional().describe('群发时是否忽略转载校验：0 否、1 是'),
    // 删除参数
    msgId: z.number().int().positive().optional().describe('群发消息返回的 msgId（get_mass_status、delete 时必需）'),
    articleIdx: z.number().int().min(0).optional().describe('要删除的文章在图文消息中的位置（delete，从 0 开始）'),
    // 预览参数
    previewToUser: z.string().optional().describe('接收预览的用户 openid（preview 时必需）'),
  },
  handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
    const validated = parseMassSendParams(params);

    switch (validated.action) {
      case 'send_by_tag': {
        if (validated.isToAll !== true && validated.tagId === undefined) {
          throw new Error('send_by_tag：isToAll 不为 true 时必须提供 tagId');
        }
        if (!validated.msgtype) {
          throw new Error('send_by_tag 操作需要 msgtype 参数');
        }

        const data: MassMessageByTagData = {
          filter: {
            isToAll: validated.isToAll || false,
            ...(validated.tagId !== undefined && { tagId: validated.tagId })
          },
          msgtype: validated.msgtype
        };

        // 根据消息类型添加内容
        if (validated.msgtype === 'mpnews' || validated.msgtype === 'mpvideo') {
          if (!validated.mediaId) {
            throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
          }
          data[validated.msgtype] = { mediaId: validated.mediaId };
        } else if (validated.msgtype === 'text') {
          if (!validated.content) {
            throw new Error('text 类型需要 content 参数');
          }
          data.text = { content: validated.content };
        } else if (validated.msgtype === 'voice' || validated.msgtype === 'image') {
          if (!validated.mediaId) {
            throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
          }
          data[validated.msgtype] = { mediaId: validated.mediaId };
        } else if (validated.msgtype === 'wxcard') {
          if (!validated.mediaId) {
            throw new Error('wxcard 类型需要 cardId 参数');
          }
          data.wxcard = { cardId: validated.mediaId };
        }

        if (validated.sendIgnoreReprint !== undefined) {
          data.sendIgnoreReprint = validated.sendIgnoreReprint;
        }

        const result = await apiClient.sendMassMessageByTag(data);

        return jsonResult({
          action: 'send_by_tag',
          msgId: result.msgId ?? null,
          msgDataId: result.msgDataId ?? null,
          isToAll: validated.isToAll || false,
          tagId: validated.tagId ?? null,
          msgType: validated.msgtype,
          note: MASS_STATUS_NOTE,
        });
      }

        case 'send_by_openid': {
          if (!validated.toUser || validated.toUser.length === 0) {
            throw new Error('send_by_openid 操作需要 toUser 参数（OpenID数组）');
          }
          if (validated.toUser.length < 2 || validated.toUser.length > 10000) {
            throw new Error('OpenID列表长度必须在 2~10000 之间');
          }
          if (!validated.msgtype) {
            throw new Error('send_by_openid 操作需要 msgtype 参数');
          }

          const data: MassMessageByOpenIdData = {
            touser: validated.toUser,
            msgtype: validated.msgtype
          };

          // 根据消息类型添加内容（同上）
          if (validated.msgtype === 'mpnews' || validated.msgtype === 'mpvideo') {
            if (!validated.mediaId) {
              throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
            }
            data[validated.msgtype] = { mediaId: validated.mediaId };
          } else if (validated.msgtype === 'text') {
            if (!validated.content) {
              throw new Error('text 类型需要 content 参数');
            }
            data.text = { content: validated.content };
          } else if (validated.msgtype === 'voice' || validated.msgtype === 'image') {
            if (!validated.mediaId) {
              throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
            }
            data[validated.msgtype] = { mediaId: validated.mediaId };
          } else if (validated.msgtype === 'wxcard') {
            if (!validated.mediaId) {
              throw new Error('wxcard 类型需要 cardId 参数');
            }
            data.wxcard = { cardId: validated.mediaId };
          }

          if (validated.sendIgnoreReprint !== undefined) {
            data.sendIgnoreReprint = validated.sendIgnoreReprint;
          }

          const result = await apiClient.sendMassMessageByOpenId(data);

          return jsonResult({
            action: 'send_by_openid',
            msgId: result.msgId ?? null,
            msgDataId: result.msgDataId ?? null,
            recipientCount: validated.toUser.length,
            toUser: validated.toUser,
            msgType: validated.msgtype,
            note: MASS_STATUS_NOTE,
          });
        }

        case 'get_mass_status': {
          if (!validated.msgId) {
            throw new Error('get_mass_status 操作需要 msgId 参数（群发返回的 msgId）');
          }

          const result = await apiClient.post('/cgi-bin/message/mass/get', {
            msg_id: validated.msgId,
          }) as { msg_status?: string };
          const status = result.msg_status ?? 'UNKNOWN';

          return jsonResult({
            action: 'get_mass_status',
            msgId: validated.msgId,
            status,
            statusText: MASS_STATUS_TEXT[status] ?? null,
          });
        }

        case 'delete': {
          if (!validated.msgId) {
            throw new Error('delete 操作需要 msgId 参数');
          }

          await apiClient.deleteMassMessage(validated.msgId, validated.articleIdx);

          return jsonResult({
            action: 'delete',
            msgId: validated.msgId,
            articleIdx: validated.articleIdx ?? null
          });
        }

        case 'preview': {
          if (!validated.previewToUser) {
            throw new Error('preview 操作需要 previewToUser 参数（接收者OpenID）');
          }
          if (!validated.msgtype) {
            throw new Error('preview 操作需要 msgtype 参数');
          }

          const data = {
            touser: validated.previewToUser,
            msgtype: validated.msgtype as 'mpnews' | 'text' | 'voice' | 'image' | 'mpvideo' | 'wxcard',
            mpnews: undefined as { mediaId: string } | undefined,
            text: undefined as { content: string } | undefined,
            voice: undefined as { mediaId: string } | undefined,
            image: undefined as { mediaId: string } | undefined,
            mpvideo: undefined as { mediaId: string } | undefined,
            wxcard: undefined as { cardId: string } | undefined,
          };

          // 根据消息类型添加内容（同上）
          if (validated.msgtype === 'mpnews' || validated.msgtype === 'mpvideo') {
            if (!validated.mediaId) {
              throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
            }
            data[validated.msgtype] = { mediaId: validated.mediaId };
          } else if (validated.msgtype === 'text') {
            if (!validated.content) {
              throw new Error('text 类型需要 content 参数');
            }
            data.text = { content: validated.content };
          } else if (validated.msgtype === 'voice' || validated.msgtype === 'image') {
            if (!validated.mediaId) {
              throw new Error(`${validated.msgtype} 类型需要 mediaId 参数`);
            }
            data[validated.msgtype] = { mediaId: validated.mediaId };
          } else if (validated.msgtype === 'wxcard') {
            if (!validated.mediaId) {
              throw new Error('wxcard 类型需要 cardId 参数');
            }
            data.wxcard = { cardId: validated.mediaId };
          }

          await apiClient.previewMassMessage(data);

          return jsonResult({
            action: 'preview',
            previewed: true,
            previewToUser: validated.previewToUser,
            msgType: validated.msgtype
          });
        }

      default:
        throw new Error(`未知的操作: ${validated.action}`);
    }
  }
};

// 参数解析辅助函数
function parseMassSendParams(params: unknown) {
  return z.object({
    action: z.enum([
      'send_by_tag',
      'send_by_openid',
      'get_mass_status',
      'delete',
      'preview'
    ]),
    isToAll: z.boolean().optional(),
    tagId: z.number().int().positive('标签ID必须为正整数').optional(),
    toUser: z.array(z.string().min(1, 'OpenID不能为空')).optional(),
    msgtype: z.enum(['mpnews', 'text', 'voice', 'image', 'mpvideo', 'wxcard']).optional(),
    mediaId: z.string().min(1, 'MediaID不能为空').optional(),
    content: z.string().optional(),
    sendIgnoreReprint: z.number().int().min(0).max(1).optional(),
    msgId: z.number().int().positive().optional(),
    articleIdx: z.number().int().min(0).optional(),
    previewToUser: z.string().optional(),
  }).parse(params);
}
