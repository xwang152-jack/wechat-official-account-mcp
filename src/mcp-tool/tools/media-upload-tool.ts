import { WechatApiClient } from '../../wechat/api-client.js';
import { WechatToolResult, McpTool } from '../types.js';
import { z } from 'zod';
import FormData from 'form-data';
import { mediaIdSchema, FILE_SIZE_LIMITS, validateFilePath } from '../../utils/validation.js';
import { jsonResult, failureResult } from '../json-result.js';

// 媒体上传工具参数Schema
const mediaUploadToolSchema = z.object({
  action: z.enum(['upload', 'get', 'list']),
  type: z.enum(['image', 'voice', 'video', 'thumb']).optional(),
  filePath: z.string().max(512, '文件路径过长').optional(),
  fileData: z.string().max(10485760, '文件数据过大').optional(), // 10MB base64 限制
  fileName: z.string().max(256, '文件名过长').optional(),
  mediaId: mediaIdSchema.optional(),
  title: z.string().max(64, '标题过长').optional(), // 视频素材的标题
  introduction: z.string().max(512, '描述过长').optional(), // 视频素材的描述
});

/**
 * 素材上传工具处理器
 */
async function handleMediaUploadTool(args: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> {
  const { action, type, filePath, fileData, fileName, mediaId, title, introduction } = mediaUploadToolSchema.parse(args);

  switch (action) {
    case 'upload': {
      if (!type) {
        throw new Error('Media type is required for upload');
      }

      if (!filePath && !fileData) {
        throw new Error('Either filePath or fileData is required for upload');
      }

      let uploadData: Buffer;
      let uploadFileName: string;

      if (fileData) {
        // 从 base64 数据上传
        uploadData = Buffer.from(fileData, 'base64');
        uploadFileName = fileName || `media.${type === 'image' ? 'jpg' : type === 'voice' ? 'mp3' : type === 'video' ? 'mp4' : 'jpg'}`;
      } else {
        // 从文件路径上传
        const resolvedPath = validateFilePath(filePath!);
        const { readFile } = await import('fs/promises');
        uploadData = await readFile(resolvedPath);
        uploadFileName = fileName || resolvedPath.split('/').pop() || 'media';
      }

      // 验证文件大小
      const fileSizeLimit = FILE_SIZE_LIMITS[type];
      if (uploadData.length > fileSizeLimit) {
        const maxSizeMB = (fileSizeLimit / (1024 * 1024)).toFixed(2);
        const actualSizeMB = (uploadData.length / (1024 * 1024)).toFixed(2);
        throw new Error(`文件大小超过限制。最大允许: ${maxSizeMB}MB, 实际大小: ${actualSizeMB}MB`);
      }

      // 准备表单数据
      const formData = new FormData();
      formData.append('media', uploadData, uploadFileName);

      // 视频素材需要描述信息
      if (type === 'video' && (title || introduction)) {
        const description = {
          title: title || '视频标题',
          introduction: introduction || '视频简介'
        };
        formData.append('description', JSON.stringify(description));
      }

      const result = await apiClient.post(
        `/cgi-bin/media/upload?type=${type}`,
        formData
      ) as any;

      // 保存到本地存储
      const storageManager = apiClient.getAuthManager().getStorageManager();
      await storageManager.saveMedia({
        mediaId: result.media_id,
        type: result.type as 'image' | 'voice' | 'video' | 'thumb',
        createdAt: result.created_at * 1000,
        url: uploadFileName
      });

      return jsonResult({
        action: 'upload',
        mediaId: result.media_id,
        type: result.type,
        fileName: uploadFileName,
        createdAt: result.created_at ? new Date(result.created_at * 1000).toISOString() : null,
        url: null,
      });
    }

    case 'get': {
      // 该接口返回二进制流，工具通道只能回传文本，不能假装下载成功
      return failureResult('临时素材下载返回二进制流，当前工具通道不支持', {
        action: 'get',
        mediaId: mediaId ?? null,
        supported: false,
        reason: '临时素材 3 天后失效，长期使用请改用永久素材',
      });
    }

    case 'list': {
      // 微信没有“列出临时素材”的接口，不能返回 count:0 让调用方误以为素材为空
      return failureResult('微信没有临时素材列表接口', {
        action: 'list',
        supported: false,
        reason: '临时素材 3 天后失效，长期使用请改用永久素材',
      });
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/**
 * 微信公众号临时素材工具
 */
export const mediaUploadTool: McpTool = {
  name: 'wechat_media_upload',
  description: '上传和管理微信公众号临时素材（图片、语音、视频、缩略图）',
  inputSchema: {
    action: z.enum(['upload', 'get', 'list']).describe('操作类型：upload-上传素材, get-获取素材, list-列表素材'),
    type: z.enum(['image', 'voice', 'video', 'thumb']).optional().describe('素材类型：image-图片, voice-语音, video-视频, thumb-缩略图'),
    filePath: z.string().optional().describe('本地文件路径（upload操作可选）'),
    fileData: z.string().optional().describe('Base64编码的文件数据（upload操作可选，与filePath二选一）'),
    fileName: z.string().optional().describe('文件名（upload操作可选）'),
    mediaId: z.string().optional().describe('媒体文件ID（get操作必需）'),
    title: z.string().optional().describe('视频素材的标题（video类型upload操作可选）'),
    introduction: z.string().optional().describe('视频素材的描述（video类型upload操作可选）')
  },
  handler: handleMediaUploadTool
};
