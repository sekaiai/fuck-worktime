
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

部署拓扑：Web 服务器（OpenResty）托管前端静态文件，并把同源 `/api` 与 `/vpn-admin` 反向代理到后端容器（NestJS，容器内 `10002`）。后端镜像基于 Playwright 官方镜像（自带钉钉自动化所需浏览器），**默认只启动 `fuck-api` 一个容器**：访问内网工时系统所需的 aTrust 隧道由后端内嵌的 `zju-connect` 子进程提供（纯协议、纯用户态代理，无需 TUN 网卡或 `NET_ADMIN`）。完整细则见 [docker/DEPLOY.md](docker/DEPLOY.md)。

### 1. 构建产物

在本地或 CI 执行：

```bash
pnpm build:api
pnpm build:web
./scripts/build-zju-connect.sh   # 产出 apps/api/bin/linux-amd64/zju-connect（服务器用，需 Go 1.25+）
```

- **在开发机（本机）交叉编译即可，服务器不需要装 Go，也不需要上传源码或整个项目**：脚本产出的是 `ELF 64-bit x86-64, statically linked` 静态二进制，不依赖服务器 glibc 版本，只需把这一个文件上传到 `apps/api/bin/zju-connect` 并 `chmod +x`
- 「与服务器一致」只要求 **OS/CPU 架构**一致：脚本固定产出 `linux/amd64`，服务器 `uname -m` 为 `x86_64` 时直接可用；若为 `aarch64`（ARM），需把脚本里的 `build_one linux amd64` 改为 `build_one linux arm64`
- `apps/api/bin/zju-connect` 是本机平台（macOS）那份，仅本地开发用，不要上传到服务器
- 已有服务器环境可跳过构建，直接复用上次上传的二进制（升级 `zju-connect` 版本时才需要重新编译）

### 2. 上传运行时布局

仅上传运行时内容，源码与 lockfile 不上传：

```text
<部署目录>/
├─ apps/api/
│  ├─ dist/          # pnpm build:api 产物
│  ├─ node_modules/  # 生产依赖（新增依赖后需重新上传，见第 8 节）
│  ├─ data/          # user-config.json、vpn-admin/ 状态与凭证（升级时保留，勿删）
│  ├─ bin/
│  │  └─ zju-connect # 纯协议模式必需的 Linux amd64 静态二进制（scripts/build-zju-connect.sh 编译）
│  ├─ package.json
│  └─ .env           # 由 apps/api/.env.example 创建
├─ apps/web/
│  └─ dist/          # 前端静态文件
└─ docker/
   ├─ docker-compose.yaml
   ├─ docker-compose.cdp.yaml # 可选：旧图形容器一键回退
   ├─ .env            # 由 docker/.env.example 创建（VPN_ADMIN_TOKEN 等）
   └─ openresty/
      └─ conf.d/
         └─ my.conf
```

### 3. 配置环境变量

- `apps/api/.env`（容器内 `/app/.env`，由 `apps/api/.env.example` 创建）：AI（`AI_API_URL` / `AI_API_KEY` / `AI_MODEL`）、Web Push（`VAPID_*`）等业务配置。`PORT` 保持默认 `10002`——compose 未注入 `PORT`，改掉会让 `127.0.0.1:10016→10002` 端口映射失效。
- `docker/.env`（compose 变量插值，由 `docker/.env.example` 创建）：`VPN_ADMIN_TOKEN`（必填，强随机串，占位值会被后端拒绝）、`VPN_CONSOLE_URL`、`MAIL_USER` / `MAIL_PASS`，以及可选 `FUCK_API_HOST_DIR`、`VPN_PROTOCOL_PORTAL_ORIGIN` 等。
- **优先级**：`docker-compose.yaml` 的 `environment` 中写死的键（`VPN_DRIVER=protocol`、`TIMES_PROXY_URL`、`VPN_PROBE_PROXY`、`ZJU_CONNECT_BIN=/app/bin/zju-connect`、`VPN_PROTOCOL_HTTP_BIND` / `SOCKS_BIND`）优先于 `/app/.env`，要改它们需编辑 compose 文件；`docker/.env` 只对 compose 里以 `${VAR}` 引用的键生效，不会覆盖写死注入的值。
- 钉钉凭据、推送订阅等运行时数据存放在 `data/user-config.json`，不通过环境变量注入。

