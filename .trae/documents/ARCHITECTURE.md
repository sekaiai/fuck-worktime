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
  - `vpn-admin`：aTrust VPN 独立运维台后端（`/api/vpn-admin/*`）：默认纯协议驱动（`vpn-protocol.service.ts`：HTTP 钉钉扫码+签名 reportEnv+短信验证，内嵌管理 zju-connect 子进程并提供 `127.0.0.1:10881` 代理），保留 `VPN_DRIVER=cdp` 旧图形容器控制；工时站点探针（失败缓存 10s、成功 60s）、QQ 邮件告警；独立 `X-VPN-Admin-Token` 鉴权与按 IP 限流。
- 配置来源：
  - `.env` / `apps/api/.env`：`PORT`、`AI_API_URL` / `AI_API_KEY` / `AI_MODEL`、`VAPID_*`（模板见 `apps/api/.env.example`）；VPN 相关 `VPN_DRIVER`（默认 `protocol`）、`TIMES_PROXY_URL`（protocol 未设时自动取 `http://<VPN_PROTOCOL_HTTP_BIND>`）、`ZJU_CONNECT_BIN`、`VPN_PROTOCOL_PORTAL_ORIGIN`、`VPN_PROTOCOL_HTTP_BIND`（默认 `127.0.0.1:10881`）、`VPN_PROTOCOL_SOCKS_BIND`（默认 `127.0.0.1:11081`）、`VPN_CDP_URL`（仅 cdp）、`VPN_ADMIN_TOKEN`、`VPN_PORTAL_URL`、`VPN_PROBE_URL`、`VPN_PROBE_PROXY`（空则回退 `TIMES_PROXY_URL`）、`VPN_PROBE_INTERVAL_SECONDS`、`VPN_PROBE_TIMEOUT_MS`、`VPN_CONSOLE_URL`、`MAIL_USER` / `MAIL_PASS`。Docker 下部分键由 compose `environment` 固定注入，详见 `docker/DEPLOY.md`。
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
- `docker-compose.yaml`（默认纯协议）：仅 `fuck-api` 一个服务，Playwright 镜像承载 `node dist/main.js`，内嵌子进程 zju-connect（二进制位于 `/app/bin/zju-connect`，本地代理 `127.0.0.1:10881`，纯用户态无需 `/dev/net/tun` 或 `NET_ADMIN`）。宿主目录 `${FUCK_API_HOST_DIR:-/home/fuck-working/apps/api}` 挂载至 `/app`（凭证存 `data/vpn-admin/client-data.json`），端口 `127.0.0.1:10016→10002`（仅回环）。
- `docker-compose.cdp.yaml`（回退方案）：恢复 `fuck-atrust`（kenvix 图形容器，VNC `5901`、代理 `8888`）、`fuck-atrust-cdp`（socat 桥 `55555→9222`）与 `fuck-api`（`VPN_DRIVER=cdp`）。
- `scripts/build-zju-connect.sh`：固定版本 `zju-connect v1.3.1` 静态交叉编译脚本（Go 1.25+，`CGO_ENABLED=0`），产物在 `apps/api/bin/`（已 gitignore）。纯协议认证链与协议细节见 [VPN_ADMIN_CONSOLE_PLAN.md](./VPN_ADMIN_CONSOLE_PLAN.md) 第 14 节。
- `openresty/conf.d/my.conf`：前端静态托管 + SPA 回退（`try_files $uri /index.html`）+ `/api/` 反代到 `fuck_api_backend`（默认 `127.0.0.1:10016`）+ `location = /vpn-admin`（`X-Robots-Tag noindex`、可选 Basic Auth）。
- `DEPLOY.md`：服务器上传布局（`/home/fuck-working`）与启动细则。

## 关键约定

- API 响应默认信封 `{ code, msg, data }`，业务鉴权请求头 `x-gzdata-token`；**例外**：`vpn-admin` 模块按方案约定返回裸 JSON 对象（前端 `unwrapApiData` 同时兼容），鉴权头为 `X-VPN-Admin-Token`（独立口令 `VPN_ADMIN_TOKEN`）。
- 架构/模块/compose/环境变量变更时须同步更新本文件。
- 前后端类型各自维护，无共享包；DTO 位于各模块 `dto/`。
