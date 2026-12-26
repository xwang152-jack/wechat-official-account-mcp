import { z } from 'zod';
import { WechatToolDefinition, WechatToolContext, WechatToolResult, McpTool, WechatApiClient } from '../types.js';
import { jsonResult } from '../json-result.js';

// 发布工具参数 Schema
const publishToolSchema = z.object({
  action: z.enum(['submit', 'get', 'get_article', 'delete', 'list']),
  mediaId: z.string().optional(),
  // submit 返回的 publish_id 是数字，submit → get 的正常流程不能被 z.string() 卡住
  publishId: z.union([z.string(), z.number()]).transform(String).optional(),
  // freepublish/delete 要求 article_id，index 从 1 开始；不传 index 会删除该消息下全部文章
  articleId: z.string().optional(),
  index: z.number().int().min(1).optional(),
  offset: z.number().int().min(0).optional(),
  count: z.number().int().min(1).max(20).optional(),
});

/**
 * 发布状态映射（官方 freepublish/get：publish_status）
 */
const PUBLISH_STATUS_MAP: Record<number, string> = {
  0: '成功',
  1: '发布中',
  2: '原创失败',
  3: '常规失败',
  4: '平台审核不通过',
  5: '成功后用户删除所有文章',
  6: '成功后系统封禁所有文章',
};

/**
 * 发布工具核心处理逻辑
 */