### 4. 启动后端容器

```bash
cd docker
# 若服务器上曾跑过旧三容器方案，先 down 再 up，避免容器名冲突
docker compose down
docker compose up -d
```

- 镜像：Playwright `v1.59.1-jammy`，启动命令 `node dist/main.js`；默认 compose 只有 `fuck-api` 一个服务（`restart: always`、`stop_grace_period: 15s`），不再依赖 `fuck-atrust` / `fuck-atrust-cdp`
- 固定环境：`NODE_ENV=production`、`TZ=Asia/Shanghai`
- 端口映射：宿主 `127.0.0.1:10016` → 容器 `10002`（仅回环监听，外部经 OpenResty `/api` 反代）
- 卷挂载：默认 `/home/fuck-working/apps/api` → `/app`，可用 `docker/.env` 的 `FUCK_API_HOST_DIR` 覆盖；该目录内必须含 `bin/zju-connect`
- 隧道代理 `127.0.0.1:10881`（HTTP）/ `127.0.0.1:11081`（SOCKS5）只在容器内回环监听，**不映射宿主机端口**
- 日志：`local` 驱动 10MB×3 滚动；`zju-connect` 子进程输出带 `[zju-connect]` 前缀汇入 `fuck-api` 日志
- `docker stop` / `down` 时后端 `enableShutdownHooks()` 会先终止 `zju-connect` 子进程再退出，不留孤儿进程

启动后验证：

```bash
curl -sS http://127.0.0.1:10016/api/vpn-admin/status   # 期望 "state":"logged_in","driver":"protocol"
docker compose logs -f fuck-api
```

### 5. 首次登录 VPN（/vpn-admin 扫码）

工时系统 `times.gzbdgc.com.cn:8099` 仅经 aTrust VPN 可达，因此首次部署必须先在管理页完成一次登录：

1. 打开 `https://<你的域名>/vpn-admin`，输入 `VPN_ADMIN_TOKEN`；
2. 用钉钉 App 扫描页面二维码并在手机确认（二维码约 105s 自动换新）；
3. 进入短信环节后后端**自动下发验证码**到门户绑定手机（页面显示脱敏手机号与「重发短信」按钮），填入验证码提交；
4. 状态变为「已登录」后工时相关功能即可用；凭证落盘 `apps/api/data/vpn-admin/client-data.json`（0600），后续后端/容器重启自动复用会话，**无需重新扫码**。

若刚启动时短暂显示「会话失效」，等待约 10s（启动 8s 强制复查 + 失败探针缓存 10s）即可自动转绿；跨天门户会话过期后才需要重新扫码+短信。

### 6. 前端托管

将 `apps/web/dist` 交由 Nginx / OpenResty 托管：

- SPA 回退：`location / { try_files $uri /index.html; }`
- 生产前端请求同源相对路径 `/api`，需将 `/api` 反向代理到后端（默认 `http://127.0.0.1:10016`）；`/api/` 反代与 `/vpn-admin`（含 `noindex` 与可选 Basic Auth）配置已写入 [docker/openresty/conf.d/my.conf](docker/openresty/conf.d/my.conf)，请按证书配置 HTTPS（管理员口令与二维码都经该链路传输）

### 7. VPN（纯协议 zju-connect 内嵌隧道，访问内网工时系统必需）

