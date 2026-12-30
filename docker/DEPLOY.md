# Docker Deployment

## Upload Layout

Upload only the following content to the server:

```text
/home/fuck-working/
  apps/
    api/
      dist/
      node_modules/
      data/
      bin/
        zju-connect          # Linux amd64 静态编译的 zju-connect（纯协议模式必需）
      package.json
      .env
    web/
      dist/
  docker/
    docker-compose.yaml
    docker-compose.cdp.yaml  # 可选：旧图形容器回退方案
    .env
    openresty/
      conf.d/
        my.conf
```

Do not upload `apps/api/src`, `apps/web/src`, workspace root source files, or lockfiles when deploying this runtime layout.

## Backend Runtime Env

Create `/home/fuck-working/apps/api/.env` from `apps/api/.env.example`.

Required runtime keys:

- `PORT`

Note: DingTalk credentials, push subscriptions, and LLM keys are stored in `apps/api/data/user-config.json` and are not injected via environment variables.

## Start

Run Docker Compose from `/home/fuck-working/docker`:

```bash
docker compose up -d
```

## VPN：纯协议 zju-connect（访问内网工时系统必需，默认方案）

`times.gzbdgc.com.cn:8099` 仅经 aTrust 零信任 VPN 可达。默认采用**纯协议模式**（`VPN_DRIVER=protocol`）：`fuck-api` 容器启动时由后端内嵌拉起单 Go 二进制 `zju-connect` 作为子进程，提供纯用户态 HTTP 代理 `127.0.0.1:10881` 与 SOCKS5 `127.0.0.1:11081`（仅容器内回环，不映射宿主机）。

相比旧方案（kenvix 官方容器内 Electron + Chromium + Xvnc + 桌面，实测约 476MB、CPU 14%）：

- **资源占用极低**：`zju-connect` 实测 RSS 约 15MB、空闲 CPU ≈ 0%；
- **不需要特权能力**：纯用户态代理模式无需 `/dev/net/tun`、`NET_ADMIN` 或 `sysctls`；
- **不需要 VNC / CDP / socat 桥**：`/vpn-admin` 页面直接展示后端生成的钉钉二维码 DataURL，扫码与短信验证全程纯 HTTP；
- **保留原有依赖**：`fuck-api` 仍使用 Playwright 基础镜像，因为工时填报/钉钉登录自动化仍使用 Playwright 浏览器；Playwright 访问工时站点同样经 `TIMES_PROXY_URL`（`.dingtalk.com` 等域名已 bypass 直连）。

### 前置条件

- Linux amd64 宿主机，Docker Compose v2
- 宿主机可访问 VPN 门户：`curl -sk -o /dev/null -w '%{http_code}\n' https://117.187.5.139:44431/portal/` 返回 `200`

### 1. 构建并上传 zju-connect 二进制

`zju-connect` 为开源纯协议客户端（固定版本 `v1.3.1`），二进制不入 Git 仓库。**在开发机交叉编译即可，服务器无需安装 Go，也无需上传源码或整个项目**——产物为 `ELF 64-bit x86-64, statically linked` 静态二进制，不依赖宿主机 glibc 版本；只要服务器 `uname -m` 为 `x86_64`（amd64）即可直接运行，`aarch64` 则需把脚本中的 `build_one linux amd64` 改为 `build_one linux arm64`。

```bash
# 在开发机执行；同时产出 Linux amd64（服务器用）和本机平台（本地开发用）两份二进制
./scripts/build-zju-connect.sh

# 若无法拉取 GitHub，可先在本地准备好 v1.3.1 源码目录后离线编译：
ZJU_SRC_DIR=/path/to/zju-connect ./scripts/build-zju-connect.sh
```

只需上传 `apps/api/bin/linux-amd64/zju-connect` **这一个文件**（`apps/api/bin/zju-connect` 是本机 macOS 那份，不要上传），并赋予可执行权限（容器内 `/app` 即宿主机 `/home/fuck-working/apps/api`）：

```bash
scp apps/api/bin/linux-amd64/zju-connect <user>@<server>:/tmp/zju-connect
ssh <user>@<server> 'mkdir -p /home/fuck-working/apps/api/bin && mv /tmp/zju-connect /home/fuck-working/apps/api/bin/zju-connect && chmod +x /home/fuck-working/apps/api/bin/zju-connect'
```

### 2. 配置 docker/.env

