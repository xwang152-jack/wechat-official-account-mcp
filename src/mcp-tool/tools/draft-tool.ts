import { z } from 'zod';
import path from 'node:path';
import { WechatToolDefinition, McpTool, WechatApiClient, WechatToolContext, WechatToolResult } from '../types.js';
import {
  articleContentSchema,
  draftArticleInputSchema,
  draftArticlePatchSchema,
  draftArticleSchema,
  draftArticleShape,
  FILE_SIZE_LIMITS,
  imageSourceSchema,
  mediaIdSchema,
} from '../../utils/validation.js';
import { jsonResult } from '../json-result.js';
import { markdownToWechatHtml, type HostedImage } from '../markdown-article.js';
import { uploadBodyImage } from './upload-img-tool.js';

type ArticleFields = z.output<typeof draftArticleInputSchema>;
type CoverImage = z.output<typeof imageSourceSchema>;

/** 自动上传到微信的素材：正文图片与封面，建完草稿后回报给调用方复用 */
interface HostedAssets {
  images: HostedImage[];
  covers: Array<{ mediaId: string; url: string | null }>;
}

// 草稿工具参数 Schema
const draftToolSchema = z.object({
  action: z.enum(['add', 'update', 'get', 'delete', 'list', 'count']),
  mediaId: mediaIdSchema.optional(),
  index: z.number().int().min(0).optional(),
  articles: z.array(z.object(draftArticleShape)).max(8, '图文消息最多8篇').optional(),
  offset: z.number().int().min(0).optional(),
  count: z.number().int().min(1).max(20).optional(),
});

/**
 * 跨字段校验：news 必须有封面图，newspic 必须有图片列表
 */
function assertArticleShape(article: any) {
  const articleType = article.articleType || 'news';

  if (articleType === 'newspic') {
    if (!article.imageInfo?.imageList?.length) {
      throw new Error('图片消息（articleType: newspic）必须提供 imageInfo.imageList（最多20张，首张为封面）');
    }
    return;
  }

  if (!article.thumbMediaId) {
    throw new Error('图文消息（articleType: news）必须提供 thumbMediaId 作为封面图素材ID');
  }
}

/**
 * 把 Markdown 里的图片引用换成微信 CDN 地址。
 * 微信会过滤外链图片，所以除了本地文件和 data URI 一律拒绝，不让图片静默丢失。
 */
async function hostImage(apiClient: WechatApiClient, ref: string, baseDir?: string): Promise<string> {
  const dataUri = /^data:([a-z0-9.+-]+)\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(ref);
  if (dataUri) {
    const uploaded = await uploadBodyImage(apiClient, Buffer.from(dataUri[3], 'base64'), `image.${dataUri[2]}`);
    return uploaded.url;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
    throw new Error(
      `正文图片「${ref}」是外链：微信会过滤非本账号上传的图片。请改用本地文件路径（stdio）或 data URI`,
    );
  }

  // Markdown 里的路径常按 URL 规则转义过（空格写成 %20），先解码再按文件名找
  let fileName = ref;
  try {
    fileName = decodeURIComponent(ref);
  } catch {
    // 含有非法的百分号编码，按原样当文件名
  }
  const { buffer, fileName: actualName } = await apiClient
    .readLocalMedia(path.resolve(baseDir ?? '', fileName), 1024 * 1024)
    .catch((error: Error) => {
      throw new Error(`读取正文图片「${ref}」失败：${error.message}`);
    });
  return (await uploadBodyImage(apiClient, buffer, actualName)).url;
}

/** 封面必须是永久图片素材，所以这里不能复用正文图片的 uploadimg */
async function uploadCover(apiClient: WechatApiClient, cover: CoverImage): Promise<{ mediaId: string; url: string | null }> {
  const fileName = cover.fileName ?? (cover.filePath ? path.basename(cover.filePath) : 'cover.jpg');
  if (!/\.(jpe?g|png|gif|bmp)$/i.test(fileName)) {
    throw new Error('封面仅支持 jpg/png/gif/bmp 图片');
  }
  const media = cover.fileData !== undefined
    ? Buffer.from(cover.fileData, 'base64')
    : (await apiClient.readLocalMedia(cover.filePath!, FILE_SIZE_LIMITS.image)).buffer;
  if (media.length > FILE_SIZE_LIMITS.image) {
    throw new Error(`封面大小不能超过 ${FILE_SIZE_LIMITS.image / 1024 / 1024}MB`);
  }
  const uploaded = await apiClient.addPermanentMaterial({ type: 'image', media, fileName });
  return { mediaId: uploaded.mediaId, url: uploaded.url ?? null };
}

