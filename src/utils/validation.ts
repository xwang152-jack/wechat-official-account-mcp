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
 * 草稿文章验证 Schema (增强版)
 * 兼容图文消息（news）与图片消息（newspic）
 * 注意：news 必须提供 thumbMediaId；newspic 必须提供 imageInfo。跨字段校验在工具层完成。
 */
export const draftArticleSchema = z.object({
  articleType: z.enum(['news', 'newspic']).optional(),
  title: articleTitleSchema,
  author: z.string().max(16, '作者名不能超过16个字符').optional(),
  digest: z.string().max(120, '摘要不能超过120个字符').optional(),
  content: articleContentSchema,
  contentSourceUrl: urlSchema,
  thumbMediaId: mediaIdSchema.optional(),
  showCoverPic: z.number().int().min(0).max(1).optional(),
  needOpenComment: z.number().int().min(0).max(1).optional(),
  onlyFansCanComment: z.number().int().min(0).max(1).optional(),
  imageInfo: imageInfoSchema.optional(),
  coverInfo: coverInfoSchema.optional(),
  productInfo: productInfoSchema.optional(),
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