```bash
VPN_ADMIN_TOKEN=<强随机串，管理台口令，不能保留默认 change-me-admin-token>
VPN_CONSOLE_URL=https://<你的域名>/vpn-admin
MAIL_USER=am@logacg.com
MAIL_PASS=<QQ邮箱授权码，可选，留空则不发邮件>
```

- `VPN_ADMIN_TOKEN` 是 `/vpn-admin` 页面口令；未配置或仍为 `change-me-admin-token` 时管理接口返回 503。可用 `openssl rand -hex 24` 生成。
- 纯协议模式不需要 `ATRUST_VNC_PASSWORD`（仅回退 `cdp` 图形容器时使用）。
- `fuck-api` 的卷挂载默认 `/home/fuck-working/apps/api:/app`（与本文件布局一致）。若部署在其他目录，在 `docker/.env` 设置 `FUCK_API_HOST_DIR=<你的 apps/api 绝对路径>`。

### 3. 启动与首次登录（/vpn-admin 网页完成）

```bash
cd /home/fuck-working/docker
# 若之前运行过旧三容器方案，先停掉旧栈避免容器名占用：
# docker compose down
docker compose up -d
docker compose logs -f fuck-api   # 观察 zju-connect 启动日志
```

浏览器打开 `https://<站点>/vpn-admin`，输入 `VPN_ADMIN_TOKEN`：

1. 无已保存凭证时会自动显示钉钉二维码（每约 105 秒自动刷新防过期）；
2. 用钉钉 App 扫码并在手机上确认，后端自动交换票据、签名 `reportEnv` 进入短信阶段并**自动发送验证码**；
3. 页面出现短信输入框和脱敏手机号（如 `136****5005`），填入验证码提交（短信到达慢可点「重发短信」，有 55s 间隔保护）；
4. 后端拿到 `sid` Cookie 后写入 `/home/fuck-working/apps/api/data/vpn-admin/client-data.json`（权限 0600），并拉起 `zju-connect`；探针实测 `times.gzbdgc.com.cn:8099` 返回 2xx 后状态变为「已登录」。

若容器重启或后端重启：只要 `client-data.json` 存在，后端启动时会直接复用其中的会话 Cookie 拉起隧道，无需重新扫码（已实测验证）。跨天门户会话过期后，页面会出现「重新扫码登录」按钮，重扫一次即可。

### 4. 验证

```bash
# 容器内直接经本地 10881 代理访问工时站点，应返回 200（直连时为超时）
docker compose exec fuck-api sh -lc 'curl -sS -x http://127.0.0.1:10881 -o /dev/null -w "%{http_code} %{time_total}\n" https://times.gzbdgc.com.cn:8099/'

# 轻量状态接口（免鉴权，应返回 "state":"logged_in","driver":"protocol"）
curl -sS http://127.0.0.1:10016/api/vpn-admin/status

# 后端启动日志应出现：工时上游代理：http://127.0.0.1:10881/
docker compose logs fuck-api | grep -E "工时上游代理|zju-connect"
```

然后在业务页面完整验证：获取钉钉二维码 → 扫码登录 → 获取用户信息 → 拉取工时/项目列表 → 填报成功。

### 5. 运维与故障处理

- **后台监控**：VPN 管理服务独立每 10 分钟探测一次 `https://times.gzbdgc.com.cn:8099/`（`maxRedirects: 0` 严格 2xx 才算成功），不受 `SCHEDULE_ENABLED=false` 影响；页面/状态接口仍按探针缓存（成功 60s、失败 10s）刷新。当前隧道 SID 被 zju-connect 日志明确拒绝或探针返回认证失效（401/403/3xx）时立即判 `session_expired` 并告警；普通超时/连接错误先等待 `VPN_PROBE_RETRY_SECONDS`（默认 30 秒）复查一次，仍失败才判 `browser_unavailable` 并按连接异常告警，不会误判为会话失效。若持久化的 `logged_in` 状态超过 20 分钟未成功探测，状态接口也会按陈旧数据处理并报告 `browser_unavailable`（`probeStale: true`）。
- **探针/代理优先级**：隧道实测 200 时优先判 `logged_in`（即使登录页残留），但当前隧道日志已确认 SID 被拒绝时仍判 `session_expired`；隧道不通且尚未确认 SID 失效时，短信阶段优先于 `session_expired`。
- **短信安全限制**：门户对错误验证码有次数限制（例如 10 次），连续输错达到上限会被作废，需点「重新扫码」。
- **日志**：`zju-connect` 子进程的 stdout/stderr 直接汇入 `fuck-api` 日志（前缀 `[zju-connect]`），受 Docker `local` logging 10MB×3 滚动限制，不会写爆磁盘。启动初期出现的 `aTrust anti-MITM request nonce mismatch` 在 zju-connect v1.3.1 中为非致命日志，随后 `Already logged in` 正常建隧道即可忽略。
- **端口说明**：`10881`/`11081` 仅绑定在 `fuck-api` 容器内 `127.0.0.1`，宿主机与外网均无法直连；诊断时请用 `docker compose exec fuck-api ...`。