/**
 * 把一个已通过跨字段校验的文章变成可以直接发给微信的字段：
 * Markdown 转 HTML、正文图片与封面上传，都只在该字段出现时才发生。
 */
async function resolveArticle(
  input: ArticleFields,
  apiClient: WechatApiClient,
): Promise<{ article: ArticleFields; hosted?: HostedAssets }> {
  const { markdown, markdownFile, coverImage, ...rest } = input;
  const usesMarkdown = markdown !== undefined || markdownFile !== undefined;
  const usesCover = coverImage !== undefined;
  if (!usesMarkdown && !usesCover) return { article: input };

  const hosted: HostedAssets = { images: [], covers: [] };
  let article: ArticleFields = rest;

  if (usesMarkdown) {
    let source = markdown ?? '';
    let baseDir: string | undefined;
    if (markdownFile !== undefined) {
      const file = await apiClient.readLocalMedia(markdownFile, 1024 * 1024);
      source = file.buffer.toString('utf8');
      baseDir = path.dirname(file.resolvedPath);
    }
    const rendered = await markdownToWechatHtml(source, async (ref) => {
      const url = await hostImage(apiClient, ref, baseDir);
      hosted.images.push({ ref: ref.startsWith('data:') ? ref.split(';', 1)[0] : ref, url });
      return url;
    });
    // 内联样式会把正文撑长，微信的 2 万字符上限要在这里才知道是否超了
    article = { ...article, content: articleContentSchema.parse(rendered.html) };
  }

  if (usesCover) {
    const cover = await uploadCover(apiClient, coverImage);
    article = { ...article, thumbMediaId: cover.mediaId };
    hosted.covers.push({ mediaId: cover.mediaId, url: cover.url ?? null });
  }

  return { article, hosted };
}

function hostedSummary(resolved: Array<{ hosted?: HostedAssets }>) {
  if (!resolved.some((item) => item.hosted)) return {};
  return {
    images: resolved.flatMap((item) => item.hosted?.images ?? []),
    covers: resolved.flatMap((item) => item.hosted?.covers ?? []),
  };
}

/**
 * 将工具层驼峰参数映射为微信接口的下划线字段
 */
function formatDraftArticle(article: any) {
  const formatted: Record<string, any> = {
    article_type: article.articleType || 'news',
    title: article.title,
    author: article.author || '',
    digest: article.digest || '',
    content: article.content,
    content_source_url: article.contentSourceUrl || '',
    show_cover_pic: article.showCoverPic || 0,
    need_open_comment: article.needOpenComment || 0,
    only_fans_can_comment: article.onlyFansCanComment || 0,
  };

  if (article.thumbMediaId) {
    formatted.thumb_media_id = article.thumbMediaId;
  }

  if (article.imageInfo?.imageList?.length) {
    formatted.image_info = {
      image_list: article.imageInfo.imageList.map((img: any) => ({
        image_media_id: img.imageMediaId,
      })),
    };
  }

  if (article.coverInfo?.cropPercentList?.length) {
    formatted.cover_info = {
      crop_percent_list: article.coverInfo.cropPercentList.map((crop: any) => ({
        ratio: crop.ratio,
        x1: crop.x1,
        y1: crop.y1,
        x2: crop.x2,
        y2: crop.y2,
      })),
    };
  }

  if (article.productInfo?.footerProductInfo?.productKey) {
    formatted.product_info = {
      footer_product_info: {
        product_key: article.productInfo.footerProductInfo.productKey,
      },
    };
  }

  return formatted;
}

/** 微信文章字段 → 对应的调用方输入字段。合并更新时用它只保留调用方给出的字段 */
const ARTICLE_FIELD_SOURCE: Record<string, string> = {
  article_type: 'articleType',
  title: 'title',
  author: 'author',
  digest: 'digest',
  content: 'content',
  content_source_url: 'contentSourceUrl',
  show_cover_pic: 'showCoverPic',
  need_open_comment: 'needOpenComment',
  only_fans_can_comment: 'onlyFansCanComment',
  thumb_media_id: 'thumbMediaId',
  image_info: 'imageInfo',
  cover_info: 'coverInfo',
  product_info: 'productInfo',
};

/**
 * 草稿工具核心处理逻辑
 * 统一处理所有草稿相关操作
 */
