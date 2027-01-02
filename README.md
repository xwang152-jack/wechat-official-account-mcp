# 微信公众号 MCP 服务

[![npm version](https://img.shields.io/npm/v/wechat-official-account-mcp.svg)](https://www.npmjs.com/package/wechat-official-account-mcp)
[![npm downloads](https://img.shields.io/npm/dm/wechat-official-account-mcp.svg)](https://www.npmjs.com/package/wechat-official-account-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/xwang152-jack/wechat-official-account-mcp?style=social)](https://github.com/xwang152-jack/wechat-official-account-mcp)
[![xwang152-jack/wechat-official-account-mcp MCP server](https://glama.ai/mcp/servers/xwang152-jack/wechat-official-account-mcp/badges/score.svg)](https://glama.ai/mcp/servers/xwang152-jack/wechat-official-account-mcp)

简体中文 | [English](./README.en.md)

通过 Claude Desktop、Cursor 等 MCP 客户端管理微信公众号的草稿、发布和素材，也可查询粉丝、评论和运营数据。

> WeChat Official Account MCP server — 14 read/write-separated tools covering 101 actions (drafts, publishing, media, followers, comments, messaging, analytics) for Claude, Cursor and any MCP client, over stdio or Streamable HTTP.

[npm 包](https://www.npmjs.com/package/wechat-official-account-mcp) · [GitHub Releases](https://github.com/xwang152-jack/wechat-official-account-mcp/releases) · [更新日志](./CHANGELOG.md)

## 接入前准备

- **运行时**为 Node.js 22.13 及后续 22.x，或 Node.js 24+。
- 在微信公众平台的「开发 → 基本配置」获取公众号的 AppID 和 AppSecret。
- 将实际运行本服务的机器出口 IP 加入公众号的 IP 白名单。本地接入使用本机出口 IP，远程部署使用服务器出口 IP。
- 客户端在本机启动服务时使用 [stdio](#本地接入)。独立服务器或多客户端连接时使用 [Streamable HTTP](#远程部署)。

## 本地接入

以下配置中的 `your_app_id`、`your_app_secret` 均为占位符，替换为你自己的公众号凭据。**不要把真实 AppSecret 提交到 Git 仓库**；会进入版本库的项目级配置文件（如 `.muse/mcp.json`、`.vscode/mcp.json`）请使用下文的环境变量引用或输入提示写法。

### Claude Desktop

在 `claude_desktop_config.json` 中添加以下配置，替换公众号凭据并重启客户端。

```json
{
  "mcpServers": {
    "wechat-official-account": {
      "command": "npx",
      "args": ["-y", "wechat-official-account-mcp", "mcp"],
      "env": {
        "WECHAT_APP_ID": "your_app_id",
        "WECHAT_APP_SECRET": "your_app_secret"
      }
    }
  }
}
```

### Claude Code

一行命令添加（默认仅当前项目可用；加 `--scope user` 可在所有项目中使用）：

```bash
claude mcp add --env WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret --transport stdio wechat-official-account -- npx -y wechat-official-account-mcp mcp
```

### Cursor

在项目根目录创建 `.muse/mcp.json`（或全局配置 `~/.cursor/mcp.json`）。下面用 `${env:...}` 引用本机环境变量，配置文件本身不含真实凭据，可安全提交到仓库；使用前先在本机设置 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET` 环境变量。

```json
{
  "mcpServers": {
    "wechat-official-account": {
      "command": "npx",
      "args": ["-y", "wechat-official-account-mcp", "mcp"],
      "env": {
        "WECHAT_APP_ID": "${env:WECHAT_APP_ID}",
        "WECHAT_APP_SECRET": "${env:WECHAT_APP_SECRET}"
      }
    }
  }
}
```

### VS Code

在项目根目录创建 `.vscode/mcp.json`。注意 VS Code 的顶层键是 `servers`（不是 `mcpServers`），且需要声明 `"type": "stdio"`。下面用 `inputs` 让 VS Code 在首次启动时提示输入凭据并安全保存，配置文件里不出现真实 AppSecret。

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "wechat-app-id",
      "description": "微信公众号 AppID",
      "password": false
    },
    {
      "type": "promptString",
      "id": "wechat-app-secret",
      "description": "微信公众号 AppSecret",
      "password": true
    }
  ],
  "servers": {
    "wechat-official-account": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "wechat-official-account-mcp", "mcp"],
      "env": {
        "WECHAT_APP_ID": "${input:wechat-app-id}",
        "WECHAT_APP_SECRET": "${input:wechat-app-secret}"
      }
    }
  }
}
```

接入后调用 `wechat_content_read` 执行 `{"action":"count"}`。返回草稿数量表示客户端已通过 MCP 连通微信上游，数量为 `0` 也是有效结果。

## 远程部署

### 使用 npx

在服务器设置以下环境变量，再启动 Streamable HTTP 服务。示例将服务绑定到回环地址，适用于通过同机反向代理提供 HTTPS。

```bash
export WECHAT_APP_ID='your_app_id'
export WECHAT_APP_SECRET='your_app_secret'
export MCP_HTTP_TOKEN='your_random_bearer_token'

npx -y wechat-official-account-mcp mcp -m http --host 127.0.0.1 -p 3000
```

客户端连接 `https://your-server.example/mcp`，并配置请求头 `Authorization: Bearer <MCP_HTTP_TOKEN>`。反向代理需转发 `Authorization` 并支持流式响应。浏览器客户端还需将自身的 Origin 加入 `CORS_ORIGIN`，例如 `https://your-client.example`。

### 使用 Docker Compose

在仓库根目录的 `.env` 中设置 `WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和 `MCP_HTTP_TOKEN`，然后运行 `docker compose up -d --build`。默认将端口映射到宿主机的 `127.0.0.1:3000`，并将数据持久化到 `./data/`。

健康检查可用 `curl -fsS http://127.0.0.1:3000/healthz`。要验证公众号鉴权和上游连接，请从 MCP 客户端执行一次草稿数量查询。

| 端点 | 用途 |
| --- | --- |
| `POST /mcp` | 无状态的 MCP 端点，JSON 请求体上限为 4 MiB |
| `GET /healthz` | 免鉴权的服务探活 |
| `POST /upload?filename=cover.png&type=image` | 使用同一 Bearer 令牌，提交文件原始字节并设置对应的 `Content-Type`（如 `image/png`）。请求体上限为 10 MiB，实际素材大小仍受类型限制 |

已有旧 SSE 客户端可用 `-m sse` 接入。新接入使用 Streamable HTTP。

## 常用操作

### 上传封面并创建草稿

1. 调用 `wechat_media_write`。HTTP/SSE 客户端将图片字节编码为 Base64 后填入 `fileData`。本地 stdio 客户端也可用 `filePath` 指定普通文件。

   ```json
   {
     "action": "add",
     "type": "image",
     "fileName": "cover.png",
     "fileData": "BASE64_IMAGE"
   }
   ```

2. 将上传返回的 `mediaId` 填入 `thumbMediaId`，调用 `wechat_content_write` 创建草稿。

   ```json
   {
     "action": "add",
     "articles": [
       {
         "articleType": "news",
         "title": "文章标题",
         "content": "<p>这里填写文章正文。</p>",
         "thumbMediaId": "IMAGE_MEDIA_ID"
       }
     ]
   }
   ```

3. 使用创建草稿返回的 `mediaId`，调用 `wechat_content_read` 的 `draft_get` 回读内容和封面。正式发布时，将同一个草稿 ID 传给 `wechat_content_write` 的 `submit`。

当 Base64 请求超过 `/mcp` 的请求体上限时，可用 HTTP 的 `/upload` 直接上传文件，再用返回的 `mediaId` 创建草稿。图文正文内的图片可通过 `execute_write_action` 执行 `wechat_upload_img` 上传，返回的 URL 可用于正文 HTML。

### 工具索引

MCP 服务提供 14 个工具和 101 个动作。域工具用 `action` 选择操作，业务结果以 JSON 返回。

| 类别 | 只读 | 写入 |
| --- | --- | --- |
| 草稿与发布 | `wechat_content_read` | `wechat_content_write` |
| 永久与临时素材 | `wechat_media_read` | `wechat_media_write` |
| 粉丝、标签和黑名单 | `wechat_audience_read` | `wechat_audience_write` |
| 文章评论 | `wechat_engagement_read` | `wechat_engagement_write` |
| 模板、客服、订阅和群发消息 | `wechat_messaging_read` | `wechat_messaging_write` |
| 发表内容、消息和接口统计 | `wechat_statistics` | — |
| 菜单、二维码、账号配额等其他动作 | `execute_read_action` | `execute_write_action` |

使用 `search_actions` 按关键词检索其他动作，将返回的 ID 填入相应工具的 `action_id`，再通过 `params` 传入参数。域内重名动作使用限定名称，例如 `draft_get` 和 `publish_get`。

## 配置与数据

| 环境变量 | 用途 |
| --- | --- |
| `WECHAT_APP_ID`、`WECHAT_APP_SECRET` | 公众号凭据。通过环境变量提供，避免 AppSecret 出现在进程参数中 |
| `MCP_HTTP_TOKEN` | HTTP/SSE 的 Bearer 令牌，HTTP 上传端点共用 |
| `CORS_ORIGIN` | 逗号分隔的 HTTP(S) Origin 白名单，值为协议、主机和可选端口，例如 `https://your-client.example` |
| `MCP_HTTP_ALLOW_ANONYMOUS` | 无 Bearer 令牌时，默认仅监听 `127.0.0.1`。设为 `1` 可允许无鉴权的非回环监听 |
| `DB_PATH` | SQLite 路径，默认是服务工作目录下的 `data/wechat-mcp.db` |
| `WECHAT_MCP_SECRET_KEY` | 凭据加密密钥，优先使用此环境变量 |
| `WECHAT_MCP_SECRET_KEY_FILE` | 密钥文件路径，默认是数据库所在目录的 `.secret-key` |
| `WECHAT_STABLE_TOKEN` | 默认使用微信稳定版 Access Token 接口；设为 `false` 回到旧版 `getAccessToken` |
| `LOG_LEVEL` | 默认 `INFO`，排查问题时可设为 `DEBUG`。stdio 模式的日志写入 stderr |

新写入的敏感凭据使用 AES-256-GCM 加密。使用本地密钥文件时，服务会以 `0600` 权限生成缺失的文件。备份数据时一并保存数据库和对应密钥。

## 升级到 3.0

- 检查 Node.js 版本。如果客户端配置固定在 2.x，可将包参数改为 `wechat-official-account-mcp@3`，再重启客户端。
- 停止旧服务后备份 SQLite 数据库和加密密钥，再用原数据路径启动新版。新版可读取旧密文。回退时使用升级前的数据库及配套密钥。
- HTTP/SSE 客户端用 `fileData` 上传图片，服务端 `filePath` 仅适用于本地 stdio。
- HTTP/SSE 会对携带 Origin 且未命中白名单的请求返回 `403`。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| `401 Unauthorized` | 核对客户端的 Bearer 令牌和反向代理是否转发 `Authorization` 请求头 |
| `403 Forbidden origin` | 将浏览器实际发送的 Origin 加入 `CORS_ORIGIN`。Origin 由协议、主机和可选端口组成 |
| 微信接口错误 `40164` | 将服务所在机器的出口 IP 加入微信公众平台白名单 |
| `413 Request body too large` | 核对代理和应用的请求体大小限制。上传较大的永久素材时使用 `/upload` |
| 探活成功但工具调用失败 | 用草稿数量查询检查微信上游，结合工具错误和服务端日志排查 |

## 开发

```bash
npm ci
WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret npm run dev -- mcp
npm run check && npm run lint && npm test
npm run pack:dry
```

`npm test` 包含生产构建、工具契约、协议和 HTTP/SSE 传输检查。

[开发者指南](./CLAUDE.md) · [微信官方文档](https://developers.weixin.qq.com/doc/) · [MCP 规范](https://modelcontextprotocol.io/)

## 许可证

[MIT](./LICENSE) · 作者 xwang152-jack &lt;xwang152@163.com&gt;
