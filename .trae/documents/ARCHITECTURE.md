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
  - `vpn-admin`：aTrust VPN 独立运维台后端（`/api/vpn-admin/*`）：CDP 控制登录页、工时站点探针、QQ 邮件告警；独立 `X-VPN-Admin-Token` 鉴权与按 IP 限流，不依赖钉钉用户登录态。
- 配置来源：
  - `.env` / `apps/api/.env`：`PORT`、`AI_API_URL` / `AI_API_KEY` / `AI_MODEL`、`VAPID_*`（模板见 `apps/api/.env.example`）；VPN 相关 `TIMES_PROXY_URL`、`VPN_CDP_URL`、`VPN_ADMIN_TOKEN`、`VPN_PORTAL_URL`、`VPN_PROBE_URL`、`VPN_PROBE_PROXY`、`VPN_CONSOLE_URL`、`MAIL_USER` / `MAIL_PASS`。
  - `TIMES_PROXY_URL` 生效时：`TimesClient`/`TimesheetService` axios 走该代理；Playwright 浏览器仅工时域名走代理（`.dingtalk.com` 等经 `proxy.bypass` 直连）。
  - `apps/api/data/user-config.json`：钉钉凭据、推送订阅等运行时数据（gitignore，不入库）。
- 构建：`nest build` → `dist/main.js`。

### apps/web —— Vue 3 + Vite 6 前端（PWA）

- Vue 3.5 + Pinia + vue-router 4 + `unplugin-vue-components`。
- PWA：`vite-plugin-pwa` injectManifest（`src/sw.ts`，workbox-precaching），manifest 名「云上工时」。
- API 基址（`src/api/request.ts`）：开发为 `http://localhost:10002/api`；生产为同源相对路径 `/api`。
- 构建：`vue-tsc --noEmit && vite build` → `dist/`。

### docker/ —— 远程部署运行时

- `Dockerfile`：Playwright 官方镜像（`v1.59.1-jammy`）承载 `node dist/main.js`（钉钉自动化需要浏览器）。
- `docker-compose.yaml`：三服务——
  - `fuck-atrust`：aTrust 客户端 + Chromium + HTTP 代理（VNC `5901`、代理 `8888` 仅绑 `127.0.0.1`）；
  - `fuck-atrust-cdp`：共享 `fuck-atrust` 网络命名空间，socat 把 `55555` 桥到内网 `9222`（不映射宿主；后端访问时自动带 `Host: 127.0.0.1:55555`）；
  - `fuck-api`：Playwright 镜像承载 `node dist/main.js`，宿主目录 `${FUCK_API_HOST_DIR:-/home/fuck-working/apps/api}` 挂载至 `/app`，端口 `127.0.0.1:10016→10002`（仅回环，外部经反代）。
- `openresty/conf.d/my.conf`：前端静态托管 + SPA 回退（`try_files $uri /index.html`）+ `/api/` 反代到 `fuck_api_backend`（默认 `127.0.0.1:10016`）+ `location = /vpn-admin`（`X-Robots-Tag noindex`、可选 Basic Auth）。
- `DEPLOY.md`：服务器上传布局（`/home/fuck-working`）与启动细则。

## 关键约定

- API 响应默认信封 `{ code, msg, data }`，业务鉴权请求头 `x-gzdata-token`；**例外**：`vpn-admin` 模块按方案约定返回裸 JSON 对象（前端 `unwrapApiData` 同时兼容），鉴权头为 `X-VPN-Admin-Token`（独立口令 `VPN_ADMIN_TOKEN`）。
- 架构/模块/compose/环境变量变更时须同步更新本文件。
- 前后端类型各自维护，无共享包；DTO 位于各模块 `dto/`。
