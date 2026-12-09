// 注意：CLI 是独立的 bin 入口（dist/src/cli.js），不从这里导出——
// 否则 import 本包会执行 program.parse() 并解析宿主进程的 argv。

// MCP 服务器
export * from './mcp-server/index.js';

// MCP 工具
export * from './mcp-tool/index.js';

// TODO: Export auth module when implemented
// export * from './auth';

// TODO: Export wechat module when implemented
// export * from './wechat';

// 工具函数
export * from './utils/logger.js';

// 认证与 API 客户端（库调用方可直接构造）
export * from './auth/auth-manager.js';
export * from './wechat/api-client.js';