async function handleDraftOperations(
  action: string,
  params: {
    mediaId?: string;
    index?: number;
    articles?: ArticleFields[];
    offset?: number;
    count?: number;
  },
  apiClient: WechatApiClient
): Promise<WechatToolResult> {
  switch (action) {
    case 'add': {
      const { articles } = params;

      if (!articles || articles.length === 0) {
        throw new Error('文章内容不能为空');
      }

      // 先校验全部文章的静态字段，再上传图片：正文图片上传后删不掉，不能白传
      const checked = articles.map((article) => draftArticleInputSchema.parse(article));
      const resolved = [];
      for (const article of checked) {
        resolved.push(await resolveArticle(article, apiClient));
      }
      const full = resolved.map(({ article }) => {
        const validated = draftArticleSchema.parse(article);
        assertArticleShape(validated);
        return validated;
      });

      const result = await apiClient.post('/cgi-bin/draft/add', {
        articles: full.map((article) => formatDraftArticle(article))
      }) as any;

      return jsonResult({
        action: 'add',
        mediaId: result.media_id,
        articleCount: articles.length,
        ...hostedSummary(resolved),
      });
    }

    case 'update': {
      const { mediaId, index, articles } = params;

      if (!mediaId) {
        throw new Error('草稿ID不能为空');
      }

      if (index === undefined) {
        throw new Error('更新草稿时必须提供文章索引 index');
      }

      if (!articles || articles.length !== 1) {
        throw new Error('更新草稿时必须提供且仅提供一篇文章内容');
      }

      const patch = draftArticlePatchSchema.parse(articles[0]);
      const updatedFields = Object.keys(patch).filter((key) => patch[key as keyof typeof patch] !== undefined);
      const { article: resolved, hosted } = await resolveArticle(patch, apiClient);
      // 以解析后的字段为准：调用方给的是 markdown / coverImage，落到微信字段上是 content / thumb_media_id
      const provided = new Set(Object.keys(resolved).filter((key) => resolved[key as keyof typeof resolved] !== undefined));

      // 微信的 update 是整篇覆盖：先取回当前文章，再把调用方给出的字段盖上去，
      // 这样只改标题不会把正文、封面清空
      const current = (await apiClient.post('/cgi-bin/draft/get', { media_id: mediaId }) as any).news_item as any[] | undefined;
      if (!current?.[index]) {
        throw new Error(`草稿中没有索引为 ${index} 的文章（共 ${current?.length ?? 0} 篇，index 从 0 开始）`);
      }
      const changes = Object.fromEntries(
        Object.entries(formatDraftArticle(resolved))
          .filter(([field]) => provided.has(ARTICLE_FIELD_SOURCE[field])),
      );
      const kept = Object.keys(ARTICLE_FIELD_SOURCE).filter((field) => field in current[index]);
      const merged = { ...Object.fromEntries(kept.map((field) => [field, current[index][field]])), ...changes };

      await apiClient.post('/cgi-bin/draft/update', {
        media_id: mediaId,
        index,
        articles: merged,
      }) as any;

      return jsonResult({
        action: 'update',
        mediaId,
        index,
        articleCount: 1,
        updatedFields,
        ...hostedSummary([{ hosted }]),
      });
    }

    case 'get': {
      const { mediaId } = params;

      if (!mediaId) {
        throw new Error('草稿ID不能为空');
      }

      const result = await apiClient.post('/cgi-bin/draft/get', {
        media_id: mediaId
      }) as any;

      // 输出与 draftArticleShape 同形，可直接回填 update
      const articles = result.news_item.map((item: any, index: number) => ({
        index,
        title: item.title ?? null,
        author: item.author || undefined,
        digest: item.digest || undefined,
        content: item.content ?? null,
        contentSourceUrl: item.content_source_url || undefined,
        thumbMediaId: item.thumb_media_id || undefined,
        showCoverPic: item.show_cover_pic ?? undefined,
        articleType: item.article_type ?? undefined,
        needOpenComment: item.need_open_comment ?? undefined,
        onlyFansCanComment: item.only_fans_can_comment ?? undefined,
        imageInfo: item.image_info?.image_list?.length
          ? { imageList: item.image_info.image_list.map((img: any) => ({ imageMediaId: img.image_media_id })) }
          : undefined,
        coverInfo: item.cover_info?.crop_percent_list?.length
          ? { cropPercentList: item.cover_info.crop_percent_list.map((crop: any) => ({
              ratio: crop.ratio, x1: crop.x1, y1: crop.y1, x2: crop.x2, y2: crop.y2,
            })) }
          : undefined,
        productInfo: item.product_info?.footer_product_info?.product_key
          ? { footerProductInfo: { productKey: item.product_info.footer_product_info.product_key } }
          : undefined,
        url: item.url ?? undefined,
      }));

      return jsonResult({
        action: 'get',
        mediaId,
        // draft/get 只返回 news_item，没有 create_time/update_time
        articleCount: articles.length,
        articles,
      });
    }

    case 'delete': {
      const { mediaId } = params;

      if (!mediaId) {
        throw new Error('草稿ID不能为空');
      }

      await apiClient.post('/cgi-bin/draft/delete', {
        media_id: mediaId
      }) as any;

      return jsonResult({
        action: 'delete',
        mediaId,
        deleted: true,
      });
    }

    case 'list': {
      const { offset = 0, count = 20 } = params;

      const result = await apiClient.post('/cgi-bin/draft/batchget', {
        offset,
        count
      }) as any;

      const items = result.item.map((item: any) => {
        const newsItems: any[] = item.content.news_item;
        const firstArticle = newsItems[0] || {};

        return {
          mediaId: item.media_id,
          title: firstArticle.title ?? null,
          author: firstArticle.author || null,
          articleCount: newsItems.length,
          // 文档里 update_time 在 item 层级；batchget 不返回 create_time
          updateTime: item.update_time ? new Date(item.update_time * 1000).toISOString() : null,
        };
      });

      return jsonResult({
        action: 'list',
        offset,
        count: items.length,
        total: result.total_count ?? null,
        truncated: typeof result.total_count === 'number' ? result.total_count > offset + items.length : false,
        items,
      });
    }

    case 'count': {
      const result = await apiClient.get('/cgi-bin/draft/count') as any;

      return jsonResult({
        action: 'count',
        totalCount: result.total_count ?? null,
      });
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/**
 * 草稿工具处理器 (WechatToolContext)
 */
async function handleDraftTool(context: WechatToolContext): Promise<WechatToolResult> {
  const { args, apiClient } = context;
  const validatedArgs = draftToolSchema.parse(args);
  const { action, mediaId, index, articles, offset, count } = validatedArgs;

  return handleDraftOperations(action, { mediaId, index, articles, offset, count }, apiClient);
}

/**
 * MCP草稿工具处理器 (直接参数)
 */
async function handleDraftMcpTool(args: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> {
  const validatedArgs = draftToolSchema.parse(args);
  const { action, mediaId, index, articles, offset, count } = validatedArgs;

  return handleDraftOperations(action, { mediaId, index, articles, offset, count }, apiClient);
}

/**
 * 微信公众号草稿管理工具
 */
export const draftTool: WechatToolDefinition = {
  name: 'wechat_draft',
  description: '管理微信公众号草稿',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'update', 'get', 'delete', 'list', 'count'],
        description: '操作类型',
      },
      mediaId: {
        type: 'string',
        description: '草稿 Media ID',
      },
      index: {
        type: 'number',
        description: '草稿文章索引（update 时必需）',
      },
    },
    required: ['action'],
  },
  handler: handleDraftTool,
};

