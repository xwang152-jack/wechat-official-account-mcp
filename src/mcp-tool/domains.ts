import { z } from 'zod';
import { McpTool, McpToolAnnotations, WechatApiClient, WechatToolResult } from './types.js';
import { ACTION_CATALOG, ActionSpec, dispatchAction } from './registry.js';
import { mcpTools } from './tools/index.js';

/**
 * 高频业务域
 *
 * 抽样依据：公众号日常运营的实际动线（写稿 → 传素材 → 发布 → 回互动 → 看数据）。
 * 每个域拆成只读 / 写入两个工具，满足「读写必须分离」，同时不让工具总数失控。
 *
 * 未列入此表的长尾能力（菜单、二维码、短链、客服账号、账号配额、自动回复、
 * 商品卡片、认证配置）统一由 search_actions + execute_read_action /
 * execute_write_action 暴露。
 */
interface Domain {
  key: string;
  /** 该域覆盖的原始工具名 */
  bases: string[];
  title: string;
}

export const DOMAINS: Domain[] = [
  {
    key: 'wechat_content',
    bases: ['wechat_draft', 'wechat_publish'],
    title: '内容（草稿与发布）',
  },
  {
    // 图文内图片上传（wechat_upload_img）是单操作工具，没有 action，
    // 不在域工具里暴露；用 search_actions → execute_write_action 调用。
    key: 'wechat_media',
    bases: ['wechat_permanent_media', 'wechat_media_upload'],
    title: '素材（永久/临时）',
  },
  {
    key: 'wechat_audience',
    bases: ['wechat_user', 'wechat_tag', 'wechat_blacklist'],
    title: '用户（粉丝、标签、黑名单）',
  },
  {
    key: 'wechat_engagement',
    bases: ['wechat_comment'],
    title: '互动（文章评论）',
  },
  {
    key: 'wechat_messaging',
    bases: ['wechat_template_msg', 'wechat_customer_service', 'wechat_subscribe_msg', 'wechat_mass_send'],
    title: '消息（模板/客服/订阅/群发）',
  },
];

const BASE_TOOL = new Map<string, McpTool>(mcpTools.map((t) => [t.name, t]));

/**
 * 动作重名时的限定前缀。域内多个原始工具都叫 get/list/delete 时，
 * 裸名会按目录顺序解析到第一个，导致另一个动作不可达（甚至删错对象）。
 * 重名动作一律用「前缀_动作」暴露，例如 draft_delete / publish_delete。
 */
export const TOOL_ALIAS: Record<string, string> = {
  wechat_draft: 'draft',
  wechat_publish: 'publish',
  wechat_permanent_media: 'permanent',
  wechat_media_upload: 'temp',
  wechat_user: 'user',
  wechat_tag: 'tag',
  wechat_blacklist: 'blacklist',
  wechat_template_msg: 'template',
  wechat_customer_service: 'cs',
  wechat_subscribe_msg: 'subscribe',
  wechat_mass_send: 'mass',
};

const shortTool = (tool: string) => TOOL_ALIAS[tool] ?? tool.replace(/^wechat_/, '');

function specsFor(domain: Domain, kind: 'read' | 'write'): ActionSpec[] {
  return ACTION_CATALOG.filter(
    (s) => domain.bases.includes(s.tool) && (kind === 'read' ? s.mode === 'r' : s.mode !== 'r')
  );
}

/** 域工具名 = `${域 key}_read` / `${域 key}_write` */
export const domainToolName = (domainKey: string, kind: 'read' | 'write') => `${domainKey}_${kind}`;

/**
 * 由动作目录生成一个域工具。
 *
 * 参数 schema 复用原工具的定义（每个参数的校验强度不退化），仅把 `action`
 * 收窄为本域本模式下的子集；执行一律经由 registry 分发，因此
 * 「只读工具被借道执行写操作」会在分发层被拒绝。
 */
