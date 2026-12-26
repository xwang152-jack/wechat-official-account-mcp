# 微信公众号 MCP 服务

为 AI 应用（Claude Desktop、Cursor 等）提供微信公众号 API 集成的 MCP 服务。

[更新日志](./CHANGELOG.md) · [开发者指南](./CLAUDE.md)

- **运行时**: Node.js 22.13 及后续 22.x，或 Node.js 24+
- **协议**: MCP (Model Context Protocol) · **存储**: Node.js 内置 SQLite · **语言**: TypeScript

---

## 快速开始

```bash
WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret npx wechat-official-account-mcp mcp
```

接入 Claude Desktop，在 `claude_desktop_config.json` 中添加：

```json
{
  "mcpServers": {
    "wechat-official-account": {
      "command": "npx",
      "args": ["-y", "wechat-official-account-mcp", "mcp"],
      "env": {
        "WECHAT_APP_ID": "<your_app_id>",
        "WECHAT_APP_SECRET": "<your_app_secret>"
      }
    }
  }
}
```

> 推荐用环境变量而非 `-a/-s` 参数传 AppSecret，避免密钥出现在进程命令行里。

凭据会存入 `./data/wechat-mcp.db`，新写入的敏感字段使用 AES-256-GCM 加密。未配置密钥时，服务会以 600 权限生成 `./data/.secret-key`。升级前可将停服后的数据库和对应密钥一并备份，作为回退旧版本的恢复点。

---

## 工具

对外暴露 **14 个工具**，按「读写分离」组织：只读与写入操作位于不同工具，便于客户端对写入操作做权限控制。所有工具返回 JSON。

| 类别 | 工具 |
| --- | --- |
| 内容 | `wechat_content_read` / `wechat_content_write` — 草稿与发布 |
| 素材 | `wechat_media_read` / `wechat_media_write` — 永久/临时素材、图文内图片 |
| 用户 | `wechat_audience_read` / `wechat_audience_write` — 粉丝、标签、黑名单 |
| 互动 | `wechat_engagement_read` / `wechat_engagement_write` — 文章评论 |
| 消息 | `wechat_messaging_read` / `wechat_messaging_write` — 模板/客服/订阅/群发 |
| 数据 | `wechat_statistics` — 发表内容、消息、接口统计（只读） |
| 长尾 | `search_actions` + `execute_read_action` / `execute_write_action` |

每个域工具用一个 `action` 参数选择具体操作，例如：

```
wechat_content_read  { "action": "list", "count": 10 }     # 列出草稿
wechat_content_write { "action": "add", "articles": [...] } # 新建草稿
wechat_content_write { "action": "submit", "mediaId": "..." } # 提交发布
```

菜单、二维码、短链、客服账号、账号配额、自动回复、商品卡片、认证配置等长尾能力未单独建工具，先用 `search_actions` 检索动作 ID（共 101 个），再用 `execute_read_action` / `execute_write_action` 执行。服务端 `instructions` 已说明该用法。

---

## 配置

| 环境变量 | 说明 |
| --- | --- |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | 公众号凭据（也可用 `-a` / `-s`） |
| `WECHAT_MCP_SECRET_KEY` | 敏感字段加密密钥；未设置时自动生成本地密钥 |
| `WECHAT_MCP_SECRET_KEY_FILE` | 本地密钥文件路径，默认 `./data/.secret-key` |
| `DB_PATH` | 数据库路径，默认 `./data/wechat-mcp.db` |
| `MCP_HTTP_TOKEN` | HTTP/SSE 模式下的 Bearer 鉴权令牌 |
| `MCP_HTTP_ALLOW_ANONYMOUS` | 设为 `1` 时允许未设 token 的 http/sse 监听非回环地址（默认拒绝，仅监听 127.0.0.1） |
| `CORS_ORIGIN` | 浏览器来源白名单，填写完整的 HTTP(S) origin（逗号分隔）。携带 Origin 的请求必须命中白名单，无 Origin 的原生客户端按 Bearer 规则访问 |
| `LOG_LEVEL` | 日志级别，默认 `INFO`。调试时设为 `DEBUG` |

AppID / AppSecret 获取：微信公众平台 → 开发 → 基本配置。

---

## 远程部署（Streamable HTTP）

```bash
export WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret
export MCP_HTTP_TOKEN="$(openssl rand -hex 32)"
CORS_ORIGIN=https://your-client.example \
npx wechat-official-account-mcp mcp -m http -p 3000
```

| 端点 | 说明 |
| --- | --- |
| `POST /mcp` | MCP 端点（无状态） |
| `GET /healthz` | 探活，不鉴权 |
| `POST /upload?filename=cover.jpg&type=image` | 上传永久素材，直接提交文件字节，使用同一 Bearer 令牌 |

本地 stdio 模式支持 `filePath`。HTTP/SSE 工具上传请传入 Base64 编码的 `fileData`。Streamable HTTP 的 MCP 请求体上限为 4 MiB，较大的永久素材可通过 `/upload` 提交。

> ⚠️ **微信 IP 白名单**：公众号 API 要求调用方 IP 在账号后台白名单内，否则报 `40164 invalid ip`。
> 部署到服务器后，需把该服务器出口 IP 加入「公众号后台 → 开发 → 基本配置 → IP 白名单」。

`--mode sse` 保留但已废弃（被 MCP 规范取代），鉴权与 CORS 行为同 `http`，建议改用 `http`。

使用 Docker 时，在项目根目录的 `.env` 中设置 `WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和 `MCP_HTTP_TOKEN`，再运行 `docker compose up -d`。默认将容器端口映射到宿主机的 `127.0.0.1:3000`。
systemd + nginx 常驻部署的配置与运维步骤与环境强相关，不入库，保存在本地 `deploy/`。

---

## 开发

```bash
npm ci
WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret npm run dev -- mcp
npm run check && npm run lint && npm test
npm run pack:dry
```

**相关文档**：[CHANGELOG](./CHANGELOG.md) · [CLAUDE.md](./CLAUDE.md)（架构与开发规范）· [微信官方文档](https://developers.weixin.qq.com/doc/) · [MCP 规范](https://modelcontextprotocol.io/)

---

## 安全

- **凭据加密**：新写入的敏感凭据采用带完整性校验的 `enc:v2:` 格式；可读取旧版数据库中的 `enc:` 字段
- **HTTP 鉴权**：`--mode http` 下设置 `MCP_HTTP_TOKEN` 后所有 `/mcp` 请求需带 `Authorization: Bearer`；未设置时只监听 `127.0.0.1`，需显式 `MCP_HTTP_ALLOW_ANONYMOUS=1` 才能无鉴权对外
- **本地文件读取**：stdio 只读取大小在对应素材限制内的普通文件，拒绝 `..`、隐藏文件和系统目录，按真实路径校验符号链接
- **来源校验**：HTTP/SSE 对白名单外的 Origin 返回 403
- **输入校验**：工具参数经 Zod 校验，图文内容会过滤 `script`、`iframe`、`embed` 和 `object` 标签
- **凭据不外泄**：`wechat_auth` 的返回只含 `appId` 与布尔标记，不返回任何密钥或令牌

---

## 许可证

[MIT](./LICENSE) · 作者 xwang152-jack &lt;xwang152@163.com&gt;
