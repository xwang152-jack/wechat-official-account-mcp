import { z } from 'zod';
import { WechatToolResult, McpTool } from '../types.js';
import { WechatApiClient } from '../../wechat/api-client.js';
import FormData from 'form-data';
import path from 'path';
import { jsonResult } from '../json-result.js';

// 上传图文消息图片参数 Schema
const uploadImgToolSchema = z.object({
  filePath: z.string().optional(),
  fileData: z.string().optional(),
  fileName: z.string().optional(),
});

/**
 * 上传正文图片（/cgi-bin/media/uploadimg），返回微信 CDN 地址。
 * 公众号会过滤外链图片，正文里的 <img> 只能用这里拿到的地址。
 * 官方限制：jpg/png，1MB 以内；不占素材库额度，也无法删除。
 */
export async function uploadBodyImage(
  apiClient: WechatApiClient,
  fileBuffer: Buffer,
  fileName: string,
): Promise<{ url: string; fileName: string; fileSize: number; format: string }> {
  const fileSizeLimit = 1024 * 1024;
  const ext = path.extname(fileName).toLowerCase();
  if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
    throw new Error('正文图片仅支持jpg/png格式');
  }
  if (fileBuffer.length > fileSizeLimit) {
    throw new Error('正文图片大小不能超过1MB');
  }

  const formData = new FormData();
  formData.append('media', fileBuffer, {
    filename: fileName,
    contentType: ext === '.png' ? 'image/png' : 'image/jpeg'
  });

  const response = await apiClient.post('/cgi-bin/media/uploadimg', formData) as { url?: string; errcode?: number; errmsg?: string };
  if (response.errcode) {
    throw new Error(`微信API错误: ${response.errmsg} (${response.errcode})`);
  }
  if (!response.url) {
    throw new Error('微信未返回正文图片地址');
  }

  return {
    url: response.url,
    fileName,
    fileSize: fileBuffer.length,
    format: ext.substring(1),
  };
}

/**
 * 上传图文消息图片工具处理器
 */
async function handleUploadImgTool(args: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> {
  const { filePath, fileData, fileName } = uploadImgToolSchema.parse(args);

  let fileBuffer: Buffer;
  let actualFileName: string;

  if (filePath) {
    // 从文件路径读取（异步）
    const local = await apiClient.readLocalMedia(filePath, 1024 * 1024);
    fileBuffer = local.buffer;
    actualFileName = fileName || local.fileName;
  } else if (fileData) {
    fileBuffer = Buffer.from(fileData, 'base64');
    actualFileName = fileName || 'image.jpg';
  } else {
    throw new Error('文件路径或文件数据不能为空');
  }

  return jsonResult({ action: 'upload_img', ...(await uploadBodyImage(apiClient, fileBuffer, actualFileName)) });
}

/**
 * 微信公众号上传图文消息图片工具
 */
export const uploadImgTool: McpTool = {
  name: 'wechat_upload_img',
  description: '上传图文消息内所需的图片，不占用素材库限制',
  inputSchema: {
    filePath: z.string().optional().describe('stdio 下的本地图片路径；HTTP/SSE 请传 fileData'),
    fileData: z.string().optional().describe('base64编码的图片数据（与filePath二选一）'),
    fileName: z.string().optional().describe('文件名（可选，默认从路径提取或使用image.jpg）')
  },
  handler: handleUploadImgTool
};
