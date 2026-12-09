import { WechatToolDefinition, McpTool } from '../types.js';
import { authTool, authMcpTool } from './auth-tool.js';
import { mediaUploadTool } from './media-upload-tool.js';
import { uploadImgTool } from './upload-img-tool.js';
import { permanentMediaTool } from './permanent-media-tool.js';
import { draftTool, draftMcpTool } from './draft-tool.js';
import { publishTool, publishMcpTool } from './publish-tool.js';
import { userMcpTool } from './user-tool.js';
import { tagMcpTool } from './tag-tool.js';
import { menuMcpTool } from './menu-tool.js';
import { templateMsgMcpTool } from './template-msg-tool.js';
import { customerServiceMcpTool } from './customer-service-tool.js';
import { statisticsMcpTool } from './statistics-tool.js';
import { autoReplyMcpTool } from './auto-reply-tool.js';
import { massSendMcpTool } from './mass-send-tool.js';
import { subscribeMsgMcpTool } from './subscribe-msg-tool.js';
import { qrcodeMcpTool } from './qrcode-tool.js';
import { shortUrlMcpTool } from './short-url-tool.js';
import { commentMcpTool } from './comment-tool.js';
import { blacklistMcpTool } from './blacklist-tool.js';
import { kfAccountMcpTool } from './kf-account-tool.js';
import { accountMcpTool } from './account-tool.js';
import { productCardMcpTool } from './product-card-tool.js';

/**
 * 所有微信公众号 MCP 工具
 */
export const wechatTools: WechatToolDefinition[] = [
  authTool,
  draftTool,
  publishTool,
];

/**
 * MCP工具列表
 */
export const mcpTools: McpTool[] = [
  // 基础功能
  authMcpTool,
  draftMcpTool,
  publishMcpTool,
  permanentMediaTool,
  mediaUploadTool,
  uploadImgTool,

  // 用户管理
  userMcpTool,

  // 标签管理
  tagMcpTool,

  // 菜单管理
  menuMcpTool,

  // 消息功能
  templateMsgMcpTool,
  customerServiceMcpTool,
  subscribeMsgMcpTool,

  // 数据分析
  statisticsMcpTool,

  // 高级功能
  autoReplyMcpTool,
  massSendMcpTool,

  // 新增工具
  qrcodeMcpTool,
  shortUrlMcpTool,
  commentMcpTool,
  blacklistMcpTool,
  kfAccountMcpTool,
  accountMcpTool,
  productCardMcpTool,
];

// 注解放到对外工具层（public-tools.ts 的 PUBLIC_ANNOTATIONS）：
// 实现层工具既含只读又含破坏性 action，无法给出准确的 readOnlyHint。

export {
  authTool,
  mediaUploadTool,
  uploadImgTool,
  permanentMediaTool,
  draftTool,
  publishTool,
  userMcpTool,
  tagMcpTool,
  menuMcpTool,
  templateMsgMcpTool,
  customerServiceMcpTool,
  statisticsMcpTool,
  autoReplyMcpTool,
  massSendMcpTool,
  subscribeMsgMcpTool,
  qrcodeMcpTool,
  shortUrlMcpTool,
  commentMcpTool,
  blacklistMcpTool,
  kfAccountMcpTool,
  accountMcpTool,
  productCardMcpTool,
};