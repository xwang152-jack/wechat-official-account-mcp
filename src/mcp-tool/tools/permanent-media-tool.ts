import { z } from 'zod';
import { WechatToolResult, McpTool } from '../types.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import FormData from 'form-data';
import { FILE_SIZE_LIMITS, draftArticleSchema } from '../../utils/validation.js';
import { jsonResult, failureResult } from '../json-result.js';

// 永久素材工具参数Schema
const permanentMediaToolSchema = z.object({
  action: z.enum(['add', 'update', 'get', 'delete', 'list', 'count']),
  type: z.enum(['image', 'voice', 'video', 'thumb', 'news']).optional(),
  mediaId: z.string().optional(),
  index: z.number().int().min(0).optional(),
  filePath: z.string().optional(),
  fileData: z.string().optional(),
  fileName: z.string().optional(),
  title: z.string().optional(),
  introduction: z.string().optional(),
  articles: z.array(draftArticleSchema).min(1).max(8).optional(),
  offset: z.number().optional(),
  count: z.number().optional(),
});

function formatNewsArticle(article: any) {
  return {
    title: article.title,
    author: article.author || '',
    digest: article.digest || '',
    content: article.content,
    content_source_url: article.contentSourceUrl || '',
    thumb_media_id: article.thumbMediaId,
    show_cover_pic: article.showCoverPic || 0,
    need_open_comment: article.needOpenComment || 0,
    only_fans_can_comment: article.onlyFansCanComment || 0,
  };
}

/**
 * 永久素材工具处理器
 */