/**
 * MCP草稿工具
 */
export const draftMcpTool: McpTool = {
  name: 'wechat_draft',
  description: '管理微信公众号草稿。支持图文消息（news）与图片消息（newspic），图片消息可挂商品卡片。',
  inputSchema: {
    action: z.enum(['add', 'update', 'get', 'delete', 'list', 'count']).describe('操作类型：add(创建), update(更新,只传要改的字段), get(获取), delete(删除), list(列表), count(统计)'),
    mediaId: mediaIdSchema.optional().describe('草稿 Media ID（get、update、delete 时必需）'),
    index: z.number().int().min(0).optional().describe('草稿中的文章索引，从 0 开始（update 时必需）'),
    articles: z.array(z.object(draftArticleShape)).optional().describe(
      '文章列表（add 时可传多篇；update 时必须且仅能传一篇，且只需给出要改的字段，标题必填、正文三选一这些规则只在 add 时生效）。' +
      '正文三选一：content（HTML）、markdown（自动排版并上传图片）、markdownFile（本地 Markdown 文件）。' +
      'articleType 省略时为 news，需提供 thumbMediaId 或 coverImage；传 newspic 时需提供 imageInfo.imageList。' +
      'coverInfo 控制封面裁剪，productInfo.footerProductInfo.productKey 在文末挂商品卡片。'
    ),
    offset: z.number().int().min(0).optional().describe('偏移量（列表时使用）'),
    count: z.number().int().min(1).max(20).optional().describe('数量（列表时使用，1-20）'),
  },
  handler: handleDraftMcpTool,
};
