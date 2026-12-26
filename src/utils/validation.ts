import { z } from 'zod';
import path from 'path';
import { constants, realpathSync, statSync } from 'fs';
import { open } from 'node:fs/promises';

/**
 * 文件类型白名单
 */
export const ALLOWED_MEDIA_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/bmp',
  'audio/mp3',
  'audio/mpeg',
  'audio/amr',
  'audio/wav',
  'audio/wma',
  'video/mp4',
] as const;

/**
 * 文件大小限制 (字节)
 */
export const FILE_SIZE_LIMITS = {
  image: 10 * 1024 * 1024, // 10MB（永久素材文档；临时素材同理）
  voice: 2 * 1024 * 1024, // 2MB
  video: 10 * 1024 * 1024, // 10MB
  thumb: 64 * 1024, // 64KB
} as const;

/**
 * URL 验证正则
 */
const URL_REGEX = /^https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)$/;

/**
 * 危险的 HTML 标签列表。
 * 只按标签匹配：之前的 /javascript:/i 和 /on\w+\s*=/i 会误伤正文
 * （如 "options=bar" 被改成 "optibar"），而微信编辑器本身会去除 JS。
 */
const DANGEROUS_HTML_PATTERNS = [
  // 闭合标签允许 </script > 这类写法；未闭合时按 HTML 解析语义吞到结尾
  /<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi,
  /<iframe\b[^>]*>[\s\S]*?(?:<\/iframe\s*>|$)/gi,
  /<embed\b[^>]*>/gi,
  /<object\b[^>]*>[\s\S]*?(?:<\/object\s*>|$)/gi,
];

/**
 * 检查 HTML 内容是否包含危险代码
 */
export function sanitizeHtmlContent(content: string): string {
  let sanitized = content;

  // 移除危险的 HTML 标签和属性
  DANGEROUS_HTML_PATTERNS.forEach(pattern => {
    sanitized = sanitized.replace(pattern, '');
  });

  return sanitized;
}

/**
 * 校验并规范化本地文件路径，只允许真实存在的普通文件。
 *
 * 拒绝 .. 段、隐藏文件/目录（.env、.ssh、data/.secret-key 等凭据）和系统目录；
 * 先用 realpath 解析再判断，符号链接无法绕过。
 */
export function validateFilePath(filePath: string): string {
  if (filePath.split(/[\\/]+/).includes('..')) {
    throw new Error('文件路径不允许包含父目录引用 (..)');
  }

  let resolved: string;
  try {
    resolved = realpathSync(path.resolve(filePath));
  } catch {
    throw new Error(`文件不存在或无法访问: ${filePath}`);
  }

  // 任一隐藏段都拒绝，覆盖 ~/.ssh、~/.aws、项目 .env 与 data/.secret-key
  if (resolved.split(path.sep).some(part => part.startsWith('.'))) {
    throw new Error('不允许访问隐藏文件或隐藏目录');
  }

  // /var 在 macOS 上 realpath 为 /private/var，两个前缀都登记
  const systemDirs = [
    '/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/private/etc',
    '/var/run/secrets', '/private/var/run/secrets',
  ];
  if (systemDirs.some(dir => resolved === dir || resolved.startsWith(`${dir}${path.sep}`))) {
    throw new Error('不允许访问系统目录');
  }

  let isFile: boolean;
  try {
    isFile = statSync(resolved).isFile();
  } catch {
    throw new Error(`文件不存在或无法访问: ${filePath}`);
  }
  if (!isFile) {
    throw new Error('路径必须指向普通文件');
  }

  return resolved;
}

export async function readLocalFile(filePath: string, maxBytes: number) {
  const resolvedPath = validateFilePath(filePath);
  const handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('路径必须指向普通文件');
    }
    if (stat.size > maxBytes) {
      throw new Error(`文件大小不能超过 ${maxBytes} 字节`);
    }
    // 多读一字节以发现读取期间增长的文件，内存使用仍受上限约束。
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > stat.size) {
      throw new Error('文件在读取期间发生变化');
    }
    return { resolvedPath, buffer: buffer.subarray(0, size) };
  } finally {
    await handle.close();
  }
}

/**
 * 验证 URL 格式
 */
export function isValidUrl(url: string): boolean {
  if (!url || url.trim() === '') {
    return false;
  }
  return URL_REGEX.test(url);
}

/**
 * 验证文件类型
 */
export function isValidMediaType(mimeType: string): boolean {
  return (ALLOWED_MEDIA_TYPES as readonly string[]).includes(mimeType);
}

