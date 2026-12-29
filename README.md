
作为一个没人权的外包，活一堆工资才几千，真没心思每天去填那工时。

如果你也是云山贵州的外包，也许你也需要这。
自用地址：https://ys.kun123.fun

# 云上工时

钉钉工时填报辅助工具：支持手机号/扫码登录钉钉、周工时填报、AI 生成填报内容、定时自动填充与 Web Push 提醒，前端为可安装的 PWA。

- 后端：`apps/api` —— NestJS 11 + TypeScript（Playwright 驱动钉钉网页端）
- 前端：`apps/web` —— Vue 3 + Vite 6 + TypeScript + PWA
- 包管理：`pnpm@10.8.1` workspace，两个应用统一放在 `apps/` 下

## 目录结构

```text
.
├─ apps/
│  ├─ api/    # NestJS 后端（全局前缀 /api，默认端口 10002）
│  └─ web/    # Vue 3 + Vite PWA 前端
├─ docker/    # 远程部署运行时（默认纯协议 Compose、CDP 回退 Compose、OpenResty 配置，见 docker/DEPLOY.md）
├─ scripts/   # 辅助脚本（build-zju-connect.sh 编译内嵌 VPN 客户端）
└─ .trae/     # 架构文档与变更日志
```

## 本地部署

### 1. 前置要求

- Node.js ≥ 20（NestJS 11 / Vite 6 要求）
- pnpm 10.8.1（可用 `corepack enable` 启用）
- 使用钉钉自动化功能时需安装 Playwright 浏览器：

```bash
cd apps/api && pnpm exec playwright install chromium
```

### 2. 安装依赖

```bash
pnpm install
```

### 3. 配置环境变量

```bash
cp apps/api/.env.example apps/api/.env
```

| 变量 | 说明 |
| --- | --- |
| `PORT` | 后端监听端口，默认 `10002` |
| `AI_API_URL` / `AI_API_KEY` / `AI_MODEL` | OpenAI 兼容 AI 服务，用于 AI 生成填报内容 |
| `VAPID_SUBJECT` / `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Web Push 推送必需；密钥对生成：`npx web-push generate-vapid-keys --json` |
| `VPN_DRIVER` | VPN 驱动：`protocol`（默认，内嵌 zju-connect 纯协议隧道）或 `cdp`（旧 kenvix 图形容器回退） |
| `TIMES_PROXY_URL` | 可选。访问内网工时系统（`times.gzbdgc.com.cn`）的 HTTP 代理；纯协议模式未设置时自动为 `http://127.0.0.1:10881`（跟随 `VPN_PROTOCOL_HTTP_BIND`），CDP 模式配 `http://fuck-atrust:8888`（本机直连容器代理时 `http://127.0.0.1:8888`）。工时 axios 走该代理，Playwright 仅工时域名走代理（`.dingtalk.com` 直连） |
| `ZJU_CONNECT_BIN` / `VPN_PROTOCOL_*` | 可选纯协议参数：二进制路径（默认找 `bin/zju-connect`）、`VPN_PROTOCOL_PORTAL_ORIGIN`（门户源）、`VPN_PROTOCOL_HTTP_BIND`（默认 `127.0.0.1:10881`）、`VPN_PROTOCOL_SOCKS_BIND`（默认 `127.0.0.1:11081`） |
| `VPN_ADMIN_TOKEN` | `/vpn-admin` 管理台独立口令（不能为占位默认值，未配置则管理接口返回 503） |
| `MAIL_USER` / `MAIL_PASS` | VPN 告警邮件（QQ 邮箱 `smtp.qq.com:587`）；`MAIL_PASS` 留空则只记事件不发信 |

钉钉凭据、推送订阅等运行时数据存放于 `apps/api/data/user-config.json`（运行时生成，不纳入版本库）。

### 4. 启动开发服务

```bash
pnpm dev      # 后端，http://localhost:10002（API 前缀 /api）
pnpm dev:web  # 前端，Vite Dev Server
```

开发模式下浏览器请求同源 `/api`，Vite 将请求转发到本地后端。后端使用自定义端口时，启动两个服务时使用相同的 `PORT`。

### 5. 构建产物

```bash
pnpm build:api   # 输出 apps/api/dist
pnpm build:web   # 输出 apps/web/dist（构建前执行 vue-tsc 类型检查）
```

## 远程部署

部署拓扑：Web 服务器托管前端静态文件，并将同源 `/api` 反向代理到后端容器（NestJS，容器内 `10002`）。后端镜像基于 Playwright 官方镜像（自带钉钉自动化所需浏览器）。完整细则见 [docker/DEPLOY.md](docker/DEPLOY.md)。

### 1. 构建产物

在本地或 CI 执行：

```bash
pnpm build:api
pnpm build:web
```

### 2. 上传运行时布局

仅上传运行时内容，源码与 lockfile 不上传：

