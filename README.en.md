# WeChat Official Account MCP Server

[![npm version](https://img.shields.io/npm/v/wechat-official-account-mcp.svg)](https://www.npmjs.com/package/wechat-official-account-mcp)
[![npm downloads](https://img.shields.io/npm/dm/wechat-official-account-mcp.svg)](https://www.npmjs.com/package/wechat-official-account-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/xwang152-jack/wechat-official-account-mcp?style=social)](https://github.com/xwang152-jack/wechat-official-account-mcp)
[![xwang152-jack/wechat-official-account-mcp MCP server](https://glama.ai/mcp/servers/xwang152-jack/wechat-official-account-mcp/badges/score.svg)](https://glama.ai/mcp/servers/xwang152-jack/wechat-official-account-mcp)

[简体中文](./README.md) | English

Manage a WeChat Official Account (微信公众号) directly from Claude Desktop, Cursor, Claude Code, VS Code, or any other MCP client: create and publish drafts, upload media, and query followers, comments, and analytics — without clicking through the WeChat admin console.

> 14 read/write-separated tools covering 101 actions, over local stdio or remote Streamable HTTP.

[npm package](https://www.npmjs.com/package/wechat-official-account-mcp) · [GitHub Releases](https://github.com/xwang152-jack/wechat-official-account-mcp/releases) · [Changelog](./CHANGELOG.md)

## Features

- **Complete operations coverage, not just publishing** — drafts and publishing, permanent/temporary media, followers, tags and blocklist, article comments, template/customer-service/subscription/broadcast messaging, analytics, menus, QR codes, and account quota.
- **Read/write-separated tools** — read and write operations live in different tools, so MCP clients can gate write actions behind confirmation.
- **Three transports** — local stdio, Streamable HTTP for remote/multi-client setups, and SSE for legacy clients.
- **One-line install** — run from npm with `npx`, or self-host with Docker Compose.
- **Credential safety** — credentials come from environment variables (never process arguments); sensitive values at rest are encrypted with AES-256-GCM; HTTP mode supports Bearer-token auth and an Origin allowlist.
- **Tested** — protocol, HTTP/SSE transport, publish-loop, and upgrade-compatibility checks run in `npm test`.

## Prerequisites

- **Runtime**: Node.js 22.13 or later 22.x, or Node.js 24+.
- A WeChat Official Account **AppID** and **AppSecret**, from the WeChat Official Account Platform under “开发 → 基本配置” (Development → Basic Configuration).
- Add the **egress IP** of the machine running this server to the account's IP allowlist (your local IP for local use, your server's IP for remote deployment). Calls from a non-allowlisted IP fail with WeChat error `40164`.
- Use stdio when the client launches the server locally; use Streamable HTTP for a standalone server or multiple clients.

> The `your_app_id` / `your_app_secret` values below are placeholders. **Never commit a real AppSecret to a Git repository** — for project-level config files that get committed (`.muse/mcp.json`, `.vscode/mcp.json`), use the environment-variable or input-prompt forms shown below.

## Quick start

### Claude Desktop

Add the following to `claude_desktop_config.json`, replace the credentials, and restart the client:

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

One command (available in the current project by default; add `--scope user` to use it in every project):

```bash
claude mcp add --env WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret --transport stdio wechat-official-account -- npx -y wechat-official-account-mcp mcp
```

### Cursor

Create `.muse/mcp.json` in your project root (or `~/.cursor/mcp.json` for all projects). The `${env:...}` references keep real credentials out of the file, so it is safe to commit; set `WECHAT_APP_ID` and `WECHAT_APP_SECRET` in your local environment first.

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

Create `.vscode/mcp.json` in your project root. Note that VS Code uses a top-level `servers` key (not `mcpServers`) and requires an explicit `"type": "stdio"`. The `inputs` below make VS Code prompt for the credentials on first start and store them securely, so no real AppSecret appears in the file.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "wechat-app-id",
      "description": "WeChat Official Account AppID",
      "password": false
    },
    {
      "type": "promptString",
      "id": "wechat-app-secret",
      "description": "WeChat Official Account AppSecret",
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

Verify the connection by calling `wechat_content_read` with `{"action":"count"}`. A returned draft count (including `0`) means the client is connected through MCP to WeChat.

## Tools

The server exposes 14 tools and 101 actions. Domain tools select an operation via `action`; business results are returned as JSON.

| Area | Read | Write |
| --- | --- | --- |
| Drafts & publishing | `wechat_content_read` | `wechat_content_write` |
| Permanent & temporary media | `wechat_media_read` | `wechat_media_write` |
| Followers, tags & blocklist | `wechat_audience_read` | `wechat_audience_write` |
| Article comments | `wechat_engagement_read` | `wechat_engagement_write` |
| Template, customer-service, subscription & broadcast messages | `wechat_messaging_read` | `wechat_messaging_write` |
| Published content, message & API statistics | `wechat_statistics` | — |
| Menus, QR codes, account quota & more | `execute_read_action` | `execute_write_action` |

Use `search_actions` to find other actions by keyword, then pass the returned ID as `action_id` with parameters in `params`. Actions that share a name across domains use qualified names such as `draft_get` and `publish_get`.

### Example: upload a cover and create a draft

1. Call `wechat_media_write` with `{"action":"add","type":"image","fileName":"cover.png","fileData":"BASE64_IMAGE"}` (local stdio clients may pass `filePath` instead of Base64 `fileData`).
2. Put the returned `mediaId` into `thumbMediaId` and call `wechat_content_write` with `{"action":"add","articles":[{"articleType":"news","title":"Your title","content":"<p>Article body HTML.</p>","thumbMediaId":"IMAGE_MEDIA_ID"}]}`.
3. Read the draft back with `wechat_content_read` (`draft_get`), and publish it by passing the same draft ID to `wechat_content_write` (`submit`).

## Remote deployment

### With npx

Set the environment variables on your server and start the Streamable HTTP service. This example binds to loopback, suitable for serving HTTPS through a reverse proxy on the same host:

```bash
export WECHAT_APP_ID='your_app_id'
export WECHAT_APP_SECRET='your_app_secret'
export MCP_HTTP_TOKEN='your_random_bearer_token'

npx -y wechat-official-account-mcp mcp -m http --host 127.0.0.1 -p 3000
```

Clients connect to `https://your-server.example/mcp` with header `Authorization: Bearer <MCP_HTTP_TOKEN>`. The reverse proxy must forward `Authorization` and support streaming responses. Browser clients also need their Origin added to `CORS_ORIGIN` (e.g. `https://your-client.example`).

### With Docker Compose

Set `WECHAT_APP_ID`, `WECHAT_APP_SECRET`, and `MCP_HTTP_TOKEN` in a `.env` file in the repository root, then run `docker compose up -d --build`. The port is mapped to `127.0.0.1:3000` on the host by default, and data is persisted to `./data/`.

Check liveness with `curl -fsS http://127.0.0.1:3000/healthz`. To verify WeChat authentication and upstream connectivity, run a draft-count query from an MCP client.

| Endpoint | Purpose |
| --- | --- |
| `POST /mcp` | Stateless MCP endpoint; JSON body limit 4 MiB |
| `GET /healthz` | Unauthenticated liveness probe |
| `POST /upload?filename=cover.png&type=image` | Raw file bytes with the same Bearer token and a matching `Content-Type` (e.g. `image/png`); body limit 10 MiB, media size limits still apply |

Legacy SSE clients can connect with `-m sse`. New integrations should use Streamable HTTP.

## Configuration & security

| Environment variable | Purpose |
| --- | --- |
| `WECHAT_APP_ID`, `WECHAT_APP_SECRET` | Official Account credentials. Provided via environment variables so the AppSecret never appears in process arguments |
| `MCP_HTTP_TOKEN` | Bearer token for HTTP/SSE, shared by the HTTP upload endpoint |
| `CORS_ORIGIN` | Comma-separated allowlist of HTTP(S) origins (scheme, host, optional port), e.g. `https://your-client.example` |
| `MCP_HTTP_ALLOW_ANONYMOUS` | Without a Bearer token the server listens on `127.0.0.1` only by default; set to `1` to allow unauthenticated non-loopback listening |
| `DB_PATH` | SQLite path; defaults to `data/wechat-mcp.db` in the working directory |
| `WECHAT_MCP_SECRET_KEY` | Credential encryption key; takes precedence when set |
| `WECHAT_MCP_SECRET_KEY_FILE` | Key file path; defaults to `.secret-key` next to the database |
| `WECHAT_STABLE_TOKEN` | Uses WeChat's stable access-token endpoint by default; set to `false` for the legacy `getAccessToken` |
| `LOG_LEVEL` | Defaults to `INFO`; set to `DEBUG` for troubleshooting. stdio logs go to stderr |

Newly stored sensitive credentials are encrypted with AES-256-GCM. When using a local key file, the server generates a missing file with `0600` permissions. Back up the database together with its key.

Security notes:

- Treat the AppSecret like a password: keep it in environment variables or your client's secret storage, never in a committed config file, screenshot, or chat message.
- In HTTP mode, always set `MCP_HTTP_TOKEN` and serve through HTTPS; do not expose an unauthenticated endpoint to the internet.
- Write tools can publish content and send messages on behalf of your account. Only grant them to clients you trust, and review drafts before submitting them for publication.

## FAQ

| Symptom | Check |
| --- | --- |
| `401 Unauthorized` | Verify the client's Bearer token and that the reverse proxy forwards the `Authorization` header |
| `403 Forbidden origin` | Add the browser's actual Origin (scheme + host + optional port) to `CORS_ORIGIN` |
| WeChat error `40164` | Add the server machine's egress IP to the IP allowlist in the WeChat Official Account Platform |
| `413 Request body too large` | Check proxy and app body-size limits; use `/upload` for larger permanent media |
| Health check passes but tool calls fail | Run a draft-count query to test the WeChat upstream, and check tool errors and server logs |

## Development

```bash
npm ci
WECHAT_APP_ID=your_app_id WECHAT_APP_SECRET=your_app_secret npm run dev -- mcp
npm run check && npm run lint && npm test
npm run pack:dry
```

`npm test` includes the production build plus tool-contract, protocol, and HTTP/SSE transport checks.

[Developer guide](./CLAUDE.md) · [WeChat official documentation](https://developers.weixin.qq.com/doc/) · [MCP specification](https://modelcontextprotocol.io/)

## License

[MIT](./LICENSE) · Author: xwang152-jack &lt;xwang152@163.com&gt;
