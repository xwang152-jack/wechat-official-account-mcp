import { z } from 'zod';
import { McpTool, McpToolAnnotations, WechatApiClient, WechatToolResult } from './types.js';
import { ACTION_CATALOG, ActionSpec, actionParamNames, dispatchAction } from './registry.js';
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
 *
 * 每个域工具只暴露自己这些动作用得到的参数：参数名来自动作目录里各动作的 params 声明。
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
    // 正文图片上传（wechat_upload_img）是单操作工具，没有 action，用工具短名 upload_img 暴露
    key: 'wechat_media',
    bases: ['wechat_permanent_media', 'wechat_media_upload', 'wechat_upload_img'],
    title: '素材（永久/临时/正文图片）',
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

const BASE_TOOL = new Map<string, McpTool>(mcpTools.map((t) => [t.name, t]));

function specsFor(domain: Domain, kind: 'read' | 'write'): ActionSpec[] {
  return ACTION_CATALOG.filter(
    (s) => domain.bases.includes(s.tool) && (kind === 'read' ? s.mode === 'r' : s.mode !== 'r')
  );
}

/** 域工具名 = `${域 key}_read` / `${域 key}_write` */
export const domainToolName = (domainKey: string, kind: 'read' | 'write') => `${domainKey}_${kind}`;

/**
 * 域工具里暴露的 action 名 → 对应动作。
 * 重名动作加所属工具前缀（draft_delete / publish_delete），非重名保持裸名，避免无谓改动公共接口；
 * 单操作工具（没有 action）用工具短名，例如 upload_img。
 */
function exposedActions(domain: Domain, kind: 'read' | 'write'): Map<string, ActionSpec> {
  const specs = specsFor(domain, kind);
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const { action } of specs) {
    if (action === null) continue;
    if (seen.has(action)) duplicates.add(action);
    seen.add(action);
  }
  return new Map(specs.map((spec) => [
    spec.action === null ? shortTool(spec.tool)
      : duplicates.has(spec.action) ? `${shortTool(spec.tool)}_${spec.action}`
      : spec.action,
    spec,
  ]));
}

/** 每个域工具暴露的 action 名，供测试与 search_actions 复用 */
export const domainActionsOf = (domainKey: string, kind: 'read' | 'write'): string[] => {
  const domain = DOMAINS.find((d) => d.key === domainKey);
  return domain ? [...exposedActions(domain, kind).keys()] : [];
};

/** 动作该从哪个工具进：域内动作 → { tool, action }；长尾动作 → { tool: execute_*_action, action_id } */
const ROUTE = new Map<string, { tool: string; action?: string; action_id?: string }>();
for (const spec of ACTION_CATALOG) {
  const domain = DOMAINS.find((d) => d.bases.includes(spec.tool));
  const kind = spec.mode === 'r' ? 'read' : 'write';
  const action = domain && [...exposedActions(domain, kind)].find(([, s]) => s === spec)?.[0];
  ROUTE.set(spec.id, action
    ? { tool: domainToolName(domain.key, kind), action }
    : { tool: spec.mode === 'r' ? 'execute_read_action' : 'execute_write_action', action_id: spec.id });
}
export const routeOf = (spec: ActionSpec) => ROUTE.get(spec.id)!;

