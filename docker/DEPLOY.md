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
      package.json
      .env
    web/
      dist/
  docker/
    docker-compose.yaml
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

## VPN：aTrust 容器（访问内网工时系统必需）

`times.gzbdgc.com.cn:8099` 仅经 aTrust 零信任 VPN 可达。Compose 中的 `fuck-atrust` 运行 aTrust 客户端并提供本地 HTTP 代理 `8888`；`fuck-api` 通过 `TIMES_PROXY_URL=http://fuck-atrust:8888` 让工时相关请求（`TimesClient`、`TimesheetService` 的 axios 以及 Playwright 浏览器）走该代理，AI 接口与 Web Push 仍直连。

### 前置条件

- Linux amd64 宿主机，Docker Compose v2，`/dev/net/tun` 存在
- 宿主机可访问 VPN 门户：`curl -sk -o /dev/null -w '%{http_code}\n' https://117.187.5.139:44431/portal/` 返回 `200`
- 容器需要 `NET_ADMIN` 与 `/dev/net/tun`，VNC 与代理端口只绑定 `127.0.0.1`

### 1. 导入镜像

Docker Hub 不可直连时使用离线包导入：

```bash
xz -dc docker-atrust-autologin-amd64.tar.xz | docker load
docker tag kenvix/docker-atrust-autologin:amd64 kenvix/docker-atrust-autologin:latest
```

### 2. 配置 docker/.env

```bash
ATRUST_VNC_PASSWORD=<强密码，仅用于 VNC>
```

`ATRUST_VNC_PASSWORD` 会注入容器环境变量 `PASSWORD`（aTrustLogin 约定的 VNC 密码变量名）。登录为钉钉扫码 + 短信验证，无需在配置中保存 VPN 账号密码。

### 3. 首次登录（人工一次）

```bash
cd /home/fuck-working/docker
docker compose up -d
# 本机执行，经 SSH 隧道访问容器 VNC 桌面
ssh -L 5901:127.0.0.1:5901 <user>@<server>
# 另开终端（macOS）：open vnc://127.0.0.1:5901
```

在 VNC 中的 Chromium 页面里：勾选 Terms of Use → 钉钉扫码 → 输入短信验证码，页面跳到 `iwork.gzbdgc.com.cn:32379` 即登录成功。`ATRUST_OPTS` 中 `--login_timeout=1800`，超时后需重新操作。登录态持久化在 `docker/atrust-data`（映射容器 `/root`）。

### 4. 验证

```bash
# 容器状态与虚拟网卡
docker compose ps
docker exec fuck-atrust sh -lc 'ip -o link | grep utun'

# 后端经代理访问工时站点，应返回 200（直连时为超时）
docker compose exec fuck-api sh -lc 'curl -sS -x http://fuck-atrust:8888 -o /dev/null -w "%{http_code} %{time_total}\n" https://times.gzbdgc.com.cn:8099/'

# 钉钉登录页经代理可访问，应返回 302
docker compose exec fuck-api sh -lc 'curl -sS -x http://fuck-atrust:8888 -o /dev/null -w "%{http_code}\n" https://login.dingtalk.com/'

# 后端启动日志应出现：工时上游代理：http://fuck-atrust:8888
docker compose logs fuck-api | grep 工时上游代理
```

然后在页面完整验证：获取钉钉二维码 → 扫码登录 → 获取用户信息 → 拉取工时/项目列表 → 填报成功。

### 5. 运维与故障处理

- 工时接口大面积超时或 500 时，先看 `docker compose logs --tail 100 fuck-atrust`；多为 VPN 会话过期，按第 3 步经 VNC 重新扫码/输入验证码即可
- 容器内仅 HTTP 代理 `8888` 可用于访问内网（SOCKS5 `1080` 实测超时，不要使用）
- 门户若强制升级客户端导致旧镜像无法连接，需用官方 deb 通过 `docker-easyconnect` 仓库的 `VPN_TYPE=ATRUST` 重新构建镜像
- 建议对代理访问工时站点结果做定时探测告警（如每 5 分钟 `curl -x http://127.0.0.1:8888 https://times.gzbdgc.com.cn:8099/`）

### 6. 回滚

- 代码侧：`TIMES_PROXY_URL` 未设置时代理逻辑不生效，与直连行为一致
- 部署侧：从 `docker-compose.yaml` 移除 `TIMES_PROXY_URL` 与 `depends_on` 后重建 `fuck-api`；或 `docker compose stop fuck-atrust`

## VPN 登录管理台（/vpn-admin）

独立运维入口，用于网页获取钉钉二维码、提交短信验证码、查看 VPN 会话状态；不依赖主站用户登录态。

### 入口与鉴权