### 6. 回滚方案

**代码内回退开关（CDP 图形容器模式）**：

`apps/api` 完整保留了 `cdp` 驱动实现（`vpn-cdp.service.ts`）。当纯协议隧道在服务器上遇到兼容问题（如门户强制升级协议、终端合规检测拦截）时，用随附的回退 compose 一键恢复旧栈：

```bash
cd /home/fuck-working/docker
docker compose down
# 确保 .env 中配置了 ATRUST_VNC_PASSWORD 与 VPN_ADMIN_TOKEN，且 kenvix 镜像已导入
docker compose -f docker-compose.cdp.yaml up -d
```

`docker-compose.cdp.yaml` 会启动 `fuck-atrust`（`8888` 代理、仅回环 `5901` VNC）+ `fuck-atrust-cdp`（内网 `9222` socat 桥）+ `fuck-api`（注入 `VPN_DRIVER=cdp`、`TIMES_PROXY_URL=http://fuck-atrust:8888`、`VPN_CDP_URL=http://fuck-atrust:9222`），`/vpn-admin` 自动切回 CDP 控制与二维码截图逻辑。

**仅临时直连验证**：在 `fuck-api` 环境变量中去掉 `TIMES_PROXY_URL` 并设置 `VPN_PROBE_PROXY=""`（需直连可达内网，否则仅恢复业务进程本身）。

## VPN 登录管理台（/vpn-admin）

独立运维入口，用于网页获取钉钉二维码、提交短信验证码、查看 VPN 会话状态；不依赖主站用户登录态。

### 入口与鉴权

- 页面：`https://<站点>/vpn-admin`（前端独立路由，不挂导航入口；请勿公开宣传）
- 管理员口令：`docker/.env` 的 `VPN_ADMIN_TOKEN`，页面首次打开时输入并保存在 `sessionStorage`，请求头 `X-VPN-Admin-Token`
- 未配置 `VPN_ADMIN_TOKEN` 时管理接口返回 503；口令错误返回 401
- 建议在 OpenResty 对 `/vpn-admin` 与 `/api/vpn-admin/` 再加一层 Basic Auth 与 HTTPS；纯协议模式不再开放 CDP 9222、VNC 5901、代理 8888 端口
- 生产必须配置 HTTPS：管理员口令与二维码都经 HTTPS 传输；`fuck-api` 的 `10016` 只绑定宿主机 `127.0.0.1`，外部无法绕过 OpenResty 直连后端

### OpenResty 配置（已内置在 `openresty/conf.d/my.conf`）

仓库中的 `docker/openresty/conf.d/my.conf` 已包含：`/api/` 反向代理到 `fuck_api_backend`（默认 `http://127.0.0.1:10016`）、`location = /vpn-admin`（SPA 回退 + `X-Robots-Tag noindex` + 注释好的 Basic Auth）：

- 若 OpenResty 装在宿主机或使用 `network_mode: host`：默认 `127.0.0.1:10016` 直接可用。
- 若 OpenResty 是独立容器：把 upstream 改为 `host.docker.internal:10016`（Linux 需配网关/`extra_hosts`），或加入同一 compose 网络后改为 `fuck-api:10002`。
- 当前 Compose 给同机独立 OpenResty 额外绑定 Docker 网关 `172.17.0.1:10016`；若没有这类代理，可删除该条端口映射。网关地址以宿主机实际 Docker 配置为准，不要改为 `0.0.0.0`。
- 使用已有用户数据恢复部署时，可先在 `docker/.env` 设置 `SCHEDULE_ENABLED=false` 暂停自动填报与钉钉业务 Cron；它不会修改用户保存的配置，也不会禁用手动接口。VPN 后台监控不受该开关影响，仍每 10 分钟检查一次隧道。
- 前端 `apps/web/dist` 需上传到容器内 root 指向的 `/usr/local/openresty/nginx/html`（或按实际 root 调整）。
- HTTPS：在 443 server 中配置证书并反代同样 location，HTTP 8000 跳转 HTTPS；Basic Auth 取消 `my.conf` 中两行注释并用 `htpasswd` 生成密码文件。