/** 同名参数来自多个工具时：同为字符串/数字/布尔就合成一个，避免 anyOf[string,string]；类型不同才用 union */
function mergeParam(existing: z.ZodTypeAny | undefined, next: z.ZodTypeAny): z.ZodTypeAny {
  if (!existing) return next;

  // 原工具里的参数多半自带 optional()，描述有时挂在 optional 外层，剥的时候要带出来
  const peel = (schema: z.ZodTypeAny): z.ZodTypeAny => {
    if (!(schema instanceof z.ZodOptional)) return schema;
    const inner = peel(schema.unwrap() as z.ZodTypeAny);
    return schema.description && !inner.description ? inner.describe(schema.description) : inner;
  };
  const previous = peel(existing);
  const current = peel(next);

  // 各工具对同一参数的长度、范围要求不同，合成后不保留约束，仍由所属工具的 handler 校验
  const withDocs = (schema: z.ZodTypeAny, ...sources: z.ZodTypeAny[]) => {
    const descriptions = [...new Set(sources.map((source) => source.description).filter(Boolean))] as string[];
    return descriptions.length > 0 ? schema.describe(descriptions.join('；')) : schema;
  };
  if (previous instanceof z.ZodString && current instanceof z.ZodString) return withDocs(z.string(), previous, current);
  if (previous instanceof z.ZodNumber && current instanceof z.ZodNumber) return withDocs(z.number(), previous, current);
  if (previous instanceof z.ZodBoolean && current instanceof z.ZodBoolean) return withDocs(z.boolean(), previous, current);
  // 两处枚举取值不同（如素材类型一处多一个 news）：合成取值的并集
  if (previous instanceof z.ZodEnum && current instanceof z.ZodEnum) {
    return withDocs(z.enum([...new Set([...previous.options, ...current.options])] as [string, ...string[]]), previous, current);
  }
  return withDocs(z.union([previous, current]), previous, current);
}

/**
 * 由动作目录生成一个域工具。
 *
 * 参数 schema 复用原工具的定义，但只收本工具这些动作用得到的参数（例如写入工具
 * 不带列表才用的 offset）；执行一律经由 registry 分发，因此
 * 「只读工具被借道执行写操作」会在分发层被拒绝。
 */
function makeDomainTool(domain: Domain, kind: 'read' | 'write'): McpTool | null {
  const specs = specsFor(domain, kind);
  if (specs.length === 0) return null;

  const nameToSpec = exposedActions(domain, kind);
  const actions = [...nameToSpec.keys()];
  const nameOf = (spec: ActionSpec) => [...nameToSpec].find(([, s]) => s === spec)![0];
  const destructive = specs.some((s) => s.mode === 'd');

  const usedParams = new Set(specs.flatMap((s) => actionParamNames(s.params)));
  const paramShapes: Record<string, z.ZodTypeAny> = {};
  for (const base of domain.bases) {
    const tool = BASE_TOOL.get(base);
    if (!tool) continue;
    for (const [name, definition] of Object.entries(tool.inputSchema)) {
      if (name === 'action' || !usedParams.has(name)) continue;
      paramShapes[name] = mergeParam(paramShapes[name], definition as z.ZodTypeAny);
    }
  }
  // 一律可选：同一个参数对不同动作的必填性不同，真正的必填项由所属工具的 handler 校验
  for (const name of Object.keys(paramShapes)) {
    paramShapes[name] = paramShapes[name].optional();
  }

  const actionHint = specs
    .map((s) => `${nameOf(s)}: ${s.summary}。参数：${s.params || '无'}`)
    .join('\n');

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
      action: z.enum(actions as [string, ...string[]]).describe(
        `操作类型，每行一个动作并列出它需要的参数（* 必填，? 可选，| 二选一）：\n${actionHint}`,
      ),
      ...paramShapes,
    },
    handler: async (params: unknown, apiClient: WechatApiClient): Promise<WechatToolResult> => {
      const { action, ...rest } = (params ?? {}) as Record<string, unknown>;
      if (typeof action !== 'string') {
        throw new Error(`${domain.key}_${kind} 需要 action 参数，可选：${actions.join(', ')}`);
      }
      const spec = nameToSpec.get(action);
      if (!spec) {
        // 裸重名动作（如 delete）落不到具体工具，要把限定名指出来
        const sources = specs.filter((s) => s.action === action);
        if (sources.length > 1) {
          throw new Error(
            `action '${action}' 有多个来源（${sources.map((s) => s.tool).join('、')}），` +
            `请改用限定名：${sources.map(nameOf).join('、')}`,
          );
        }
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