async function handlePublishCore(
  action: string,
  params: {
    mediaId?: string;
    publishId?: string;
    articleId?: string;
    index?: number;
    offset?: number;
    count?: number;
  },
  apiClient: WechatApiClient
): Promise<WechatToolResult> {
  switch (action) {
    case 'submit': {
      const { mediaId } = params;

      if (!mediaId) {
        throw new Error('草稿ID不能为空');
      }

      const result = await apiClient.post('/cgi-bin/freepublish/submit', {
        media_id: mediaId
      }) as any;

      return jsonResult({
        action: 'submit',
        publishId: result.publish_id ?? null,
        msgDataId: result.msg_data_id ?? null,
        mediaId,
      });
    }

    case 'get': {
      const { publishId } = params;

      if (!publishId) {
        throw new Error('发布ID不能为空');
      }

      const result = await apiClient.post('/cgi-bin/freepublish/get', {
        publish_id: publishId
      }) as any;

      // article_detail 仅在发布成功（publish_status=0）时返回
      const items: any[] = result.article_detail?.item || [];

      return jsonResult({
        action: 'get',
        publishId,
        publishStatus: result.publish_status ?? null,
        publishStatusText: PUBLISH_STATUS_MAP[result.publish_status] ?? null,
        articleId: result.article_id || null,
        articleCount: result.article_detail?.count ?? 0,
        articles: items.map((item: any) => ({
          idx: item.idx ?? null,
          articleUrl: item.article_url || null,
        })),
        failIdx: result.fail_idx ?? [],
      });
    }

    case 'get_article': {
      const { articleId } = params;

      if (!articleId) {
        throw new Error('读回已发布文章需要 articleId（list 或 get 返回的 articleId）');
      }

      const result = await apiClient.post('/cgi-bin/freepublish/getarticle', {
        article_id: articleId
      }) as any;
      const items: any[] = result.news_item ?? [];

      // 输出与草稿字段同形：读回后可以直接改字段再建成新草稿
      return jsonResult({
        action: 'get_article',
        articleId,
        articleCount: items.length,
        articles: items.map((item: any, index: number) => ({
          index,
          title: item.title ?? null,
          author: item.author || null,
          digest: item.digest || null,
          content: item.content ?? null,
          contentSourceUrl: item.content_source_url || null,
          thumbMediaId: item.thumb_media_id ?? null,
          thumbUrl: item.thumb_url ?? null,
          url: item.url ?? null,
          needOpenComment: item.need_open_comment ?? null,
          onlyFansCanComment: item.only_fans_can_comment ?? null,
          isDeleted: item.is_deleted ?? null,
        })),
      });
    }

    case 'delete': {
      const { articleId, index } = params;

      if (!articleId) {
        throw new Error('删除已发布文章需要 articleId（freepublish/get 返回的 article_id）');
      }
      // 文档：index 从 1 开始，省略或 0 会删除该消息下的全部文章
      if (index === undefined) {
        throw new Error('删除已发布文章必须显式提供 index（从 1 开始），以免误删多图文中的全部文章');
      }

      await apiClient.post('/cgi-bin/freepublish/delete', {
        article_id: articleId,
        index,
      }) as any;

      return jsonResult({
        action: 'delete',
        articleId,
        index,
        deleted: true,
      });
    }

    case 'list': {
      const { offset = 0, count = 20 } = params;

      const result = await apiClient.post('/cgi-bin/freepublish/batchget', {
        offset,
        count
      }) as any;

      // batchget 返回的是已成功发布的内容，不含 publish_status 字段
      const items = (result.item || []).map((item: any) => {
        const newsItems: any[] = item.content?.news_item || [];
        const firstArticle = newsItems[0] || {};

        return {
          articleId: item.article_id ?? null,
          title: firstArticle.title || null,
          author: firstArticle.author || null,
          articleCount: newsItems.length,
          deleted: firstArticle.is_deleted ?? null,
          url: firstArticle.url || null,
          updateTime: item.update_time ? new Date(item.update_time * 1000).toISOString() : null,
        };
      });

      return jsonResult({
        action: 'list',
        offset,
        count: items.length,
        itemCount: result.item_count ?? null,
        total: result.total_count ?? null,
        truncated: typeof result.total_count === 'number' ? result.total_count > offset + items.length : false,
        items,
      });
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/**
 * 发布工具处理器 (WechatToolContext)
 */
async function handlePublishTool(context: WechatToolContext): Promise<WechatToolResult> {
  const { args, apiClient } = context;
  const validatedArgs = publishToolSchema.parse(args);
  const { action, mediaId, publishId, articleId, index, offset, count } = validatedArgs;

  return handlePublishCore(action, { mediaId, publishId, articleId, index, offset, count }, apiClient);
}

/**
 * MCP发布工具处理器
 */
async function handlePublishMcpTool(args: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> {
  const validatedArgs = publishToolSchema.parse(args);
  const { action, mediaId, publishId, articleId, index, offset, count } = validatedArgs;

  return handlePublishCore(action, { mediaId, publishId, articleId, index, offset, count }, apiClient);
}

/**
 * 微信公众号发布工具
 */
export const publishTool: WechatToolDefinition = {
  name: 'wechat_publish',
  description: '管理微信公众号文章发布',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['submit', 'get', 'delete', 'list'],
        description: '操作类型',
      },
      mediaId: {
        type: 'string',
        description: '草稿 Media ID',
      },
      publishId: {
        type: 'string',
        description: '发布 ID',
      },
    },
    required: ['action'],
  },
  handler: handlePublishTool,
};

/**
 * MCP发布工具
 */
export const publishMcpTool: McpTool = {
  name: 'wechat_publish',
  description:
    '管理微信公众号文章发布（freepublish）。注意：自 2025 年 7 月起，个人主体、企业未认证主体已被回收发布接口权限，' +
    '公众号（原订阅号）需完成微信认证方可调用，服务号可直接调用。',
  inputSchema: {
    action: z.enum(['submit', 'get', 'get_article', 'delete', 'list']).describe('操作类型：submit(提交发布), get(查询状态), get_article(读回已发布文章), delete(删除已发布文章), list(发布列表)'),
    mediaId: z.string().optional().describe('草稿 Media ID（提交发布时必需）'),
    publishId: z.union([z.string(), z.number()]).transform(String).optional()
      .describe('发布 ID（查询状态时必需；submit 返回的数字可直接传入）'),
    articleId: z.string().optional().describe('已发布文章 ID（删除时必需，取自 get 的 articleId）'),
    index: z.number().int().min(1).optional().describe('要删除的文章序号（从 1 开始；删除时必需，避免误删全部）'),
    offset: z.number().optional().describe('偏移量（列表时使用）'),
    count: z.number().optional().describe('数量（列表时使用，1-20）'),
  },
  handler: handlePublishMcpTool,
};
