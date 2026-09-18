# 架构（ARCHITECTURE）

本文件是仓库架构事实来源。基于当前代码整理，改动架构时同步更新。

## 总览

「云上工时」：钉钉工时填报辅助工具。pnpm workspace 单仓库（`pnpm@10.8.1`），前后端均为 TypeScript。

## 模块

### apps/api —— NestJS 11 后端

- 全局前缀 `/api`，默认端口 `10002`（环境变量 `PORT`）；CORS 全开（`origin: true, credentials: true`）。
- 模块：
  - `dingtalk`：手机号/扫码登录、用户凭据存取、凭据保活调度（`dingtalk-ping.scheduler`）；Playwright 驱动钉钉网页端（`user/times.client`）。
  - `timesheet`：工时查询与填报；`ai/`（OpenAI 兼容 AI 生成填报内容）；`scheduler/`（自动填充运行时调度与持久化）。
  - `push`：Web Push 订阅/移除/发送（`web-push` + VAPID）。
  - `health`：健康检查。
- 配置来源：
  - `apps/api/.env`：`PORT`、`AI_API_URL` / `AI_API_KEY` / `AI_MODEL`、`VAPID_*`（模板见 `.env.example`）。
  - `apps/api/data/user-config.json`：钉钉凭据、推送订阅等运行时数据（gitignore，不入库）。
- 构建：`nest build` → `dist/main.js`。

### apps/web —— Vue 3 + Vite 6 前端（PWA）

- Vue 3.5 + Pinia + vue-router 4 + `unplugin-vue-components`。
- PWA：`vite-plugin-pwa` injectManifest（`src/sw.ts`，workbox-precaching），manifest 名「云上工时」。
- API 基址（`src/api/request.ts`）：开发为 `http://localhost:10002/api`；生产为同源相对路径 `/api`。
- 构建：`vue-tsc --noEmit && vite build` → `dist/`。

### docker/ —— 远程部署运行时

- `Dockerfile`：Playwright 官方镜像（`v1.59.1-jammy`）承载 `node dist/main.js`（钉钉自动化需要浏览器）。
- `docker-compose.yaml`：单服务 `fuck-api`，宿主 `apps/api` 目录挂载至 `/app`，`NODE_ENV=production`、`TZ=Asia/Shanghai`，端口 `10016→10002`。
- `openresty/conf.d/my.conf`：前端静态托管 + SPA 回退（`try_files $uri /index.html`）。
- `DEPLOY.md`：服务器上传布局与启动细则。

## 关键约定

- API 响应统一信封 `{ code, msg, data }`；鉴权请求头 `x-gzdata-token`。
- 前后端类型各自维护，无共享包；DTO 位于各模块 `dto/`。