function makeDomainTool(domain: Domain, kind: 'read' | 'write'): McpTool | null {
  const specs = specsFor(domain, kind);
  if (specs.length === 0) return null;

  // 重名动作加前缀；非重名保持裸名，避免无谓改动公共接口
  const counts = new Map<string, number>();
  for (const s of specs) {
    if (s.action !== null) counts.set(s.action, (counts.get(s.action) ?? 0) + 1);
  }
  const exposedName = (s: ActionSpec): string | null => {
    if (s.action === null) return null;
    return (counts.get(s.action) ?? 0) > 1 ? `${shortTool(s.tool)}_${s.action}` : s.action;
  };
  const nameToSpec = new Map<string, ActionSpec>();
  for (const s of specs) {
    const name = exposedName(s);
    if (name) nameToSpec.set(name, s);
  }
  const actions = [...nameToSpec.keys()];
  const destructive = specs.some((s) => s.mode === 'd');

  // 合并本域各原始工具的参数定义（排除 action，由本工具收窄提供）。
  // 同名参数在不同工具里类型可能不同（如 toUser 在模板消息是 string、群发是 string[]），
  // 取第一个会让另一个动作完全不可调用，因此用 union 合并。
  // 合并后一律可选：同一参数在不同动作里必填性不同（如订阅 send 需要 scene，
  // 模板 get_all_templates 不需要），保留任一来源的 required 会让其他动作被误判。
  // 每个动作真正的必填项和类型由所属工具的 zod schema 在 handler 内校验。
  const paramShapes: Record<string, z.ZodTypeAny> = {};
  for (const base of domain.bases) {
    const tool = BASE_TOOL.get(base);
    if (!tool) continue;
    for (const [k, v] of Object.entries(tool.inputSchema)) {
      if (k === 'action') continue;
      const next = v as z.ZodTypeAny;
      const existing = paramShapes[k];
      paramShapes[k] = existing ? z.union([existing, next]) : next;
    }
  }
  for (const k of Object.keys(paramShapes)) {
    paramShapes[k] = paramShapes[k].optional();
  }

  const actionHint = specs
    .map((s) => {
      const name = exposedName(s);
      return name ? `${name}(${s.summary})` : null;
    })
    .filter(Boolean)
    .join('；');

  // 描述只陈述本工具实际能做的事，并显式指向配对工具，避免 Claude 用只读工具期待写结果
  const scopeNote = kind === 'read'
    ? `本工具只读取数据，不修改公众号上的任何内容。写入类操作请改用 ${domainToolName(domain.key, 'write')}。`
    : destructive
      ? `本工具会新增或改动公众号上的既有内容，其中删除/覆盖类操作不可逆。只读查询请改用 ${domainToolName(domain.key, 'read')}。`
      : `本工具只新增内容，不删除既有数据。只读查询请改用 ${domainToolName(domain.key, 'read')}。`;

  return {
    name: domainToolName(domain.key, kind),
    description:
      `${domain.title} —— ${kind === 'read' ? '只读查询' : '写入操作'}。${scopeNote}返回 JSON。`,
    inputSchema: {
      action: z.enum(actions as [string, ...string[]]).describe(`操作类型：${actionHint}`),
      ...paramShapes,
    },
    handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
      const { action, ...rest } = (params ?? {}) as Record<string, unknown>;
      if (typeof action !== 'string') {
        throw new Error(`${domain.key}_${kind} 需要 action 参数，可选：${actions.join(', ')}`);
      }
      let spec = nameToSpec.get(action);
      if (!spec) {
        const matches = specs.filter((s) => s.action === action);
        if (matches.length > 1) {
          throw new Error(
            `action '${action}' 有多个来源（${matches.map((s) => s.tool).join('、')}），` +
            `请改用限定名：${matches.map((s) => exposedName(s)).join('、')}`
          );
        }
        spec = matches[0];
      }
      if (!spec) {
        throw new Error(`action '${action}' 不属于 ${domain.key}，可选：${actions.join(', ')}`);
      }
      return dispatchAction(spec.id, rest, apiClient, kind === 'read' ? 'read' : 'write');
    },
  };
}

/** 生成全部域工具（只读 + 写入成对） */
export const domainTools: McpTool[] = DOMAINS
  .flatMap((d) => [makeDomainTool(d, 'read'), makeDomainTool(d, 'write')])
  .filter((t): t is McpTool => t !== null);

/** 域工具注解表，与 domainTools 一一对应 */
export const DOMAIN_ANNOTATIONS: Record<string, McpToolAnnotations> = Object.fromEntries(
  DOMAINS.flatMap((d) => {
    const out: Array<[string, McpToolAnnotations]> = [];
    for (const kind of ['read', 'write'] as const) {
      const specs = specsFor(d, kind);
      if (specs.length === 0) continue;
      out.push([
        domainToolName(d.key, kind),
        {
          title: `${d.title} · ${kind === 'read' ? '查询' : '操作'}`,
          readOnlyHint: kind === 'read',
          destructiveHint: kind === 'write' && specs.some((s) => s.mode === 'd'),
        },
      ]);
    }
    return out;
  })
);