### 架构增量

- 后端模块 `apps/api/src/vpn-admin/`：
  - `vpn-protocol.service.ts`（默认）：纯 HTTP 钉钉扫码/短信认证链 + HMAC-SHA256 `reportEnv` 签名 + `zju-connect` 子进程守护（异常退出指数退避重启、最多 8 次后等待人工处理）；
  - `vpn-cdp.service.ts`：仅 `VPN_DRIVER=cdp` 回退模式启用；
  - `vpn-probe.service.ts`：工时站点探针（成功缓存 60s、失败缓存 10s，单飞合并）；普通超时/连接失败先等待 `VPN_PROBE_RETRY_SECONDS`（默认 30s）复查一次，仍失败发送连接异常告警；只有明确 SID 失效或认证跳转才判会话失效；
  - 状态持久化：`apps/api/data/vpn-admin/status.json`；凭证持久化：`apps/api/data/vpn-admin/client-data.json` 与设备标识 `protocol-device.json`。
- `main.ts` 启用了 `app.enableShutdownHooks()`，后端收到 `SIGTERM`（如 `docker stop`）时会先停止子进程 `zju-connect` 再退出，不留孤儿进程。

### 环境变量一览

**生效位置说明**：后端进程读的是容器环境变量（优先级高于 `/app/.env`）。在 `docker-compose.yaml` 中，`VPN_DRIVER=protocol`、`TIMES_PROXY_URL`、`VPN_PROBE_PROXY`、`ZJU_CONNECT_BIN=/app/bin/zju-connect`、`VPN_PROTOCOL_HTTP_BIND` / `SOCKS_BIND` 是**写死注入**的，要改它们需编辑 compose 文件；下表中其余以 `${VAR}` 引用的变量才从 **`docker/.env`** 读取。`PORT` 未在 compose 注入（默认容器内 `10002`），请勿在 `apps/api/.env` 中改成其他端口以免 `10016:10002` 映射失效。

| 变量 | 说明 |
| --- | --- |
| `VPN_DRIVER` | `protocol`（默认，纯协议 zju-connect）或 `cdp`（回退图形容器）；`docker-compose.cdp.yaml` 已自动注入 `cdp` |
| `VPN_ADMIN_TOKEN` | 管理台管理员口令（必填，强随机串；默认占位值 `change-me-admin-token` 视为未配置） |
| `VPN_CONSOLE_URL` | 管理台公网地址，用于邮件内直达链接，如 `https://ys.kun123.fun/vpn-admin` |
| `TIMES_PROXY_URL` | 工时请求代理；纯协议模式留空即自动使用 `http://<VPN_PROTOCOL_HTTP_BIND>`（默认 `http://127.0.0.1:10881`） |
| `VPN_PROTOCOL_PORTAL_ORIGIN` | 纯协议模式门户源，默认 `https://117.187.5.139:44431`（未设时回退解析 `VPN_PORTAL_URL` 的 origin） |
| `ZJU_CONNECT_BIN` | `zju-connect` 路径，默认 `/app/bin/zju-connect`（依次查 `cwd/bin`、`<api>/bin`、PATH） |
| `VPN_PROTOCOL_HTTP_BIND` / `VPN_PROTOCOL_SOCKS_BIND` | 隧道本地代理监听地址，默认 `127.0.0.1:10881` / `127.0.0.1:11081`（仅回环，不映射宿主） |
| `VPN_PROBE_PROXY` | 探针代理，留空自动跟随 `TIMES_PROXY_URL` / 纯协议默认代理 |
| `VPN_PROBE_INTERVAL_SECONDS` / `VPN_PROBE_TIMEOUT_MS` | 探针节奏（成功缓存 60s、失败缓存 10s）与单次超时，默认 `60` / `8000` |
| `VPN_PROBE_RETRY_SECONDS` | 普通探针失败后的单次复查间隔，默认 `30` 秒；确认 SID 无效不受此延迟限制 |
| `SCHEDULE_ENABLED` | `false` 时暂停自动填报与钉钉业务 Cron，手动接口仍可用；VPN 后台监控固定每 10 分钟运行 |
| `MAIL_USER` | 发信账号（默认 `am@logacg.com`），收件人也默认同此账号 |
| `MAIL_PASS` | QQ 邮箱授权码；留空则禁用邮件，不影响探针与页面 |
| （内置默认） | SMTP 固定为 `smtp.qq.com:587`、`secure=false`，无需配置 |
| `VPN_ALERT_COOLDOWN_HOURS` | 同一告警重复发送冷却，默认 6 小时 |
| `VPN_SMS_TIMEOUT_MINUTES` | 等待短信验证超时告警阈值，默认 10 分钟 |
| `VPN_QR_TTL_SECONDS` | 前端二维码有效期倒计时估算时长，默认 120 秒（纯协议后端另按内置 `QR_AUTO_REFRESH_MS = 105s` 自动换新二维码） |
| `ATRUST_VNC_PASSWORD` | **仅回退 `cdp` 模式需要** |

