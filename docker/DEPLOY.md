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