当前 `times.gzbdgc.com.cn:8099` 仅经 aTrust 零信任 VPN 可达。默认采用**纯协议方案**（`VPN_DRIVER=protocol`）：后端内嵌运行单个 Go 二进制 [zju-connect](https://github.com/mythologyli/zju-connect)（RSS 约 15MB、空闲 CPU ≈ 0），在 `fuck-api` 内提供本地 HTTP 代理 `127.0.0.1:10881`，`TIMES_PROXY_URL` 指向该代理，**不再需要** kenvix 图形容器（Electron/VNC/Chromium，约 476MB+）或 CDP 桥。

- 登录管理页 `/vpn-admin`：后端纯 HTTP 完成钉钉二维码生成/轮询（过期自动换码）、票据交换、HMAC 签名 `reportEnv` 与认证链；进入短信环节后**自动发送验证码**到门户绑定手机（页面展示脱敏手机号与「重发短信」按钮，无需人工先点发送），前端只需展示二维码与提交短信验证码；验证通过后自动拉起隧道并等待代理就绪再做一次探针确认
- 后台监控固定每 10 分钟运行，不受 `SCHEDULE_ENABLED=false` 影响（该开关只暂停自动填报与钉钉业务 Cron）；当前隧道 SID 被明确拒绝时立即告警，普通超时先按 `VPN_PROBE_RETRY_SECONDS`（默认 30 秒）复查一次，仍失败按连接异常告警而不会误判会话失效
- 会话凭证持久化在 `apps/api/data/vpn-admin/client-data.json`（0600），后端或容器重启后自动复用 `sid` 恢复隧道，无需重新扫码；`zju-connect` 异常退出按 5s→60s 退避自动重启（上限 8 次）；跨天门户会话过期后需重新扫码+短信
- 完整认证链时序、协议细节与实测数据见 [.trae/documents/VPN_ADMIN_CONSOLE_PLAN.md](.trae/documents/VPN_ADMIN_CONSOLE_PLAN.md) 第 14 节
- 管理页使用独立口令 `VPN_ADMIN_TOKEN`（不能为默认占位值），VPN 失效、短信超时会发送邮件提醒（`MAIL_USER` / `MAIL_PASS`）
- 二进制构建与部署：`./scripts/build-zju-connect.sh` 产出 Linux amd64 静态二进制，详见 [docker/DEPLOY.md](docker/DEPLOY.md)
- 回退：使用 `docker/docker-compose.cdp.yaml`（`VPN_DRIVER=cdp`，恢复原 `fuck-atrust` 图形容器与 `8888` 代理；该模式下需在 `docker/.env` 配 `ATRUST_VNC_PASSWORD`，且 kenvix 镜像需已离线导入）。切换时必须先 `docker compose down` 再用回退文件 `up -d`，否则容器名冲突；旧 `docker/atrust-data` 目录保留以便随时回退

### 8. 更新（升级）流程

后端代码、前端静态文件、`zju-connect` 二进制或依赖变更后，按下面步骤滚动更新：

1. **本地重新构建**（只构建变更部分）：
   ```bash
   pnpm build:api && pnpm build:web
   ./scripts/build-zju-connect.sh   # 仅升级 zju-connect 版本时需要
   ```
2. **上传产物**：覆盖 `apps/api/dist/`、`apps/web/dist/`，升级隧道客户端时一并覆盖 `apps/api/bin/zju-connect`（记得 `chmod +x`）。**不要删除 `apps/api/data/`**——其中含钉钉凭据与 `vpn-admin/client-data.json`，删掉后需要重新扫码 + 短信。
3. **依赖变更时重新上传 `apps/api/node_modules/`**：本轮纯协议改造新增了纯 JS 依赖 `qrcode`，旧服务器 `node_modules` 不含它，需在同架构（Linux x64）环境执行 `pnpm install --prod` 后上传，或在服务器上直接安装。
4. **重启后端容器**：
   ```bash
   cd docker
   docker compose up -d --force-recreate   # 或 docker compose down && docker compose up -d
   ```
   - 仅前端变更时无需重启后端，替换 `apps/web/dist` 后重载 OpenResty（`nginx -s reload`）即可
   - 切换 compose 文件（默认纯协议 ↔ CDP 回退）必须先 `docker compose down`
5. **验证**：
   ```bash
   curl -sS http://127.0.0.1:10016/api/vpn-admin/status
   docker compose logs --tail 100 fuck-api
   ```
   期望 `state: logged_in`、`driver: protocol`；若为 `session_expired`，打开 `/vpn-admin` 重新扫码 + 短信。启动初期（隧道尚未监听）可能先失败一次，约 10s 内会自动转绿。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm install` | 安装全部依赖 |
| `pnpm dev` | 后端开发模式 |
| `pnpm dev:web` | 前端开发模式 |
| `pnpm build:api` | 构建后端 |
| `pnpm build:web` | 构建前端 |
| `docker compose up -d` | 远程启动后端容器（在 `docker/` 目录下执行） |
| `docker compose up -d --force-recreate` | 更新 `dist/` 或 `bin/zju-connect` 后重建后端容器（在 `docker/` 目录下执行） |
| `./scripts/build-zju-connect.sh` | 编译内嵌 VPN 客户端 `zju-connect`（Linux amd64 + 本机各一份，需 Go 1.25+） |