```text
<部署目录>/
├─ apps/api/
│  ├─ dist/          # pnpm build:api 产物
│  ├─ node_modules/  # 生产依赖
│  ├─ data/          # user-config.json 运行时数据
│  ├─ bin/
│  │  └─ zju-connect # 纯协议模式必需的 Linux amd64 静态二进制（scripts/build-zju-connect.sh 编译）
│  ├─ package.json
│  └─ .env           # 由 .env.example 创建
├─ apps/web/
│  └─ dist/          # 前端静态文件
└─ docker/
   ├─ docker-compose.yaml
   ├─ docker-compose.cdp.yaml # 可选：旧图形容器一键回退
   ├─ .env
   └─ openresty/
      └─ conf.d/
         └─ my.conf
```

### 3. 后端运行时环境

在服务器上创建 `apps/api/.env`（至少 `PORT`，建议同时配置 AI 与 VAPID 各项）。钉钉凭据等仍存放在 `data/user-config.json`，不通过环境变量注入。

### 4. 启动后端容器

```bash
cd docker
docker compose up -d
```

- 镜像：Playwright `v1.59.1-jammy`，启动命令 `node dist/main.js`
- 固定环境：`NODE_ENV=production`、`TZ=Asia/Shanghai`
- 端口映射：宿主 `127.0.0.1:10016` → 容器 `10002`（仅回环监听，外部经 OpenResty `/api` 反代）
- 卷挂载：默认 `/home/fuck-working/apps/api` → `/app`，可用 `docker/.env` 的 `FUCK_API_HOST_DIR` 覆盖

### 5. 前端托管

将 `apps/web/dist` 交由 Nginx / OpenResty 托管：

- SPA 回退：`location / { try_files $uri /index.html; }`
- 生产前端请求同源相对路径 `/api`，需将 `/api` 反向代理到后端（默认 `http://127.0.0.1:10016`）；`/api/` 反代与 `/vpn-admin`（含 `noindex` 与可选 Basic Auth）配置已写入 [docker/openresty/conf.d/my.conf](docker/openresty/conf.d/my.conf)，请按证书配置 HTTPS

### 6. VPN（纯协议 zju-connect 内嵌隧道，访问内网工时系统必需）

当前 `times.gzbdgc.com.cn:8099` 仅经 aTrust 零信任 VPN 可达。默认采用**纯协议方案**（`VPN_DRIVER=protocol`）：后端内嵌运行单个 Go 二进制 [zju-connect](https://github.com/mythologyli/zju-connect)（RSS 约 15MB、空闲 CPU ≈ 0），在 `fuck-api` 内提供本地 HTTP 代理 `127.0.0.1:10881`，`TIMES_PROXY_URL` 指向该代理，**不再需要** kenvix 图形容器（Electron/VNC/Chromium，约 476MB+）或 CDP 桥。

- 登录管理页 `/vpn-admin`：后端纯 HTTP 完成钉钉二维码生成/轮询（过期自动换码）、票据交换、HMAC 签名 `reportEnv` 与认证链；进入短信环节后**自动发送验证码**到门户绑定手机（页面展示脱敏手机号与「重发短信」按钮，无需人工先点发送），前端只需展示二维码与提交短信验证码；验证通过后自动拉起隧道并等待代理就绪再做一次探针确认
- 会话凭证持久化在 `apps/api/data/vpn-admin/client-data.json`（0600），后端或容器重启后自动复用 `sid` 恢复隧道，无需重新扫码；`zju-connect` 异常退出按 5s→60s 退避自动重启（上限 8 次）；跨天门户会话过期后需重新扫码+短信
- 完整认证链时序、协议细节与实测数据见 [.trae/documents/VPN_ADMIN_CONSOLE_PLAN.md](.trae/documents/VPN_ADMIN_CONSOLE_PLAN.md) 第 14 节
- 管理页使用独立口令 `VPN_ADMIN_TOKEN`（不能为默认占位值），VPN 失效、短信超时会发送邮件提醒（`MAIL_USER` / `MAIL_PASS`）
- 二进制构建与部署：`./scripts/build-zju-connect.sh` 产出 Linux amd64 静态二进制，详见 [docker/DEPLOY.md](docker/DEPLOY.md)
- 回退：使用 `docker/docker-compose.cdp.yaml`（`VPN_DRIVER=cdp`，恢复原 `fuck-atrust` 图形容器与 `8888` 代理；该模式下需在 `docker/.env` 配 `ATRUST_VNC_PASSWORD`）

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm install` | 安装全部依赖 |
| `pnpm dev` | 后端开发模式 |
| `pnpm dev:web` | 前端开发模式 |
| `pnpm build:api` | 构建后端 |
| `pnpm build:web` | 构建前端 |
| `docker compose up -d` | 远程启动后端容器（在 `docker/` 目录下执行） |