- 页面：`https://<站点>/vpn-admin`（前端独立路由，不挂导航入口；请勿公开宣传）
- 管理员口令：`docker/.env` 的 `VPN_ADMIN_TOKEN`，页面首次打开时输入并保存在 `sessionStorage`，请求头 `X-VPN-Admin-Token`
- 未配置 `VPN_ADMIN_TOKEN` 时管理接口返回 503；口令错误返回 401
- 建议在 OpenResty 对 `/vpn-admin` 与 `/api/vpn-admin/` 再加一层 Basic Auth 与 HTTPS；不要将 CDP（9222）、VNC（5901）、代理（8888）暴露公网

### 架构增量

- `docker-compose.yaml` 新增 `fuck-atrust-cdp`：与 `fuck-atrust` 共享网络命名空间，用 `/usr/bin/socat` 把 Chromium 调试端口 `127.0.0.1:55555` 以 `9222` 暴露给 compose 内网（不映射宿主机端口）
- 后端新增独立模块 `apps/api/src/vpn-admin/`（`/api/vpn-admin/*`），含 CDP 控制、60s 状态探针、状态持久化（`apps/api/data/vpn-admin/status.json`）、邮件告警
- `ATRUST_OPTS` 的 `--login_timeout` 调整为 `86400`，避免登录过程中脚本刷新门户打断验证码输入

### 必需/可选环境变量（docker/.env）

| 变量 | 说明 |
| --- | --- |
| `VPN_ADMIN_TOKEN` | 管理台管理员口令（必填，强随机串） |
| `VPN_CONSOLE_URL` | 管理台公网地址，用于邮件内直达链接，如 `https://ys.kun123.fun/vpn-admin` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | SMTP 服务（留空则禁用邮件，不影响探针与页面） |
| `SMTP_USER` / `SMTP_PASS` | SMTP 账号与授权码 |
| `MAIL_FROM` / `MAIL_TO` | 发件人与收件人（`MAIL_TO` 支持逗号分隔多个） |
| `VPN_ALERT_COOLDOWN_HOURS` | 同一告警重复发送冷却，默认 6 小时 |
| `VPN_SMS_TIMEOUT_MINUTES` | 等待短信验证超时告警阈值，默认 10 分钟 |
| `VPN_QR_TTL_SECONDS` | 二维码前端倒计时估算时长，默认 120 秒 |
| `VPN_CDP_URL` / `VPN_PORTAL_URL` / `VPN_PROBE_URL` / `VPN_PROBE_PROXY` | 默认值已在 compose 中给出，通常无需修改 |

### 接口

均位于 `/api/vpn-admin`，除 `GET /status`（免鉴权只读）外都要求 `X-VPN-Admin-Token`：

- `GET /status`：轻量状态（`state`、`lastCheckAt`、`lastSuccessAt`、`probeLatencyMs`、`consecutiveFailures`、`vpnAdminEnabled`）
- `GET /state`：控制台全量快照（含 `qrImage` data URL、`qrVersion`、`qrExpiresAt`、`message`、`events`、`mailConfigured`、`mailTo` 等）
- `POST /qr/refresh`：导航到门户登录页并生成/刷新二维码
- `POST /sms`：提交短信验证码 `{ "code": "123456" }`（每分钟最多 5 次）
- `POST /test-mail`：发送测试邮件验证 SMTP 配置

### 状态流与告警

- 探针：每 60 秒经 `http://fuck-atrust:8888` 请求 `https://times.gzbdgc.com.cn:8099/`（10s 超时），连续失败 3 次判 `session_expired`
- 页面状态：`qr_waiting`（待扫码）/ `sms_waiting`（待短信验证）/ `qr_expired`（二维码过期）/ `logged_in` / `session_expired` / `browser_unavailable`
- 邮件告警：会话失效、二维码过期、短信验证超时（默认 10 分钟），以及 `session_expired -> logged_in` 的恢复通知；同类型告警按冷却时间去重
- 页面轮询：前端按状态自动调整间隔（2–60s），页面隐藏时暂停

### 验证

```bash
# 轻量状态（免鉴权）
curl -sS http://127.0.0.1:10016/api/vpn-admin/status

# 快照（需要口令）
curl -sS -H "X-VPN-Admin-Token: $VPN_ADMIN_TOKEN" http://127.0.0.1:10016/api/vpn-admin/state

# CDP 桥内网可达（在 fuck-api 容器内）
docker compose exec fuck-api sh -lc 'curl -sS http://fuck-atrust:9222/json | head -c 200'

# 测试邮件
curl -sS -X POST -H "X-VPN-Admin-Token: $VPN_ADMIN_TOKEN" http://127.0.0.1:10016/api/vpn-admin/test-mail

# 状态持久化文件
cat apps/api/data/vpn-admin/status.json
```

首次使用：启动容器后打开 `/vpn-admin`，输入 `VPN_ADMIN_TOKEN` → 页面显示二维码 → 钉钉扫码 → 页面出现短信验证码输入框 → 提交 → 状态变为「已登录」。二维码过期时点击「刷新二维码」；会话失效时点击「重新扫码登录」。VNC 登录仍作为兜底保留。

