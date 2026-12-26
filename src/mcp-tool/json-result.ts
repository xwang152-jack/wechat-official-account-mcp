import { WechatToolResult } from './types.js';
import { detectImageMimeType } from '../utils/validation.js';

/**
 * 统一的 JSON 返回
 *
 * 所有工具的结构化输出都必须经此产出：Claude 读取的是 content[].text，
 * 返回 JSON 而非散文才能让它可靠地解析字段、复用上一轮的 ID。
 *
 * 约定：
 *  - 数据字段用 camelCase
 *  - 缺省值用 null，不要省略键
 *  - 后续调用需要的 ID 必须出现在返回中
 *  - 列表类返回必须带上用于判断是否截断的计数字段
 */
export function jsonResult(data: Record<string, unknown>): WechatToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

/** 结构化的失败返回（工具内可预期失败，区别于抛异常） */
export function failureResult(message: string, detail?: Record<string, unknown>): WechatToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: message, ...detail }, null, 2) }],
  };
}

/**
 * 列表类返回请直接用 jsonResult，并带上 action 与 count/total/truncated：
 *
 *   return jsonResult({ action: 'list', count: items.length, total, truncated: total > items.length, items });
 *
 * 不提供 listResult 包装——它无法携带 action 字段，而「每个返回都含 action」
 * 是比省几行更重要的约定。
 */

/** 可内联返回的图片上限：Base64 之后不超过 5MB，这是多数模型接口的单图上限 */
const INLINE_IMAGE_LIMIT = 3.5 * 1024 * 1024;
const INLINE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/**
 * 读取图片类素材的统一出口：图片以 MCP image 内容随结果返回，调用方能直接看到图。
 * 语音等二进制没有对应的 MCP 内容类型，bmp 与超过上限的图片也无法内联，
 * 这些一律如实标记为不支持，不能看起来像成功。
 */
export function imageResult(
  meta: Record<string, unknown>,
  file: { buffer: Buffer; contentType: string },
): WechatToolResult {
  const declared = file.contentType.split(';')[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  const mimeType = INLINE_IMAGE_TYPES.has(declared) ? declared : detectImageMimeType(file.buffer);

  if (!mimeType || !INLINE_IMAGE_TYPES.has(mimeType)) {
    return failureResult('该素材不是可内联返回的图片（支持 jpeg/png/gif/webp）', {
      ...meta,
      supported: false,
      contentType: file.contentType || mimeType || null,
    });
  }
  if (file.buffer.length > INLINE_IMAGE_LIMIT) {
    return failureResult(`图片有 ${file.buffer.length} 字节，超过内联返回上限 ${INLINE_IMAGE_LIMIT} 字节`, {
      ...meta,
      supported: false,
      mimeType,
      size: file.buffer.length,
    });
  }

  return {
    content: [
      { type: 'text', text: JSON.stringify({ ...meta, type: 'image', mimeType, size: file.buffer.length }, null, 2) },
      { type: 'image', data: file.buffer.toString('base64'), mimeType },
    ],
  };
}