async function handlePermanentMediaTool(args: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> {
  const validated = permanentMediaToolSchema.parse(args);
  const { action } = validated;

  switch (action) {
    case 'add': {
      const { type, filePath, fileData, fileName, title, introduction, articles } = validated;

      if (!type) {
        throw new Error('素材类型不能为空');
      }

      if (type === 'news') {
        if (!articles || articles.length === 0) {
          throw new Error('上传永久图文素材时 articles 不能为空');
        }

        // /cgi-bin/material/add_news 只接受 news 文章，且每篇必须有封面；
        // 允许 newspic 会静默丢掉 image_info，缺封面则被微信以 40007 拒绝。
        articles.forEach((article, i) => {
          if (article.articleType === 'newspic' || article.imageInfo) {
            throw new Error(`第 ${i + 1} 篇是图片消息（newspic），永久图文素材接口只支持 news；请改用草稿接口创建`);
          }
          if (!article.thumbMediaId) {
            throw new Error(`第 ${i + 1} 篇缺少 thumbMediaId（news 文章必须提供封面永久素材 ID）`);
          }
        });

        const result = await apiClient.addNews(articles.map((article) => formatNewsArticle(article)));

        return jsonResult({
          action: 'add',
          type: 'news',
          mediaId: result.mediaId,
          articleCount: articles.length,
          url: null,
        });
      }

      if (!fileData && !filePath) {
        throw new Error('文件数据或文件路径不能为空');
      }

      // 准备文件数据
      let mediaBuffer: Buffer;
      let actualFileName: string;

      if (fileData) {
        // 如果提供了base64数据
        mediaBuffer = Buffer.from(fileData, 'base64');
        actualFileName = fileName || `media.${type === 'image' ? 'jpg' : type === 'voice' ? 'mp3' : type === 'video' ? 'mp4' : 'jpg'}`;
      } else if (filePath) {
        // 如果提供了文件路径（异步读取）
        const local = await apiClient.readLocalMedia(filePath, FILE_SIZE_LIMITS[type]);
        mediaBuffer = local.buffer;
        actualFileName = fileName || local.fileName;
      } else {
        throw new Error('无效的文件数据');
      }
      if (mediaBuffer.length > FILE_SIZE_LIMITS[type]) {
        throw new Error(`文件大小不能超过 ${FILE_SIZE_LIMITS[type]} 字节`);
      }

      const result = await apiClient.post(
        `/cgi-bin/material/add_material?type=${type}`,
        (() => {
          const formData = new FormData();
          formData.append('media', mediaBuffer, actualFileName);

          // 视频素材需要描述信息
          if (type === 'video' && (title || introduction)) {
            const description = {
              title: title || '视频标题',
              introduction: introduction || '视频简介'
            };
            formData.append('description', JSON.stringify(description));
          }

          return formData;
        })()
      ) as any;

      return jsonResult({
        action: 'add',
        type,
        mediaId: result.media_id,
        url: result.url ?? null,
        fileName: actualFileName,
      });
    }

    case 'update': {
      const { mediaId, index, articles } = validated;

      if (!mediaId) {
        throw new Error('素材ID不能为空');
      }

      if (index === undefined) {
        throw new Error('更新永久图文素材时必须提供文章索引 index');
      }

      if (!articles || articles.length !== 1) {
        throw new Error('更新永久图文素材时必须提供且仅提供一篇文章内容');
      }

      await apiClient.post('/cgi-bin/material/update_news', {
        media_id: mediaId,
        index,
        articles: formatNewsArticle(articles[0]),
      }) as any;

      return jsonResult({
        action: 'update',
        mediaId,
        index,
        updated: true,
      });
    }

    case 'get': {
      const { mediaId } = validated;

      if (!mediaId) {
        throw new Error('素材ID不能为空');
      }

      const result: any = await apiClient.getPermanentMaterial(mediaId);

      // 文档：图片/语音/缩略图直接返回素材二进制内容，只能如实说明工具通道不传文件
      if (result.binary) {
        return failureResult('图片/语音/缩略图类永久素材返回二进制流，当前工具通道不返回文件内容', {
          action: 'get',
          mediaId,
          supported: false,
        });
      }

      // 图文素材
      if (result.news_item) {
        return jsonResult({
          action: 'get',
          mediaId,
          type: 'news',
          newsItems: result.news_item.map((item: any) => ({
            title: item.title,
            author: item.author || null,
            digest: item.digest || null,
            url: item.url ?? null,
            thumbUrl: item.thumb_url ?? null,
            thumbMediaId: item.thumb_media_id ?? null,
          })),
        });
      }

      // 视频素材返回 title/description/down_url
      if (result.down_url !== undefined || result.title !== undefined) {
        return jsonResult({
          action: 'get',
          mediaId,
          type: 'video',
          title: result.title ?? null,
          description: result.description ?? null,
          downUrl: result.down_url ?? null,
        });
      }

      return jsonResult({
        action: 'get',
        mediaId,
        type: result.type ?? null,
        url: result.url ?? null,
      });
    }

    case 'delete': {
      const { mediaId: deleteMediaId } = validated;

      if (!deleteMediaId) {
        throw new Error('素材ID不能为空');
      }

      await apiClient.post('/cgi-bin/material/del_material', {
        media_id: deleteMediaId
      }) as any;

      return jsonResult({
        action: 'delete',
        mediaId: deleteMediaId,
        deleted: true,
      });
    }

    case 'list': {
      const { type: listType, offset = 0, count = 20 } = validated;

      if (!listType) {
        throw new Error('素材类型不能为空');
      }
      if (listType === 'thumb') {
        throw new Error('batchget_material 只支持 image/voice/video/news，缩略图不能单独列出');
      }
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        throw new Error('count 必须在 1~20 之间');
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('offset 必须是非负整数');
      }

      const result = await apiClient.post('/cgi-bin/material/batchget_material', {
        type: listType,
        offset,
        count
      }) as any;

      if (listType === 'news') {
        // 图文素材列表
        return jsonResult({
          action: 'list',
          type: 'news',
          total: result.total_count,
          count: result.item.length,
          offset,
          truncated: offset + result.item.length < result.total_count,
          items: result.item.map((item: any) => ({
            mediaId: item.media_id,
            updateTime: item.update_time ? new Date(item.update_time * 1000).toISOString() : null,
            articles: (item.content?.news_item ?? []).map((article: any) => ({
              title: article.title,
              digest: article.digest ?? null,
              url: article.url ?? null,
              thumbUrl: article.thumb_url ?? null,
            })),
          })),
        });
      } else {
        // 其他类型素材列表
        return jsonResult({
          action: 'list',
          type: listType,
          total: result.total_count,
          count: result.item.length,
          offset,
          truncated: offset + result.item.length < result.total_count,
          items: result.item.map((item: any) => ({
            mediaId: item.media_id,
            name: item.name ?? null,
            updateTime: item.update_time ? new Date(item.update_time * 1000).toISOString() : null,
            url: item.url ?? null,
          })),
        });
      }
    }

    case 'count': {
      const result = await apiClient.get('/cgi-bin/material/get_materialcount') as any;

      return jsonResult({
        action: 'count',
        image: result.image_count,
        voice: result.voice_count,
        video: result.video_count,
        news: result.news_count,
      });
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/**
 * 微信公众号永久素材工具
 */
export const permanentMediaTool: McpTool = {
  name: 'wechat_permanent_media',
  description:
    '管理微信公众号永久素材，支持添加、更新、获取、删除、列表和统计操作。' +
    '注意：type=news 的 add 与 update 走旧的图文素材接口，官方将下线；新流程请用 wechat_draft 的 add/update。',
  inputSchema: {
    action: z.enum(['add', 'update', 'get', 'delete', 'list', 'count']).describe('操作类型：add-添加素材, update-更新永久图文素材, get-获取素材, delete-删除素材, list-获取素材列表, count-获取素材总数'),
    type: z.enum(['image', 'voice', 'video', 'thumb', 'news']).optional().describe('素材类型：image-图片, voice-语音, video-视频, thumb-缩略图, news-图文素材'),
    mediaId: z.string().optional().describe('媒体文件ID（get、update 和 delete 操作必需）'),
    index: z.number().int().min(0).optional().describe('图文文章索引（update 操作必需）'),
    filePath: z.string().optional().describe('stdio 下添加文件时的本地路径；HTTP/SSE 请传 fileData'),
    fileData: z.string().optional().describe('Base64编码的文件数据（非 news 类型 add 操作可选，与filePath二选一）'),
    fileName: z.string().optional().describe('文件名（非 news 类型 add 操作可选）'),
    title: z.string().optional().describe('视频素材的标题（video 类型 add 操作必需）'),
    introduction: z.string().optional().describe('视频素材的描述（video 类型 add 操作必需）'),
    articles: z.array(z.object({
      title: z.string().describe('文章标题'),
      author: z.string().optional().describe('作者'),
      digest: z.string().optional().describe('摘要'),
      content: z.string().describe('文章内容'),
      contentSourceUrl: z.string().optional().describe('原文链接'),
      thumbMediaId: z.string().describe('封面图片媒体ID'),
      showCoverPic: z.number().optional().describe('是否显示封面图片'),
      needOpenComment: z.number().optional().describe('是否开启评论'),
      onlyFansCanComment: z.number().optional().describe('是否仅粉丝可评论'),
    })).optional().describe('图文文章列表（news 类型 add 时可传多篇，update 时必须且仅能传一篇）'),
    offset: z.number().optional().describe('从全部素材中的该偏移位置开始返回（list操作可选，默认0）'),
    count: z.number().optional().describe('返回素材的数量（list操作可选，默认20，最大20）')
  },
  handler: handlePermanentMediaTool
};
