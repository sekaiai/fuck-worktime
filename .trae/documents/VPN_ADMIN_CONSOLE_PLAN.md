# VPN 登录管理台实施方案

> **当前默认架构已切换（2026-12-29 晚）**：默认运行 **方案 B 纯协议模式**（`VPN_DRIVER=protocol`，后端内嵌 `zju-connect` + 纯 HTTP 认证链），不再依赖 kenvix 图形栈、Chromium、VNC 与 CDP。
> **当前架构与协议实现见 [第 14 节](#14-方案-b纯协议-atrustzju-connect架构与实现当前默认2026-12-29)；第 1–13 节为旧 CDP 图形容器方案的设计与审查记录，现仅作为 `VPN_DRIVER=cdp` 回退模式的参考保留。**
>
> 状态：纯协议模式 P0–P4 与 CDP 回退均已实施
> 关联模块：`apps/api`（`vpn-admin`、`common/times-proxy.ts`）、`apps/web`（`/vpn-admin`）、`docker/`、`scripts/build-zju-connect.sh`
> 前置文档：[README.md](../../README.md)、[docker/DEPLOY.md](../../docker/DEPLOY.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. 背景与目标

工时系统上游 `https://times.gzbdgc.com.cn:8099` 现仅能通过深信服 aTrust 零信任 VPN 访问（门户 `https://117.187.5.139:44431`）。验证结论：

- 未连 VPN 时 `times.gzbdgc.com.cn:8099` TCP 超时（解析为 `117.187.19.235`）；`login.dingtalk.com` 正常（302）。**只有工时站点需要走 VPN**。
- 服务器不能直接装 `vpn/` 下的 aTrust 2.5.16.30 deb：安装脚本要求活跃的 X11/Wayland 图形会话，且包内没有登录 CLI，登录只能走图形界面。

目标：

1. 在服务器上以容器方式运行 aTrust 并完成登录，让后端只把工时相关流量走 VPN（P0，已实现）。
2. 提供一个网页，用于远程获取二维码、提交短信验证码，替代每次都要 VNC 登录（P1）。
3. 持续监听 VPN 登录/隧道状态（P2）。
4. 登录失效、二维码过期、短信验证超时时发送邮件提醒（P3）。

管理层定位：**本质是独立运维管理台**，但为节省资源，前端作为现有 web 的独立路由 `/vpn-admin`，后端作为现有 api 的独立模块 `/api/vpn-admin/*`，不新增容器/域名/仓库；隔离通过独立鉴权与独立数据目录保证，不侵入主站业务代码。

---

## 2. P0 已落地内容（已合入 master）

提交：`b2fc9ec`（api 代理接入）、`20df4f2`（compose 与文档）。

### 2.1 代理链路

- `apps/api/src/common/times-proxy.ts`
  - `getTimesProxyUrl()`：读取环境变量 `TIMES_PROXY_URL`，为空则直连。
  - `createTimesHttpsAgent()`：有代理时 `HttpsProxyAgent(proxyUrl, { rejectUnauthorized: false })`，否则原 `Agent({ rejectUnauthorized: false })`。
  - `getBrowserProxy()`：返回 `{ server: proxyUrl } | undefined`。
- `apps/api/src/user/times.client.ts`、`apps/api/src/timesheet/timesheet.service.ts`：axios 实例改用 `createTimesHttpsAgent()`，并显式 `proxy: false` 禁用 axios 自带的 env 代理探测。
- `apps/api/src/dingtalk/dingtalk.service.ts`：两处 `chromium.launch` 按条件追加 `proxy`（仅在设置 `TIMES_PROXY_URL` 时）。
- `apps/api/src/main.ts`：启动日志打印 `工时上游代理：http://fuck-atrust:8888` 或未配置提示。
- `apps/api/package.json` / `pnpm-lock.yaml`：显式依赖 `https-proxy-agent@7.0.6`。
- 未接代理的调用不变：`ai.service.ts`（AI 接口）、Web Push。

### 2.2 Compose 服务（docker/docker-compose.yaml）

- 新增 `fuck-atrust`：
  - 镜像 `kenvix/docker-atrust-autologin:latest`（amd64，来自 ModelScope 离线包 `docker-atrust-autologin-amd64.tar.xz`）
  - `devices: /dev/net/tun`，`cap_add: NET_ADMIN`，`sysctls: net.ipv4.conf.default.route_localnet=1`，`shm_size: 512m`
  - 环境变量：`TZ=Asia/Shanghai`、`URLWIN=1`、`ATRUST_OPTS=--portal_address="https://117.187.5.139:44431" --login_timeout=1800`、`PASSWORD=${ATRUST_VNC_PASSWORD}`（VNC 密码）
  - 卷：`./atrust-data:/root`（登录态持久化）
  - 端口仅绑定 `127.0.0.1:5901`（VNC）、`127.0.0.1:8888`（HTTP 代理诊断）
  - 日志轮换 `local` 10m × 3
- `fuck-api` 增加 `TIMES_PROXY_URL=http://fuck-atrust:8888` 与 `depends_on: fuck-atrust`。
- 移除过时的 `version: '3.7'`，`sysctl` 修正为 Compose 规范的 `sysctls`。
- `docker/.env.example`：`ATRUST_VNC_PASSWORD=<强密码>`（模板值以 `docker/.env.example` 为准）；`.gitignore` 忽略 `/vpn/`、`docker/atrust-data/`、`docker/.env`。

### 2.3 本地实测结果

| 验证项 | 结果 |
| --- | --- |
| 容器启动登录（VNC + Chromium） | 勾选 Terms of Use → 钉钉扫码 → 短信验证码（测试时收到 6 位数字）→ 跳转 `iwork.gzbdgc.com.cn:32379` 即成功 |
| 隧道 | 容器内生成 `utun7`，约 38 条 `10.228.x.x` 内网路由 |
| 经 HTTP 代理 8888 访问工时站点 | `curl -x http://127.0.0.1:8888 https://times.gzbdgc.com.cn:8099/` → HTTP 200，约 0.2–0.33s |
| 经代理访问钉钉登录 | 302（代理可转发非内网域名）；容器直连 dingtalk 也 302（未全量劫持） |
| 经代理访问 `TimesClient.getUserInfo` | 约 330ms 收到上游业务响应（无效 token 返回业务 401，说明链路已通） |
| Playwright 带 `proxy` 打开工时站点 | 200，标题「客户关系与项目工时管理系统」 |
| SOCKS5 1080 | 访问内网超时，**不可用**，统一使用 HTTP 8888 |
| compose 配置 | `docker compose config` 校验通过 |

### 2.4 已知问题（需在 P1 中处理）

1. **自动登录脚本判定不了登录成功**：`kenvix/docker-atrust-autologin` 的 `is_logged()` 只认门户 URL 片段 `app_center / user_info / app_apply / device_manage`，而本项目短信验证后浏览器跳到 `iwork.gzbdgc.com.cn:32379/...`，脚本会一直停在 `wait_for_manual_login`，到 `login_timeout` 后重开门户并再次等待。对当前已登录的 aTrust 隧道无影响，但：
   - 远程网页控制台不能依赖该脚本的登录态判定；
   - 其超时重刷门户可能打断正在输入的验证码。建议把 `--login_timeout` 放大（如 86400）并由我们的 `vpn-admin` 模块独立管理登录页面；后续可考虑用精简入口脚本替代（仅保留 aTrust 客户端与 VNC/Chromium，去掉自动登录逻辑）。
2. 容器内 Chromium 调试端口 `55555` 只监听 `127.0.0.1`，同 compose 其他容器访问不到，需要内网桥接（见 3.4）。
3. 门户若强制升级客户端，旧镜像可能登录失败，需用官方 deb 经 `docker-easyconnect` 的 `VPN_TYPE=ATRUST` 重新构建镜像。

---

## 3. 目标架构

### 3.1 总体结构

```
浏览器（管理员）
   │  HTTPS  /vpn-admin  （现有 web SPA 的独立路由，独立 token 鉴权）
   ▼
OpenResty（现有） ── /api/vpn-admin/* ──► fuck-api（NestJS，现有容器）
                                             ├─ VpnAdminModule（新增，独立 Guard / 探针 / 邮件）
                                             │     ├─ CDP ──► fuck-atrust:9222（socat 桥）
                                             │     │                 └─ 127.0.0.1:55555（Chromium）
                                             │     └─ 探针 ──► http://fuck-atrust:8888 ──► times.gzbdgc.com.cn:8099
                                             └─ 既有业务模块（dingtalk / timesheet / push，不变）
   fuck-atrust 容器（aTrust VPN + Chromium + HTTP 代理 8888）
```

### 3.2 边界与原则

| 项 | 约定 |
| --- | --- |
| 前端 | 放在现有 `apps/web`，新增独立路由 `/vpn-admin`；不挂导航入口，直达 URL |
| 后台鉴权 | 独立管理员口令 `X-VPN-Admin-Token`（env `VPN_ADMIN_TOKEN`），存 `sessionStorage`；**不复用**用户钉钉登录态 |
| 主站关系 | 主站一行不改（除 router 与 request.ts 的两处小改）；不改 `App.vue`、`sw.ts`、`main.css`、`home.ts`、顶栏 |
| 后端 | 新增独立 `apps/api/src/vpn-admin/` 模块，前缀 `/api/vpn-admin/*`；与业务模块互不引用 |
| 数据 | `apps/api/data/vpn-admin/`（状态、事件、告警冷却），不复用 `user-config.json` |
| 安全 | 控制台页面与接口强制 HTTPS + 管理员口令；建议 OpenResty 再叠一层 Basic Auth；CDP / VNC / 代理端口不暴露公网 |

**重要**：`/vpn-admin` 路由必须 `meta.requiresAuth = false`。原因：主站钉钉登录的 `redirect_uri` 指向工时站点，VPN 失效时主站自己也无法登录，运维台必须在「主站不可用」时仍可访问。

### 3.3 状态机（统一词汇）

后端对前端暴露唯一状态字段 `state`：

| state | 含义 | 判定来源 | 默认轮询间隔 |
| --- | --- | --- | --- |
| `qr_waiting` | 等待扫码 | 页面 URL `#/login` 且二维码已加载、未过期 | 3s |
| `sms_waiting` | 等待输入短信验证码 | 页面 URL `#/smsAuth` | 2s |
| `logged_in` | VPN 已登录、隧道正常 | 探针经代理访问工时站点返回 200 | 60s |
| `qr_expired` | 二维码已失效 | 页面出现「二维码已失效，请点击刷新后重试」遮罩 | 5s |
| `session_expired` | 会话失效、隧道不通 | 探针连续 2–3 次失败，或 aTrust 掉线且页面回到门户登录 | 30s |
| `browser_unavailable` | 浏览器/CDP 不可达 | 连不上 CDP 或页面目标不存在 | 30s |

优先级：探针 200 视为 `logged_in`（页面处于 `#/smsAuth` 等登录流程时除外）；探针连续失败即 `session_expired`。

### 3.4 CDP 桥接（内网）

`fuck-atrust` 容器内 Chromium 调试端口监听 `127.0.0.1:55555`。方案：

- 在 compose 增加一个共享 `fuck-atrust` 网络命名空间的 sidecar：
  ```yaml
  fuck-atrust-cdp:
    image: <本机已存在的镜像，如 kenvix/docker-atrust-autologin:latest 覆盖 entrypoint，或内网可拉取的 alpine/socat>
    network_mode: "service:fuck-atrust"
    entrypoint: ["socat", "TCP-LISTEN:9222,bind=0.0.0.0,reuseaddr,fork", "TCP:127.0.0.1:55555"]
    restart: unless-stopped
  ```
  （镜像需包含 `socat`；若拉不到 `alpine/socat`，直接用本地已有的 aTrust 镜像覆盖入口，容器内已带 socat。选型在实施时按服务器网络定。）
- 不把 9222 映射到宿主机 `ports`；仅 compose 内网可达，后端通过 `http://fuck-atrust:9222`（env `VPN_CDP_URL`）访问。
- `GET {CDP}/json` 列出页面 targets；主页面 target 的 `webSocketDebuggerUrl` 用于 `Page.captureScreenshot`、`Runtime.evaluate`。

### 3.5 CDP 操作细节（基于本地实测）

| 动作 | 做法 |
| --- | --- |
| 读页面状态 | 主页面 `Runtime.evaluate` 取 `location.href`，或 CDP `/json` 的 target url + title；分支：`#/login`、`#/smsAuth`、`iwork.gzbdgc.com.cn`、`app_center` 等 |
| 获取二维码截图 | 先确认主页面协议复选框已勾选（`input[type=checkbox].ix-checkbox-input-inner`，未勾选则 `click()`）；对主页面 `Page.captureScreenshot` 截取二维码 iframe 区域（实测 iframe 外框 `x=459.25,y=240.4,w=300,h=230`，viewport 896×495，可按 DOM `iframe.getBoundingClientRect()` 动态取） |
| 刷新二维码 | 二维码 iframe（`src` 含 `portal/qrcode.html`）内找到 `#cover .message_container` 并 `click()`（即页面 `goBack()` → `location.reload()`）；或直接 `Page.reload()`；刷新后等待 3–5s 等二维码重新出现；旧二维码失效时用该操作 |
| 检测二维码过期 | 二维码 iframe 内 `document.body.innerText` 包含「二维码已失效」→ `qr_expired` |
| 提交短信验证码 | 在 `#/smsAuth` 页面：找到可见 `input`（类 `ix-input-inner`），用 `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set` 写入并派发 `input` / `change` 事件（Vue 只认原生输入事件）；再点击文本为 `OK` / `确定` 的按钮；提交后 1.5s 拉一次状态 |
| 登录成功 | 页面跳到 `iwork.gzbdgc.com.cn:32379`（或门户 app_center）；以探针 200 为最终依据，避免仅凭页面跳转误判 |

注意事项：CDP 操作由我们的 `vpn-admin` 模块负责，不与 kenvix 自动登录脚本争抢页面；`login_timeout` 设大避免脚本刷新门户。禁止在日志、状态文件或接口响应中返回短信验证码、Cookie、密码。

---

## 4. 需求一：网页获取二维码与短信验证码

### 4.1 接口契约（全部前缀 `/api/vpn-admin`）

除特别说明外均要求请求头 `X-VPN-Admin-Token: <VPN_ADMIN_TOKEN>`，失败返回 401。

| 方法与路径 | 说明 | 响应 |
| --- | --- | --- |
| `GET /status` | 轻量状态，供 UI 顶部条、可选给主站健康展示（可设为免鉴权只读） | `{ state, lastCheckAt, lastSuccessAt, probeLatencyMs, routeCount, mailTo, vpnAdminEnabled }` |
| `GET /state` | 控制台全量快照（含二维码图片） | 见下 |
| `POST /qr/refresh` | 勾选协议并刷新二维码 | `{ state }`（通常回 `qr_waiting`） |
| `POST /sms` | 提交验证码 `{ code: "123456" }` | `{ state, smsAttemptsLeft, message }` |
| `POST /test-mail` | 发送测试邮件（配置自检） | `{ ok, message }` |
| `GET /events`（可选 SSE） | 状态变化推送，替代轮询 | `text/event-stream` |

`GET /state` 响应：

```ts
interface VpnAdminSnapshot {
  state: VpnState;                 // 见状态机
  qrImage: string | null;          // data:image/png;base64,...；仅 qr_waiting / qr_expired 时返回
  qrVersion: string | null;        // 截图更新时变化（如 sha1 / 时间戳），前端据此决定是否替换 img.src
  qrExpiresAt: string | null;      // ISO 时间，倒计时用
  smsAttemptsLeft: number | null;  // 验证码剩余尝试次数（能从页面读到时）
  message: string | null;          // 最近一次操作结果/错误提示
  lastCheckAt: string | null;
  lastSuccessAt: string | null;
  probeLatencyMs: number | null;
  routeCount: number;              // 内网路由条数（可选）
  mailTo: string | null;
  events: Array<{ at: string; level: 'info'|'warn'|'error'; text: string }>;
}
```

后端实现要点：

- 二维码截图有 TTL（例如 30s）缓存，避免每次 `/state` 都触发 CDP 截图；过期或收到刷新请求时重截。
- 每次 `/state` 读取 CDP 实时状态与探针状态合并成快照；CDP 报错映射为 `browser_unavailable`。
- `/sms` 限流：同一 IP 每分钟最多 5 次；验证码格式 `^\d{4,8}$`；不落盘、不记日志明文。
- 所有时间用 ISO 字符串（UTC），前端本地化展示。

### 4.2 页面设计（`/vpn-admin`）

视觉沿用现有 `main.css` 的令牌：`--color-primary: #346ef5`、`--color-bg-panel`、`--radius-xl/2xl`、`--shadow-soft`，卡片使用 `.card` / `.wfa-card` 风格。管理页**不放**深蓝 hero，保持简洁工具感。

布局（桌面，宽屏）：

- 顶部条：标题「VPN 登录控制台」/ 副标题「aTrust 会话 · 内网工时系统通道」 + 状态徽标（颜色按语义：等待=warning、已登录=success、失效=danger、不可用=gray） + 「x 秒前检查 · 延迟 0.31s」 + 刷新状态按钮。
- 左侧主卡（随状态切换）：
  - `qr_waiting`：约 170px 二维码图 + 三步行进指示（1 扫码 · 2 短信 · 3 完成）+ 「用钉钉扫描二维码」说明 + 有效期倒计时（来自 `qrExpiresAt`）+ 主按钮「刷新二维码」+ 次按钮「用 VNC 登录」（展示 SSH 隧道命令）。
  - `qr_expired`：二维码位置蒙层提示「二维码已失效」+ 刷新按钮。
  - `sms_waiting`：提示文案 + 6 位验证码输入（**单个真实输入框**，`inputmode="numeric"`、`maxlength=6`，大字号等宽字体；不做 6 个独立输入框，避免钉钉 WebView 丢焦点/粘贴失效；视觉上可用 6 个格子展示层）+ 剩余时间/剩余次数 + 「提交验证码」+ 「重新扫码」 + 说明「日志仅记录结果，不记录验证码」。
  - `logged_in`：绿色成功态 + 三项指标卡（最近成功验证 / 连续失败 / 探针延迟）。
  - `session_expired`：红色横幅「工时接口不可用，VPN 会话可能已过期」+ 已发邮件时间 + 「重新扫码登录」。
  - `browser_unavailable`：灰态说明「无法连接 aTrust 浏览器」+ 重启容器与 VNC 指引。
- 右侧两张卡：
  - 会话状态：登录状态、最近检查、内网路由（如「38 条 · utun7」）、邮件提醒（`mailTo`，已启用）。
  - 最近事件：时间线（最多 8 条，`events`），如「探测通过 · 200 · 0.31s」「短信验证通过」「会话失效」「邮件已发出」。
- 指标卡用 `background: var(--muted)` 风格（或项目 `--color-bg-soft`），标签 12px、数值 18–24px。

移动端（<768px）：单列堆叠，二维码缩至约 140px，输入框字号 ≥16px（项目已有防 iOS 放大规则），指标三列改两列/一列。

交互细节：

- 页面可见时轮询：`qr_waiting` 3s / `sms_waiting` 2s / `qr_expired` 5s / `logged_in` 60s / `session_expired` 30s / `browser_unavailable` 30s；`document.visibilityState === 'hidden'` 时暂停，恢复可见立即补拉一次。
- 递归 `setTimeout` 而非 `setInterval`，间隔随 `state` 变化。
- 二维码闪烁：只有 `qrVersion` 变化时才更新 `<img :src>`（维护本地 `qrSrc`）；不要直接绑 `snapshot.qrImage`。
- 倒计时用 `qrExpiresAt` 与本地时间；剩余 <30s 变 warning 色。
- 提交验证码：按钮 loading 禁用防重复；提交后立即拉一次状态，1.5s 后再拉一次，再恢复常规轮询；错误提示统一用页面内联文案（不用全局 Toast），例如「验证码不正确或已过期，还可尝试 N 次」。
- 刷新二维码按钮 5s 防抖；`qr_expired` 不自动刷新（避免扫码过程中二维码被换掉）。
- 首次进入若未保存管理员 token，显示一个极简口令输入层（仅本地校验通过后请求 `/state`；401 时回到输入层）。
- 页面 `<title>` 与路由名独立；`noindex`（若 OpenResty 可配 `X-Robots-Tag: noindex`）。

入口：仅在地址栏直达 `/vpn-admin`，不加顶栏/导航；文档 DEPLOY 中记录地址与管理员口令来源。

### 4.3 前端集成（偷懒但隔离）

新增/修改文件：

| 文件 | 说明 |
| --- | --- |
| `apps/web/src/views/VpnAdminView.vue` | 新增：单页（脚本部分用 `script setup`；状态用 `shallowRef` + `computed`，无需 Pinia）；样式 `scoped`，只用现有 CSS 变量 |
| `apps/web/src/api/vpn-admin.ts` | 新增：接口类型 + `adminRequest<T>(path, init)`；走现有 `apiRequest`/`unwrapApiData`；从 `sessionStorage` 读 `vpnAdminToken` 放入 `X-VPN-Admin-Token`；注意 admin 接口默认超时 15s 偏长，轮询请求传短超时 `AbortSignal`（5s） |
| `apps/web/src/router/index.ts` | 新增 `/vpn-admin` 懒加载路由，`name: 'vpn-admin'`，`meta: { requiresAuth: false }`（独立口令鉴权） |
| `apps/web/src/api/request.ts` | `shouldBypassAuthGate` 增加 `path.startsWith('/vpn-admin/')`，防止未来误走用户 `authGate` |
| `apps/web/src/utils/vpn-admin-status.ts`（可选） | 纯函数：state → 轮询间隔、徽标文案/语义色，便于单测（沿用 `utils/__tests__` 的 node:test 风格） |

不改：`App.vue`、`sw.ts`、`main.css`、`home.ts`、`WorkFillHeader.vue`。

### 4.4 后端模块结构

`apps/api/src/vpn-admin/`：

| 文件 | 职责 |
| --- | --- |
| `vpn-admin.module.ts` | Nest 模块注册，不导出给业务模块 |
| `vpn-admin.controller.ts` | `/api/vpn-admin/*` 路由，参数校验，调用 service |
| `admin-auth.guard.ts` | 校验 `X-VPN-Admin-Token` 与 `VPN_ADMIN_TOKEN`（常量时间比较），`/status` 可选放行 |
| `vpn-cdp.service.ts` | 连 `VPN_CDP_URL`，维护 WebSocket 会话；列 target、截屏、状态探测、勾选协议、刷新二维码、填验证码 |
| `vpn-login.service.ts` | 合并「CDP 页面状态 + 探针状态」得到 `VpnState`，维护内存快照与 TTL 缓存 |
| `vpn-probe.service.ts` | 定时探针 + 状态机 + 持久化（见第 5 节） |
| `vpn-mailer.service.ts` | nodemailer 发送、模板、重试、冷却去重（见第 6 节） |
| `vpn-admin.store.ts` | `apps/api/data/vpn-admin/status.json`、`events.json` 读写（原子写：临时文件 + rename） |
| `dto/` | `SubmitSmsDto` 等（`@IsString`、`@Matches(/^\d{4,8}$/)`） |

注册：`AppModule` 引入 `VpnAdminModule`。配置读取 `process.env`（与 `main.ts` 现有方式一致）或 `ConfigService`（`AiService`/`PushDeliveryService` 已有该用法，二者择一保持一致即可）。

---

## 5. 需求二：监听登录状态

### 5.1 探针（核心依据）

- 定时任务用 `@nestjs/schedule` 的 `@Cron('0 * * * * *')`（每 60s，沿用 `dingtalk-ping.scheduler.ts` 风格）：
  - 通过 `http://fuck-atrust:8888` 请求 `https://times.gzbdgc.com.cn:8099/`（`GET`，10s 超时，可用 axios + `HttpsProxyAgent` 或 `https-proxy-agent`）；
  - 记录 `httpCode`、耗时 `probeLatencyMs`、时间 `lastCheckAt`。
- 判据：
  - 成功（HTTP 200）→ `logged_in`，重置连续失败计数，记录 `lastSuccessAt`；
  - 失败（超时/连接错误/非 2xx）→ 连续失败计数 +1；连续 ≥3 次才判 `session_expired`（避免抖动误报），期间可为 `degraded` 内部态（对外仍 `logged_in` 直到阈值）；
  - 从 `session_expired` 恢复为 `logged_in` 时触发恢复事件（可选邮件）。
- 辅助状态（页面侧）：每 10–30s 或通过 `/state` 读取 CDP 页面状态，用于区分 `qr_waiting / sms_waiting / qr_expired / browser_unavailable`；当页面在登录流程中（门户 `#/login` 或 `#/smsAuth`）而探针不通时，对外状态取页面状态而不是 `session_expired`。
- 状态持久化：`apps/api/data/vpn-admin/status.json`，字段含 `state`、`lastCheckAt`、`lastSuccessAt`、`consecutiveFailures`、`lastAlertState`、`lastAlertAt`、`events`（最近 N 条环形缓冲）。重启后恢复，避免重复告警。
- 接口暴露：`GET /api/vpn-admin/status` 读取当前状态；写入事件日志（仅时间+文案，不含敏感信息）。
- 可选：`GET /api/health` 增加 `vpn: 'ok' | 'down' | 'unknown'`，供主站后续展示提示（本期可不做）。

### 5.2 状态刷新节奏

- 探针：后台常驻 60s。
- 页面：前端按 3.3 状态间隔轮询 `/state`；页面关闭不影响后台探针与告警。

---

## 6. 需求三：过期/失效邮件提醒

### 6.1 通道与配置

- 后端新增依赖 `nodemailer`（仅 `apps/api`）。
- 环境变量（放 `apps/api/.env`；部署时由 `docker/docker-compose.yaml` 的 `env_file` 或 `environment` 传入）：

| 变量 | 说明 |
| --- | --- |
| `MAIL_USER` | 发信账号，默认 `am@logacg.com`；收件人默认同此账号 |
| `MAIL_PASS` | QQ 邮箱授权码（留空则禁用邮件） |
| （内置默认） | SMTP 固定 `smtp.qq.com:587`、`secure=false`，无需配置 |
| `VPN_ALERT_COOLDOWN_HOURS` | 持续失效时重复提醒间隔，默认 6 |

- 凭据不入库、不进日志；未配置 `MAIL_PASS` 时邮件功能禁用并打印告警，不影响探针。
- 提供 `POST /api/vpn-admin/test-mail` 做配置自检（管理员 token）。

### 6.2 触发事件与去重

| 事件 | 触发条件 | 邮件主题/内容要点 |
| --- | --- | --- |
| 会话失效 | `logged_in` → `session_expired`（连续失败达阈值） | 「[云上工时] VPN 会话已失效，请重新登录」；含发生时间、上次成功时间、失败原因、控制台链接、快速验证命令 |
| 二维码过期 | `qr_waiting` → `qr_expired`（处于登录流程中） | 「[云上工时] VPN 登录二维码已失效」；提示打开控制台刷新二维码/扫码 |
| 短信验证超时 | `sms_waiting` 持续超过 10 分钟未完成 | 「[云上工时] VPN 短信验证未完成」；提示重新获取验证码或刷新二维码 |
| 恢复（可选） | `session_expired` → `logged_in` | 「[云上工时] VPN 已恢复」；附恢复时间 |

- 去重/冷却：仅在状态迁移时发；同一异常持续期间按 `VPN_ALERT_COOLDOWN_HOURS` 最多再发一次；记录 `lastAlertState`、`lastAlertAt`（持久化到 `status.json`）。
- 发送失败：重试 2 次（退避 2s/5s），失败只记日志并写 `events`（不含密码/验证码），不阻塞探针；可选回退到现有 Web Push 通道（应急可选，不作主路径）。
- 邮件内容不包含：验证码、Cookie、SMTP 密码、管理员 token。
- 模板：纯文本优先（少量 HTML 亦可），固定格式如下：
  ```
  时间：2026-12-29 11:03:12 +08:00
  事件：VPN 会话已失效（探针连续 3 次超时）
  上次成功：2026-12-29 10:58:02
  处理入口：https://<站点>/vpn-admin
  服务器验证：docker compose exec fuck-api sh -lc 'curl -sS -x http://fuck-atrust:8888 -o /dev/null -w "%{http_code}\n" https://times.gzbdgc.com.cn:8099/'
  ```

---

## 7. Compose / 环境变量 / OpenResty 改动

`docker/docker-compose.yaml`（在 P0 基础上增量）：

- 新增 `fuck-atrust-cdp` sidecar（共享 `fuck-atrust` 网络命名空间，转发 9222 → 127.0.0.1:55555；见 3.4；不映射宿主机端口）。
- `fuck-api` 环境增加：
  - `VPN_CDP_URL=http://fuck-atrust:9222`
  - `VPN_ADMIN_TOKEN=<强随机串>`
  - `VPN_PROBE_URL=https://times.gzbdgc.com.cn:8099/`
  - `VPN_PROBE_PROXY=http://fuck-atrust:8888`
  - `MAIL_USER` / `MAIL_PASS` / `VPN_ALERT_COOLDOWN_HOURS`
- `docker/.env.example` 增加上述变量模板（除既有 `ATRUST_VNC_PASSWORD` 外）；`docker/.env` 不提交。
- 可调：`ATRUST_OPTS` 的 `--login_timeout` 加大（如 86400）避免 kenvix 脚本中途重刷门户。

OpenResty（可选加强，在现有 conf 中）：

```nginx
location = /vpn-admin { auth_basic "vpn-admin"; auth_basic_user_file /etc/nginx/.htpasswd; try_files /index.html =404; }
location /api/vpn-admin/ { auth_basic "vpn-admin"; auth_basic_user_file /etc/nginx/.htpasswd; proxy_pass http://fuck-api:10002; }
```

（若前端走 SPA 路由 `/vpn-admin/*`，实际按现有 SPA 规则处理；关键是 `/api/vpn-admin/` 强制鉴权 + HTTPS，后端 Guard 为必须，Basic Auth 为可选的第二道门。）

---

## 8. 安全与合规

- 先与公司 IT/安全确认：在服务器 Docker 中常驻 aTrust、自动登录脚本、抓取短信验证码是否合规；优先申请专用账号，确认是否允许同账号多端在线（可能互踢）。
- 控制台页面/接口仅 HTTPS 可访问；`X-VPN-Admin-Token` 用高强度随机串；`/sms`、`/qr/refresh` 限流；日志/邮件/响应绝不输出验证码、密码、Cookie。
- VNC（5901）、HTTP 代理（8888）、CDP（9222）都不映射公网；VNC 仅 `127.0.0.1` + SSH 隧道兜底。
- 容器需 `NET_ADMIN` + `/dev/net/tun`，仅使用可信镜像（本地已导入的 kenvix aTrust 镜像）。
- 不提交：`vpn/` 安装包（已在 `.gitignore`）、`docker/atrust-data/`（登录态）、`docker/.env`、任何 SMTP/token 凭据。
- 登录有效期/二次验证依赖门户策略：会话过期需管理员在 `/vpn-admin` 重新扫码 + 输入短信验证码；无自动绕过验证码的设计。

---

## 9. 实施阶段与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0（已完成） | aTrust 容器 + `TIMES_PROXY_URL` 代理接入 + compose + 文档 | 本地/服务器经代理访问工时站点 200；主站登录/工时功能正常；`docker compose config` 通过 |
| P1 | CDP 桥（socat sidecar）+ 后端 `vpn-admin` 模块：`/state`、`/qr/refresh`、`/sms`、鉴权 guard、登录态识别 | 打开 `/vpn-admin` 能看到二维码并刷新；提交短信验证码后状态变 `logged_in`；输入错误验证码有提示；无 token 请求 401 |
| P2 | 前端 `VpnAdminView.vue` + `api/vpn-admin.ts` + 路由 + `request.ts` bypass；token 输入层；移动端适配 | 桌面/移动端按设计渲染；轮询按状态切换；二维码不闪烁；token 过期提示重新输入 |
| P3 | 探针定时任务 + 状态持久化 + 事件时间线 + `/status` + 页面状态徽标 | 拔掉/过期会话后探针 3 次内判 `session_expired`；恢复后回 `logged_in`；重启后状态不丢不乱告警 |
| P4 | SMTP 邮件：告警触发、冷却、测试接口、恢复通知（可选） | 模拟失效收到邮件；6h 内不重复轰炸；`/test-mail` 成功；邮件不含敏感值 |
| P5 | 服务器部署：上传 dist/node_modules、compose up、首次登录、验收、文档更新 | 生产 `/vpn-admin` 可完成扫码+短信登录；`curl` 经代理 200；邮件链路通；回滚步骤可用 |

---

## 10. 服务器部署与首次登录（含 P0，供实施时复用）

1. 服务器前置：`ls -l /dev/net/tun` 存在；`docker compose version` 可用；`curl -sk -o /dev/null -w '%{http_code}\n' https://117.187.5.139:44431/portal/` 返回 200；`docker compose config` 通过。
2. 导入镜像（若尚未）：`xz -dc /tmp/image.tar.xz | docker load && docker tag kenvix/docker-atrust-autologin:amd64 kenvix/docker-atrust-autologin:latest`（离线包来源：ModelScope `kenvix/aTrustLoginRepo`，约 461MB）。
3. 配置 `docker/.env`：`ATRUST_VNC_PASSWORD=<强密码>`，以及第 7 节的 `VPN_ADMIN_TOKEN`、`MAIL_USER`/`MAIL_PASS` 等。
4. 启动：`cd docker && docker compose up -d`（或先 `up -d fuck-atrust fuck-api`）。
5. 首次登录（二选一）：
   - **网页控制台（P1/P2 完成后）**：访问 `https://<站点>/vpn-admin`，输入管理员 token → 页面显示二维码 → 钉钉扫码 → 页面出现验证码输入 → 输入短信验证码 → 状态变 `logged_in`；
   - **VNC 兜底**：本机 `ssh -L 5901:127.0.0.1:5901 user@server` → `open vnc://127.0.0.1:5901`（密码为 `docker/.env` 中的 VNC 密码）→ 勾协议 → 扫码 → 输短信验证码。
6. 验收命令：

```bash
docker compose ps
docker exec fuck-atrust sh -lc 'ip -o link | grep utun'
docker compose exec fuck-api sh -lc 'curl -sS -x http://fuck-atrust:8888 -o /dev/null -w "%{http_code} %{time_total}\n" --max-time 10 https://times.gzbdgc.com.cn:8099/'
docker compose logs fuck-api | grep 工时上游代理   # 工时上游代理：http://fuck-atrust:8888
```

7. 回滚：`TIMES_PROXY_URL` 未设置时代理逻辑不生效；停用管理台只需不访问 `/vpn-admin` 并移除相关 env；停 VPN：`docker compose stop fuck-atrust`（主站直连逻辑恢复，但只要 times 站点仍需 VPN，则主站需依赖它）。无数据库迁移。

---

## 11. 运维要点

- 登录态持久化在 `docker/atrust-data`（卷映射 `/root`），容器重启可复用；会话过期时按第 10.5 步重登。
- 工时接口大面积超时/500 → 看 `docker compose logs --tail 100 fuck-atrust` 与 `/vpn-admin` 状态；通常是会话过期或需要二次验证。
- 仅 HTTP 代理 8888 可用（SOCKS5 1080 实测超时）。
- 门户强制升级时用 `vpn/` 中 deb 经 `docker-easyconnect` `VPN_TYPE=ATRUST` 重建镜像。
- 建议对 `/api/vpn-admin/status`（或代理探测结果）做外部探测/告警兜底。

---

## 12. 待确认事项

1. SMTP 服务商与凭据（企业邮箱/QQ/163，需要授权码），收件人列表。
2. 管理台入口地址：复用现有域名路径 `/vpn-admin` 还是单独子域；是否启用 OpenResty Basic Auth。
3. 是否接受把短信验证码经网页提交（后端 CDP 代填）这一交互；若合规不允许，降级为「网页只展示二维码与状态，短信仍在 VNC 输入」。
4. 是否允许调整 kenvix 容器启动脚本（去掉其自动登录循环、仅保留 aTrust 客户端与浏览器），或仅加大 `--login_timeout`。
5. 是否需要主站侧「VPN 掉线提示」（只读 `/status` 联动），或保持后台与主站零耦合。

---

## 13. 实施记录（2026-12-29）

- 新增后端 `apps/api/src/vpn-admin/`：`vpn-admin.controller.ts`、`vpn-admin.service.ts`、`vpn-admin.store.ts`、`vpn-cdp.service.ts`、`vpn-probe.service.ts`、`vpn-mailer.service.ts`、`admin-auth.guard.ts`、`public.decorator.ts`、`dto/submit-sms.dto.ts`；注册于 `AppModule`
- 鉴权：`X-VPN-Admin-Token` 对比 `VPN_ADMIN_TOKEN`（timingSafeEqual），`GET /api/vpn-admin/status` 免鉴权；未配置 token 返回 503
- CDP 桥：compose 新增 `fuck-atrust-cdp`（与 `fuck-atrust` 共享网络命名空间，`socat` 转发 9222 → 127.0.0.1:55555）；后端通过 `VPN_CDP_URL=http://fuck-atrust:9222` 访问
- 页面状态读取、二维码截取（clip 到二维码 iframe 区域）、刷新与短信提交流程按 3.5 节实现；登录失效后 `POST /qr/refresh` 先 `Page.navigate` 回门户登录页
- 状态机：探针每 60s 经代理访问工时站点；连续失败 3 次判 `session_expired`；页面处于 `qr_waiting/sms_waiting/qr_expired` 时以页面状态为准；其余以探针结果为准
- 告警：会话失效、二维码过期、短信验证超时（默认 10 分钟）、恢复通知；同类告警按 `VPN_ALERT_COOLDOWN_HOURS`（默认 6h）去重，持久化在 `apps/api/data/vpn-admin/status.json`
- 邮件：`nodemailer`，仅需环境变量 `MAIL_USER`（默认 am@logacg.com）与 `MAIL_PASS`（QQ 授权码）；SMTP 内置默认 `smtp.qq.com:587/secure=false`，收件人=发信账号；未配置授权码时仅记录事件不报错
- 前端：`apps/web/src/views/VpnAdminView.vue`、`apps/web/src/api/vpn-admin.ts`、`apps/web/src/utils/vpn-admin-status.ts`；路由 `/vpn-admin`（`requiresAuth: false`）；`request.ts` 的 `shouldBypassAuthGate` 放行 `/vpn-admin/`
- 相对设计稿的调整：
  - 状态卡不展示「内网路由 38 条」（后端无法读取另一容器路由表），改为「连续失败次数 / 最近成功时间 / 探针延迟」；
  - 验证码输入使用单个真实输入框（不画 6 个分格），兼容 4–8 位数字；
  - `smsAttemptsLeft` 目前固定返回 `null`（页面无稳定字段可解析剩余尝试次数）
- 新增依赖：`nodemailer`、`ws`（`apps/api`）及对应类型
- 验证：`pnpm build:api`、`pnpm build:web` 通过；本地与 aTrust 测试容器联调 `/status` 返回 `logged_in`、无 token 401、`/state` 返回快照、`/qr/refresh` 会话有效时保持 `logged_in`、`/sms` 格式校验 400、`/test-mail` 未配置时返回提示；前端用 mock 快照检查了桌面/移动端渲染
- 待在服务器验证：真实短信验证码提交、二维码过期/会话失效的邮件送达、生产域名下 `/vpn-admin` 页面与 OpenResty 配置

### 13.1 代码审查后的加固（2026-12-29 下午）

针对当天上线前审查发现的问题已完成修复：

1. **P0 CDP Host 头**：Chromium 拒绝非 IP/localhost 的 Host 头，`VPN_CDP_URL=http://fuck-atrust:9222` 直连会返回 500。`vpn-cdp.service.ts` 在 `/json` 请求和 WebSocket 握手中显式携带 `Host: 127.0.0.1:55555`；每条业务流程（读页/截图/刷码/交短信）复用单条 WebSocket 会话，结束后关闭。
2. **只读无副作用 & 填码校验**：`readPageInfo` 不再自动点击任何 checkbox（勾选协议只在 `POST /qr/refresh` 的门户登录页执行）；`submitSms` 强制校验当前处于 `#/smsAuth` 且只填 `input.ix-input-inner`，读取页面 toast 错误文案，不再无条件判成功；截图与测距在同一会话内完成，失败/非扫码页清空 `qrCache` 不展示旧图。
3. **状态机与探针解耦**：探针默认 60s 节奏（`VPN_PROBE_INTERVAL_SECONDS`），严格 2xx 且 `maxRedirects: 0`，不被前端 2s 轮询放大；优先级为 `browser_unavailable`（CDP 不可达）> `probe.ok`（`logged_in`）> 登录页状态 > 连续失败 ≥3 次 `session_expired`；`/state` 单飞去重共享刷新不排队积压；探针 agent 复用。
4. **邮件冷却与重试**：按告警类型独立记录 `alertCooldowns`（成功送达后才记冷却，持久化于 `status.json`），发送中防重入，失败退避 5 分钟重试窗口；重试策略为初次失败后再重试 2 次（退避 2s/5s）；未配置 `MAIL_PASS` 仅按冷却记录 info 事件不产生错误事件；SMTP 测试邮件前端超时放宽到 60s。
5. **限流与接口安全**：新增 `VpnRateLimitGuard`（鉴权后按 IP 限流：`/sms` 5/min、`/qr/refresh` 6/min、`/test-mail` 3/5min）；口令失败按 IP 限流（10 分钟 20 次后 429）；`VPN_ADMIN_TOKEN` 为默认占位 `change-me-admin-token` 视为未配置（503）；所有接口 `Cache-Control: no-store`；`TIMES_PROXY_URL` 日志脱敏；快照新增 `smsExpiresAt` 与 `sessionExpiredAlertAt`。
6. **代理范围收敛**：`getBrowserProxy()` 增加 `bypass: .dingtalk.com,login.dingtalk.com,.alicdn.com,.mmstat.com`，钉钉扫码页与扫码轮询直连，仅 `times.gzbdgc.com.cn` 等工时请求经 VPN 代理（已用 Playwright 实测验证 bypass 生效）。
7. **前端**：修复离开 `/vpn-admin` 后 `finally` 重启轮询的泄漏（`disposed` 标记 + `AbortController` 取消在途请求，且每次新拉取前 abort 上一轮）；补短信超时提醒倒计时、上次失效告警邮件时间、独立 `document.title` 与动态 `noindex` meta、二维码倒计时归零提示。
8. **部署与文档**：compose 挂载改为 `${FUCK_API_HOST_DIR:-/home/fuck-working/apps/api}:/app`，`10016` 仅绑 `127.0.0.1`，`MAIL_USER` 默认 `am@logacg.com` 避免空串覆盖；`my.conf` 补齐 `/api/` 反代与 `/vpn-admin` noindex/Basic Auth 模板（HTTPS 证书路径需按服务器实际配置）；同步 `ARCHITECTURE.md`（含裸 JSON 响应例外说明）、`README.md`、`DEPLOY.md`、`apps/api/.env.example`。
9. **已知残留限制**：kenvix 自带登录脚本 `is_logged()` 不识别 iwork 跳转，`--login_timeout=86400` 仅从启动锚点延后约 24h 的自动 `open_portal()`，未根除（彻底方案是自定义精简入口脚本，仅保留客户端+VNC+Chromium）；OpenResty 的 HTTPS 证书仍需在服务器配置。
10. **测试**：修复 3 个因 `https-proxy-agent` 打包报 `Dynamic require of "net"` 的测试 stub，并同步修正 12/14 缓存/回退策略改动导致的 2 处陈旧断言；后端 5 个测试文件与前端 `vpn-admin-status` 5 个用例全部通过，`tsc --noEmit` 与 `vue-tsc --noEmit` 通过。

> 注：本节（第 13 / 13.1 节）描述的 CDP、Chromium 截图、VNC 兜底、kenvix 自动重刷限制均只对应现在的 `VPN_DRIVER=cdp` 回退模式。

---

## 14. 方案 B：纯协议 aTrust（zju-connect）架构与实现（当前默认，2026-12-29）

### 14.1 背景与动机

官方 aTrust Linux 客户端 GUI 依赖 Electron（`aTrustTray`）、容器内 Chromium、Xvnc 与桌面环境，CDP 控制还需 socat 桥接并处理 Chromium `Host` 头校验与 kenvix 每 ~24h `open_portal()` 重刷。调研发现开源纯协议客户端 [zju-connect](https://github.com/mythologyli/zju-connect)（固定 `v1.3.1`）支持 `-client-data-file` 直接复用门户 `sid` Cookie 建立纯用户态隧道（无需 TUN 网卡、`NET_ADMIN` 或官方内核模块），因此把「认证链」收归后端纯 HTTP 实现，把「隧道」交给单二进制子进程。

实测资源对比（Mac 本机 PoC，相同内网目标）：

| 指标 | 旧官方图形容器（`atrust-test` / kenvix） | 纯协议 `zju-connect` v1.3.1 |
| --- | --- | --- |
| 内存 | **475.9 MiB**（Docker 限额 1.92 GiB） | **14.8 MiB RSS**（约省 97%） |
| 空闲 CPU | **14.71%** | **0.00%** |
| 组件栈 | Electron + Chromium + Xtigervnc + 桌面 + aTrustAgent + socat | 单个 14.9MB 静态 Go 二进制 |
| 访问 `https://times.gzbdgc.com.cn:8099/` | HTTP 200 | HTTP 代理 / SOCKS5 均 **HTTP 200（约 0.2s）** |

### 14.2 运行时架构

```text
浏览器 /vpn-admin（独立口令 + IP 限流 + noindex）
   │  HTTPS（OpenResty 反代 127.0.0.1:10016）
   ▼
fuck-api（NestJS，单进程容器）
   ├─ VpnAdminService
   │    ├─ driver=protocol → VpnProtocolService（VPN_DRIVER 默认 protocol）
   │    │     ├─ 纯 HTTP 认证链：钉钉扫码 → 票据跳转 → reportEnv(签名) → authCheck → auth/sms
   │    │     ├─ 凭证落盘：data/vpn-admin/client-data.json（0600）+ protocol-device.json
   │    │     └─ 守护子进程：zju-connect --protocol atrust --http-bind 127.0.0.1:10881 --socks-bind 127.0.0.1:11081
   │    └─ driver=cdp（回退）→ VpnCdpService（CDP 截图/点选/填码，见 3–13 节）
   ├─ VpnProbeService：经 VPN_PROBE_PROXY（回退 TIMES_PROXY_URL → 127.0.0.1:10881）探 times 严格 2xx
   │    成功缓存 60s（VPN_PROBE_INTERVAL_SECONDS），失败缓存 10s；后端启动 8s 后强制复查一次
   └─ 业务出口：TimesClient / TimesheetService axios 与工时 Playwright（bypass 钉钉域名）走 TIMES_PROXY_URL
```

默认 `docker-compose.yaml` **只有 `fuck-api` 一个服务**；`10016→10002` 仅绑宿主 `127.0.0.1`，`10881/11081` 只监听容器内回环且不映射宿主。后端 `main.ts` 启用 `app.enableShutdownHooks()`，`onModuleDestroy` 终止子进程，实测 `SIGTERM` 后 API 与 10881 端口同时释放。

### 14.3 纯 HTTP 认证链时序（VpnProtocolService）

所有门户请求自带排序 query `clientType=SDPBrowserClient&platform=Mac&lang=en-US`、请求头 `x-csrf-token`、`x-sdp-traceid`（16 字节随机 hex）、`x-sdp-env`（base64 `{"deviceId":"..."}`），Cookie 由内置 jar 按域维护；业务超时 15s，重定向链最多跟随 8 跳（手动解析 `Location` 以捕获中间跳转 URL 参数）。

1. **初始化二维码（刷码）**：`GET <portalOrigin>/passport/v1/public/authConfig?clientType=...&needTicket=1`（参数经 `baseQuery` 排序）→ 在 `data.authServerInfoList` 中找 `loginDomain === 'dingtalk'` 的项取 `dingTalkQrcodeConf` → 用 `conf.require_url/appid/response_type/scope/state/redirect_uri` 拼出门户回跳地址 `gotoUrl` → 调钉钉 `GET https://login.dingtalk.com/user/qrcode/generate?bizScene=http_third_party&sceneId=<appId>`（带 `Referer: https://login.dingtalk.com/login/qrcode.htm`）取 `result` 作为 `qrToken` → 用 `qrcode` 包把
   `https://oapi.dingtalk.com/connect/qrcommit?showmenu=false&code=<qrToken>&appid=<appId>&redirect_uri=<redirectUri>` 渲染成 300px PNG DataURL 直接返回前端。
   - **铁律 ①**：`authConfig` **每次调用都会重置门户 `sid`**。因此只在刷码时调用并保存 `csrfToken` 与 `signKey`，扫码后绝不能再调；前端二维码未扫时后端超过 `QR_AUTO_REFRESH_MS = 105s` 自动换新。
2. **轮询扫码结果**：每 `1.8s` `POST https://login.dingtalk.com/login/login_with_qr`（表单 `qrCode=<qrToken>`、`goto=<gotoUrl>`、`pdmToken=''`、`bizScene='http_third_party'`、`sceneId=<appId>`，带钉钉 Origin/Referer）→ `data.success` 时从 `data.data` 取 `loginTmpCode`（若返回值内嵌 `loginTmpCode=` 则用正则提取）；响应 JSON `code === '11019'`（字符串，过期/失效）时自动重新走第 1 步换码。
3. **换门户票据**：GET `<gotoUrl>&loginTmpCode=<tmpCode>` 跟随跳转链（钉钉域 → 门户 `qrcode_middle.html`），从最终 URL 的 `data` JSON 参数解析出 `ticket`（及 `nextService` / `nextServiceList`）。
4. **签名上报环境**：`POST /passport/v1/public/reportEnv`（带 `ticket` 与设备环境字段及 `X-Request-Sig` 请求头），返回 `code: 0`。
   - **铁律 ②**：必须先成功 `reportEnv` 再进入 `runAuthChain` / `authCheck`，否则 `authCheck` 不认钉钉扫码结果。
5. **认证链推进 `runAuthChain`**（最多 `MAX_AUTH_CHAIN_STEPS = 8` 步，防死循环）：
   - `auth/authCheck`：`GET /passport/v1/auth/authCheck`；返回 `code = 75500006`（already logged in，重复登录保护）直接 `break` 视为链完成；否则取 `nextService` / `nextServiceList` 继续；
   - `auth/sms`：记录 `authId`（决定后续请求是否带 `authId` 参数及使用带 `authId` 的 JSON body），请求 `GET /passport/v1/public/phoneNumber` 取 `maskIdentifierValue`（如 `136****5005`），置内部状态 `sms_waiting`，并**立即调用一次 `sendSmsInternal` 自动下发短信**：`GET /passport/v1/auth/sms?action=sendsms`（有 `authId` 时附加 `isPrevEffect=0&taskId=&authId=<authId>`），`code === 0 || code === 75500401` 视为已发送并记录 `lastSmsSentAt` 供 55s 重发冷却计时；
   - `auth/accessCheck`：`POST /passport/v1/auth/accessCheck`（JSON `{}`）取下一跳 `nextService`；其余非空 `nextService` 依次跟随直到无下一跳。
6. **提交短信验证码 `submitSms`**：非 `sms_waiting` 阶段返回提示、并发锁 `flowBusy` 防重入、格式校验 4–8 位数字；`POST /passport/v1/auth/sms?action=checkcode`（`extraQuery` 带 `action=checkcode` 及可选 `authId`）：
   - 有 `authId` 时 body 为 JSON `{ isPrevEffect: false, code, skipSecondaryAuth: '0', taskId: '', authId }`；无 `authId` 时为表单 `{ code, skipSecondaryAuth: '0' }`；
   - `j.code === 0` 且满足 `data.onlineInfo.isOnline === true` 或（`nextService` 为空且 `nextServiceList` 为空）即视为上线；否则继续跑 `runAuthChain(nextService, nextList, false)`，链走完且不再要短信同样视为上线；
   - 返回非 0 时把门户 `message` 透出，并用 `/(\d+)\s+attempts?\s+left/i` 解析 `smsAttemptsLeft` 返回给前端（CDP 模式仍为 `null`）。
7. **拉起隧道并确认**：上线后 `onPortalLoggedIn()` 从 Cookie jar 提取门户域 Cookie（**必须含 `sid`**，缺失则抛错）写成 `zju-connect` `ClientAuthData` JSON（`{ cookies, device_id, mac_addresses }`），**原子写入** `client-data.json`（先写 `.pid.tmp` 再 `rename`），重启 `zju-connect` 子进程。协议层随后 `waitForProxyPort(10_000)` 等 HTTP 代理端口监听，`VpnAdminService.submitSms` 紧接着 `refreshShared(forceProbe = result.submitted && isProtocol)` 立即做真实探针（成功直接返回 `logged_in`），并在后台 4s / 10s 再补两次强制复查兜底。

### 14.4 签名算法（reportEnv `X-Request-Sig`）

来自 `authConfig` 返回的 `data.antiMITMAttackData`（`devicePubKeyMod`、`devicePubKeyExp`、`challenge`）与 `vpn-protocol.service.ts` 顶部定义的门户公开盐常量 `SDP_SIGN_SALT`：

```text
first  = SHA256(devicePubKeyMod + devicePubKeyExp + SDP_SIGN_SALT)          # 原始 32 字节
second = SHA256(UPPER_HEX(first) + challenge)                               # 原始 32 字节
signKey = first XOR second                                                  # 逐字节异或
X-Request-Sig = UPPER_HEX( HMAC_SHA256(signKey, fullPathWithSortedQuery || bodyBytes) )
```

- `fullPathWithSortedQuery` 含路径与排序后的 query（如 `/passport/v1/public/reportEnv?clientType=...&lang=...`），无 body 时拼空字节；输出为**大写 hex**。
- 当前实现只对显式 `sign: true` 的请求加 `X-Request-Sig`（关键为 `reportEnv`），与 PoC 验证一致，避免短信接口误签导致参数校验差异。
- 服务端在错误响应中下发新 `csrfToken` 时会自动吸收（`parsed.data.csrfToken`）更新本地 token。

### 14.5 zju-connect 子进程参数与守护策略

**二进制解析顺序**：`ZJU_CONNECT_BIN` → `path.resolve('bin/zju-connect')`（容器 `/app` cwd 下即 `/app/bin/zju-connect`）→ `<api包根>/bin/zju-connect`（本地 `dist/vpn-admin` 上溯两级即 `apps/api/bin/zju-connect`）→ PATH 中的 `zju-connect`。找不到可执行文件时写明确报错到 `message` 并走退避重试。

**启动参数（pflag，必须双横杠 `--`）**：

```bash
zju-connect \
  --protocol atrust \
  --server <portal hostname> --port <portal port，默认 443> \
  --client-data-file <dataDir>/client-data.json \
  --device-id <持久化于 protocol-device.json 的设备标识> \
  --http-bind 127.0.0.1:10881 \
  --socks-bind 127.0.0.1:11081 \
  --update-best-nodes-interval 300
```

- **不传 `--keep-alive-url`**：v1.3.1 未指定该参数时走内网 DNS 解析保活，保持隧道与 NAT 活跃且无 HTTP 长连接复用导致的 `EOF` 噪音（指定 URL 反而偶发打印对端关闭空闲连接的 `EOF` 日志）。
- 不支持 `-session-refresh-interval`（该配置只存在于 config.toml，CLI 无同名 flag，传了会直接 exit 1）；单横杠长参数会被 pflag 拆成短参数组合报错。
- **守护与代际保护**：用 `tunnelGeneration` 代际号区分新旧子进程，主动重启旧进程的 `exit` 回调直接忽略，避免误标错误/误杀新进程；非主动退出且已有 `client-data.json` 时按 `5s → 10s → 20s → 40s → 60s`（上限 60s）指数退避自动重启，**最多连续 8 次**后停止重试等待人工重新登录；停止子进程先 `SIGTERM`，3s 未退补 `SIGKILL`。
- **设备指纹**：首次启动生成 16 字节随机 hex 的 `deviceId` 与本地管理 MAC `02:<5 字节随机 hex>`，以 `0600` 权限持久化到 `data/vpn-admin/protocol-device.json`（`macAddresses` 数组异常为空时兜底 `02:00:00:00:00:01`），避免每次刷码被门户视为全新终端。

### 14.6 管理台状态映射与接口契约

纯协议模式下 `VpnAdminService` 状态合成（前端 `VpnAdminState` 枚举保持不变）：

| 条件（按优先级） | 管理台 state |
| --- | --- |
| 探针通过（经隧道访问 `times.gzbdgc.com.cn:8099` 严格 2xx、`maxRedirects: 0`） | `logged_in` |
| 协议内部状态 `sms_waiting` | `sms_waiting` |
| 协议内部状态 `qr_waiting` / `qr_scanned` | `qr_waiting`（`qrImage` 直接用后端 DataURL，不截图） |
| 探针连续失败 ≥ `FAILURE_THRESHOLD`（3 次） | `session_expired` |
| 其余（含启动初期隧道尚未监听的窗口） | 前态为 `logged_in` 保持 `logged_in`，否则 `session_expired` |

- `browser_unavailable` 与 `qr_expired` 在正常纯协议流程中不产生（过期二维码后端 105s 自动换新），前端仅作兼容保留；`browser_unavailable` 文案已按 `driver` 区分。
- 接口与限流：`/status` 免鉴权；其余需 `X-VPN-Admin-Token`，带 `Cache-Control: no-store`。`VpnRateLimitGuard` 规则：`/sms` 5 次/min、`/sms/resend` 3 次/min、`/qr/refresh` 6 次/min、`/test-mail` 3 次/5min；口令连续错误按 IP 限流（10min 20 次后 429）。
- 重发冷却：协议层 `SMS_RESEND_MIN_INTERVAL_MS = 55s`（内部 `smsResendWaitSeconds()` 计算剩余秒数，冷却中调用 `resendSms` 不发请求，直接返回 `发送太频繁，请 N 秒后再试`），前端按接口返回展示倒计时；路由守卫层再做 IP 限流双保险。
- 告警邮件：类型、冷却（默认 6h，发送成功才记冷却）与失败重试（2s/5s）机制沿用 §13.1；「会话失效」邮件中的服务器验证命令已改为容器内 `curl -x <VPN_PROBE_PROXY 或 http://127.0.0.1:10881>`（不再写死 `fuck-atrust:8888`）。
- 前端 `/vpn-admin`：纯协议模式隐藏所有「用 VNC 登录」入口，显示「运行模式：纯协议（zju-connect）」、脱敏手机号 `smsPhoneHint` 与「重发短信（Ns）」按钮；`session_expired` 卡片同时展示后端 `message` 实时进度。

### 14.7 配置项与覆盖优先级

- `getVpnDriver()`：读 `VPN_DRIVER`，仅显式 `cdp`（忽略大小写/首尾空格）走回退，其余一律 `protocol`。
- `getTimesProxyUrl()`：优先 `TIMES_PROXY_URL`；未设置时 `cdp` 返回 `undefined`（直连，与历史一致），`protocol` 返回 `http://<VPN_PROTOCOL_HTTP_BIND>`（默认 `http://127.0.0.1:10881`）。
- `VpnProbeService` 代理：`VPN_PROBE_PROXY` → `getTimesProxyUrl()` → 空（直连）。因此纯协议本地开发只需设 `VPN_DRIVER=protocol`（或不设）即可自动串通探针与业务代理。
- 门户源 `portalOrigin`：`VPN_PROTOCOL_PORTAL_ORIGIN` → `new URL(VPN_PORTAL_URL).origin` → `https://117.187.5.139:44431`。
- **Docker 环境变量优先级**：compose `environment` 注入值 > 容器内 `/app/.env`（`ConfigModule` 默认不覆盖已有 `process.env`）。默认 compose 固定写入 `VPN_DRIVER`、`TIMES_PROXY_URL`、`VPN_PROTOCOL_HTTP_BIND` 等；修改这些键需编辑 `docker-compose.yaml`（详见 `docker/DEPLOY.md`）。

### 14.8 已验证项与已知限制 / 风险

已实测通过：

- 钉钉扫码 → `reportEnv`（`code:0`）→ `authCheck` → 短信发送/校验成功（返回 `onlineInfo.isOnline: true`）；凭证落盘后**重启 Nest 后端无需扫码**即可复用 `sid` 拉起隧道，启动 8s 复查后状态变 `logged_in`（探针延迟约 200ms）。
- `SIGTERM` 停止后端后 `zju-connect` 子进程随之退出，`10021` 与 `10881` 端口全部释放；重复用旧实例日志/代际验证不会误杀新进程。
- 全量 71 个单测（含新增 `vpn-protocol.service.test.mjs` 7 个用例：签名派生/排序 query/认证步骤解析/`getTimesProxyUrl` 默认与回退/管理台纯协议分支状态映射与 `smsAttemptsLeft` 透传）通过；`api` / `web` build 通过；两份 compose `docker compose config` 校验通过。

已知限制与风险：

1. **跨天会话过期仍需人工一次**：aTrust 门户会话本身有有效期（约一天量级），过期后仍需在 `/vpn-admin` 完成「钉钉扫码 + 手机短信验证码」，短信码无法绕过。免扫码恢复仅在 `sid` 仍有效时成立。
2. **终端合规上报精简**：`reportEnv` 上报的是浏览器型环境信息而非官方 Windows/Mac 客户端完整采集项。若深信服后续收紧终端合规/沙箱检测导致会话被踢或隧道拒绝，使用 `docker-compose.cdp.yaml`（`VPN_DRIVER=cdp`）一键回退官方图形容器。
3. **非致命启动日志**：复用旧 `sid` 启动时 `zju-connect` 可能打印 `aTrust anti-MITM request nonce mismatch`，随后正常输出 `Already logged in` 并建隧道，属 v1.3.1 已知现象，不影响代理可用性（以探针实测 2xx 为准）。
4. **上线服务器差异**：容器内时区/网络栈与 Mac 本机不同；生产首次切换需确认二进制为 Linux amd64（`scripts/build-zju-connect.sh` 产出）、`chmod +x`、容器内 `curl -x http://127.0.0.1:10881` 通、OpenResty HTTPS 与真实 `MAIL_PASS` 已配置。