### 接口

均位于 `/api/vpn-admin`，除 `GET /status`（免鉴权只读）外都要求 `X-VPN-Admin-Token`：

- `GET /status`：轻量状态（`state`、`lastCheckAt`、`lastSuccessAt`、`probeLatencyMs`、`consecutiveFailures`、`vpnAdminEnabled`、`driver`）
- `GET /state`：控制台全量快照（含 `driver`、`qrImage` data URL、`qrVersion`、`qrExpiresAt`、`smsPhoneHint`、`smsExpiresAt`、`sessionExpiredAlertAt`、`smsAttemptsLeft`、`message`、`events` 等）
- `POST /qr/refresh`：刷新登录二维码（纯协议模式重新走 `authConfig` 并生成钉钉二维码；按 IP 限流 6 次/分钟）
- `POST /sms`：提交短信验证码 `{ "code": "123456" }`（按 IP 限流 5 次/分钟；错误次数超限时返回门户提示）。纯协议模式下进入短信环节时已**自动发送首条验证码**；校验通过后接口会等待 `10881` 代理监听（最多约 10s）并立即强制探针一次再返回，因此成功时通常直接看到 `logged_in`（前端该请求超时为 25s）
- `POST /sms/resend`：重发短信验证码（纯协议模式，内部 55s 冷却 + 按 IP 限流 3 次/分钟；前端超时 20s）
- `POST /test-mail`：发送测试邮件验证 SMTP 配置（按 IP 限流 3 次/5 分钟）

所有接口响应带 `Cache-Control: no-store`；口令连续错误按 IP 限流，返回 429。

### 状态流与告警

- 页面状态：`qr_waiting`（待扫码，二维码由后端直接生成）/ `sms_waiting`（待短信验证）/ `logged_in` / `session_expired` / `qr_expired`（CDP 模式常见；纯协议模式会自动换码因此极少出现）/ `browser_unavailable`（CDP 浏览器不可达，或纯协议模式确认连接异常/探针状态陈旧）
- 邮件告警：当前隧道 SID 确认无效立即发送会话失效；普通探测超时/连接异常等待约 30 秒复查，仍失败发送连接异常（不误报会话失效）；另含二维码过期（CDP 模式）、短信验证超时（默认 10 分钟），以及 `session_expired`/`browser_unavailable` 恢复到 `logged_in` 时的恢复通知。同类型告警在发送中互斥并按冷却时间（默认 6 小时）去重，发送失败 5 分钟后可重试
- 页面轮询：前端按状态自动调整间隔，页面隐藏时暂停

### 验证

```bash
# 轻量状态（免鉴权）
curl -sS http://127.0.0.1:10016/api/vpn-admin/status

# 快照（需要口令）
curl -sS -H "X-VPN-Admin-Token: $VPN_ADMIN_TOKEN" http://127.0.0.1:10016/api/vpn-admin/state

# 测试邮件
curl -sS -X POST -H "X-VPN-Admin-Token: $VPN_ADMIN_TOKEN" http://127.0.0.1:10016/api/vpn-admin/test-mail

# 状态与凭证持久化文件（宿主机）
cat apps/api/data/vpn-admin/status.json
ls -la apps/api/data/vpn-admin/client-data.json
```