/** 按文件头判断图片格式；不是图片返回 null */
export function detectImageMimeType(buffer: Buffer): string | null {
  const startsWith = (bytes: number[]) => bytes.every((byte, index) => buffer[index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  // webp 的文件头是 RIFF，第 8–11 字节才是 WEBP
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (startsWith([0x42, 0x4d])) return 'image/bmp';
  return null;
}

/**
 * 验证文件大小
 */
export function isValidFileSize(size: number, type: 'image' | 'voice' | 'video' | 'thumb'): boolean {
  return size <= FILE_SIZE_LIMITS[type];
}

/**
 * 文章标题验证 - 限制长度和特殊字符
 */
export const articleTitleSchema = z.string()
  .min(1, '标题不能为空')
  .max(32, '标题不能超过32个字符')
  .transform(val => val.trim());

/**
 * 文章内容验证 - 检测和清理危险HTML
 */
export const articleContentSchema = z.string()
  .min(1, '内容不能为空')
  .max(19999, '内容必须少于20000字符')
  .refine(val => Buffer.byteLength(val, 'utf8') < 1024 * 1024, '内容必须小于1M')
  .transform(val => sanitizeHtmlContent(val));

/**
 * URL 验证 Schema
 */
export const urlSchema = z.string()
  .optional()
  .refine(val => !val || isValidUrl(val), 'URL格式不正确');

/**
 * Media ID 验证
 */
export const mediaIdSchema = z.string()
  .min(1, 'Media ID不能为空')
  .max(128, 'Media ID长度不正确');

/**
 * 封面裁剪比例
 * 图文消息（news）仅支持 2.35_1、1_1；图片消息（newspic）额外支持 16_9
 */
export const coverRatioSchema = z.enum(['2.35_1', '1_1', '16_9']);

/**
 * 封面裁剪信息
 * 以图片左上角(0,0)、右下角(1,1)建立平面坐标系
 */
export const coverInfoSchema = z.object({
  cropPercentList: z.array(z.object({
    ratio: coverRatioSchema,
    x1: z.string().optional(),
    y1: z.string().optional(),
    x2: z.string().optional(),
    y2: z.string().optional(),
  })).optional(),
});

/**
 * 图片消息（newspic）图片列表，最多20张，首张即为封面图
 */
export const imageInfoSchema = z.object({
  imageList: z.array(z.object({
    imageMediaId: mediaIdSchema,
  }))
    .min(1, '图片消息至少需要1张图片')
    .max(20, '图片消息最多20张图片'),
});

/**
 * 商品卡片信息（带货），文末插入商品
 */
export const productInfoSchema = z.object({
  footerProductInfo: z.object({
    productKey: z.string().min(1, '商品key不能为空'),
  }).optional(),
});

/**
 * 图片来源：本地文件（stdio）或 Base64（HTTP/SSE）
 * 与素材工具的 filePath / fileData / fileName 命名保持一致
 */
export const imageSourceSchema = z.object({
  filePath: z.string().min(1).optional().describe('本地图片路径（仅 stdio；HTTP/SSE 请传 fileData）'),
  fileData: z.string().min(1).optional().describe('Base64 编码的图片数据（与 filePath 二选一）'),
  fileName: z.string().optional().describe('文件名；用 fileData 时靠它判断图片格式'),
}).refine((source) => source.filePath !== undefined || source.fileData !== undefined, 'filePath 与 fileData 至少提供一个');

/**
 * 草稿文章里除正文来源与封面以外的字段。
 * 必填性由具体场景约束（新建要标题，更新可以只改摘要），这里只管每个字段自身的格式。
 */
export const draftArticleMetaSchema = z.object({
  articleType: z.enum(['news', 'newspic']).optional().describe('文章类型：news 图文消息（默认）或 newspic 图片消息'),
  title: articleTitleSchema.optional().describe('标题，不超过 32 字（新建草稿时必填）'),
  author: z.string().max(16, '作者名不能超过16个字符').optional().describe('作者，不超过 16 字'),
  digest: z.string().max(120, '摘要不能超过120个字符').optional().describe('摘要，不超过 120 字；不填时微信取正文前 54 字'),
  contentSourceUrl: urlSchema.describe('「阅读原文」跳转链接'),
  showCoverPic: z.number().int().min(0).max(1).optional().describe('是否在正文顶部显示封面：0 否（默认）、1 是'),
  needOpenComment: z.number().int().min(0).max(1).optional().describe('是否打开评论：0 否（默认）、1 是'),
  onlyFansCanComment: z.number().int().min(0).max(1).optional().describe('是否仅粉丝可评论：0 否（默认）、1 是'),
  imageInfo: imageInfoSchema.optional().describe('图片消息（newspic）的图片列表，最多 20 张，首张为封面'),
  coverInfo: coverInfoSchema.optional().describe('封面裁剪区域'),
  productInfo: productInfoSchema.optional().describe('文末商品卡片'),
});

const ARTICLE_SOURCE_FIELDS = {
  content: articleContentSchema.optional().describe(
    '正文 HTML，与 markdown、markdownFile 三选一。图片地址必须来自 upload_img 的上传结果，外链会被微信过滤；只认内联样式',
  ),
  markdown: z.string().min(1, 'Markdown 不能为空').max(1024 * 1024, 'Markdown 不能超过 1MB').optional().describe(
    'Markdown 正文，与 content、markdownFile 三选一。服务端转成内联样式 HTML，图片自动上传；图片只支持本地路径或 data URI',
  ),
  markdownFile: z.string().min(1).optional().describe(
    '本地 Markdown 文件路径（仅 stdio），与 content、markdown 二选一；图片相对路径按该文件所在目录解析',
  ),
};

const ARTICLE_COVER_FIELDS = {
  thumbMediaId: mediaIdSchema.optional().describe('封面：永久图片素材的 mediaId（图文消息必填；与 coverImage 二选一）'),
  coverImage: imageSourceSchema.optional().describe('封面图片：自动上传为永久素材并用作封面（与 thumbMediaId 二选一）'),
};

const sourceCount = (article: Record<string, unknown>) =>
  (['content', 'markdown', 'markdownFile'] as const).filter((key) => article[key] !== undefined).length;

/** 对外注册用的宽松形态：每个字段都可选，必填性在 handler 里按 add / update 分别校验 */
export const draftArticleShape = {
  ...draftArticleMetaSchema.shape,
  ...ARTICLE_SOURCE_FIELDS,
  ...ARTICLE_COVER_FIELDS,
};

/** 新建草稿时的文章：标题必填，正文来源三选一 */
export const draftArticleInputSchema = z.object(draftArticleShape)
  .refine((article) => sourceCount(article) === 1, 'content（HTML）、markdown、markdownFile 必须且只能提供一个')
  .refine((article) => article.title !== undefined, '标题不能为空')
  .refine((article) => !(article.thumbMediaId !== undefined && article.coverImage !== undefined), 'thumbMediaId 与 coverImage 只能提供一个');

/** 更新草稿时的文章：只传要改的字段，没传的保持原样 */
export const draftArticlePatchSchema = z.object(draftArticleShape)
  .refine((article) => Object.values(article).some((value) => value !== undefined), '至少提供一个要修改的字段')
  .refine((article) => sourceCount(article) <= 1, 'content（HTML）、markdown、markdownFile 只能提供一个')
  .refine((article) => !(article.thumbMediaId !== undefined && article.coverImage !== undefined), 'thumbMediaId 与 coverImage 只能提供一个');

/**
 * 校验后的完整文章
 * 兼容图文消息（news）与图片消息（newspic）；永久图文素材也用它校验。
 * 注意：news 必须提供 thumbMediaId；newspic 必须提供 imageInfo。跨字段校验在工具层完成。
 */
export const draftArticleSchema = draftArticleMetaSchema.extend({
  title: articleTitleSchema,
  content: articleContentSchema,
  thumbMediaId: mediaIdSchema.optional(),
});

/**
 * 文件上传验证 Schema
 */
export const fileUploadSchema = z.object({
  type: z.enum(['image', 'voice', 'video', 'thumb']),
  fileType: z.string().refine(val => isValidMediaType(val), '不支持的文件类型'),
  fileSize: z.number().positive('文件大小必须大于0'),
});

/**
 * App ID 验证
 */
export const appIdSchema = z.string()
  .min(1, 'App ID不能为空')
  .max(32, 'App ID长度不正确')
  .regex(/^wx[a-z0-9]{16}$/i, 'App ID格式不正确,应为wx开头的18位字符');

/**
 * App Secret 验证
 */
export const appSecretSchema = z.string()
  .min(1, 'App Secret不能为空')
  .max(64, 'App Secret长度不正确')
  .regex(/^[a-f0-9]{32}$/i, 'App Secret格式不正确,应为32位十六进制字符');
