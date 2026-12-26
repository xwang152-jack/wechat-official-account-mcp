import { z } from 'zod';
import { McpTool, McpToolAnnotations, WechatApiClient, WechatToolResult } from '../types.js';
import { dispatchAction, searchActions, countActions, getActionSpec, ACTION_CATALOG, ActionSpec, actionParamNames } from '../registry.js';
import { routeOf } from '../domains.js';
import { mcpTools } from './index.js';
import { jsonResult, failureResult } from '../json-result.js';

const searchSchema = z.object({
  query: z.string().min(1).refine((v) => v.trim().length > 0, '检索关键词不能为空'),
  mode: z.enum(['r', 'w', 'd']).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).default(0),
  detail: z.boolean().default(false),
});

/** 动作参数的定义（名称、类型、说明），取自所属实现层工具。长尾工具不直接注册给客户端，参数含义只能从这里看到 */
function paramsSchemaOf(spec: ActionSpec): Record<string, unknown> {
  const tool = mcpTools.find((t) => t.name === spec.tool);
  if (!tool) return {};
  const { properties } = z.toJSONSchema(z.object(tool.inputSchema), { io: 'input' }) as { properties?: Record<string, unknown> };
  const wanted = actionParamNames(spec.params);
  return Object.fromEntries(Object.entries(properties ?? {}).filter(([name]) => wanted.includes(name)));
}

/**
 * search_actions —— 检索本服务支持的全部动作
 *
 * 长尾能力（菜单、二维码、短链、客服账号、账号配额、自动回复、商品卡片等）
 * 不单独建工具，统一从这里检索后用 execute_read_action / execute_write_action 执行。
 * 结果里的 call 说明该动作从哪个工具进：域内动作走域工具，长尾动作走 execute_*_action。
 */
export const searchActionsTool: McpTool = {
  name: 'search_actions',
  description:
    '检索微信公众号服务支持的动作，返回动作 ID、读写模式、参数列表（params）和调用方式（call）。' +
    'call.tool 是该动作的入口：域内动作是 wechat_content_write 这类域工具（配 call.action），' +
    '长尾能力（菜单、二维码、短链、客服账号、账号配额、自动回复、商品卡片、认证配置等）是 execute_read_action / execute_write_action（配 call.action_id）。' +
    '传 detail=true 可附上参数定义。本工具不修改任何数据，不调用微信接口。返回 JSON。',
  inputSchema: {
    query: z.string().min(1).refine((v) => v.trim().length > 0, '检索关键词不能为空')
      .describe('检索关键词，支持中英文，多个关键词以空格分隔（AND 语义），例如「菜单」「统计 阅读」「comment」'),
    mode: z.enum(['r', 'w', 'd']).optional()
      .describe('按读写模式过滤：r=只读，w=新增写入，d=破坏性操作。省略则返回全部模式'),
    limit: z.number().int().min(1).max(50).default(20).describe('返回条数上限，默认 20，最大 50'),
    offset: z.number().int().min(0).default(0).describe('跳过前 N 条，用于分页；matched 与 truncated 可判断是否还有下一页'),
    detail: z.boolean().default(false)
      .describe('附上每个动作的参数定义（名称、类型、说明）。长尾动作的参数含义只能从这里看到'),
  },
  handler: async (params: unknown): Promise<WechatToolResult> => {
    const { query, mode, limit, offset, detail } = searchSchema.parse(params);

    const matched = countActions(query, { mode });
    const found = searchActions(query, { mode, limit, offset });

    return jsonResult({
      query,
      total: ACTION_CATALOG.length,
      matched,
      returned: found.length,
      offset,
      truncated: offset + found.length < matched,
      actions: found.map((s) => ({
        id: s.id,
        mode: s.mode,
        mode_label: s.mode === 'r' ? '只读' : s.mode === 'w' ? '写入(仅新增)' : '破坏性(删除/覆盖)',
        summary: s.summary,
        // 该动作的参数：* 必填，? 可选，| 二选一
        params: s.params,
        // 域内动作 → { tool: 域工具, action }；长尾动作 → { tool: execute_*_action, action_id }
        call: routeOf(s),
        ...(detail ? { paramsSchema: paramsSchemaOf(s) } : {}),
      })),
      ...(found.length === 0
        ? { hint: '无匹配。可改用更短的关键词，或按 mode 过滤；已有结果可用 offset 翻页。' }
        : {}),
    });
  },
};

function makeExecutor(kind: 'read' | 'write'): McpTool {
  const isRead = kind === 'read';

  return {
    name: isRead ? 'execute_read_action' : 'execute_write_action',
    description:
      (isRead
        ? '执行一个只读动作（不会修改任何数据）。先用 search_actions 找到动作 ID。'
        : '执行一个写入动作（会改变公众号上的数据，部分操作不可逆）。先用 search_actions 找到动作 ID。') +
      `只接受 ${isRead ? '模式为 r（只读）' : '模式为 w 或 d（写入）'} 的动作；传入不匹配的动作会被拒绝。返回 JSON。`,
    inputSchema: {
      action_id: z.string().min(1)
        .describe('动作 ID，形如 wechat_menu.create。从 search_actions 的返回中获取'),
      params: z.record(z.string(), z.unknown()).optional()
        .describe('该动作的业务参数对象，各动作需要哪些参数见 search_actions 返回的 params（传 detail=true 可看参数定义）；省略则为空对象'),
    },
    handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
      const { action_id, params: actionParams } = z.object({
        action_id: z.string().min(1),
        params: z.record(z.string(), z.unknown()).optional(),
      }).parse(params);

      const spec = getActionSpec(action_id);
      if (!spec) {
        return failureResult(
          `未知动作 ID '${action_id}'`,
          { hint: '请先调用 search_actions 检索可用动作' }
        );
      }

      return dispatchAction(action_id, actionParams ?? {}, apiClient, kind);
    },
  };
}

export const executeReadActionTool = makeExecutor('read');
export const executeWriteActionTool = makeExecutor('write');

/** 元工具注解表 */
export const META_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  search_actions: {
    title: '检索可用动作',
    readOnlyHint: true,
    destructiveHint: false,
  },
  execute_read_action: {
    title: '执行只读动作',
    readOnlyHint: true,
    destructiveHint: false,
  },
  execute_write_action: {
    title: '执行写入动作',
    readOnlyHint: false,
    destructiveHint: true,
  },
};

export const metaTools: McpTool[] = [
  searchActionsTool,
  executeReadActionTool,
  executeWriteActionTool,
];
