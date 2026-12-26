# ---- 构建阶段 ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.prod.json ./
COPY src ./src
RUN npm run build:prod && npm prune --omit=dev

# ---- 运行阶段 ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# 数据目录需可写（SQLite 库与自动生成的加密密钥文件都落在这里）
RUN mkdir -p /app/data && chown node:node /app/data
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 默认以 HTTP 模式启动；凭据与令牌通过环境变量注入
CMD ["node", "dist/src/cli.js", "mcp", "-m", "http", "--host", "0.0.0.0"]
