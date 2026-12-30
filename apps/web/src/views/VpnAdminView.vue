<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';

import {
  clearVpnAdminToken,
  getVpnAdminSnapshot,
  getVpnAdminToken,
  refreshVpnAdminQr,
  resendVpnAdminSms,
  sendVpnAdminTestMail,
  setVpnAdminToken,
  submitVpnAdminSms,
  type VpnAdminSnapshot,
  type VpnAdminState,
} from '../api/vpn-admin';
import { ApiError, getErrorMessage } from '../api/request';
import VpnAdminUsers from '../components/VpnAdminUsers.vue';
import {
  formatClock,
  formatLatency,
  formatRelativeTime,
  getVpnPollDelay,
  getVpnStateMeta,
} from '../utils/vpn-admin-status';

const MAIN_TITLES: Record<VpnAdminState, string> = {
  qr_waiting: '扫码登录',
  qr_expired: '二维码已过期',
  sms_waiting: '短信验证',
  logged_in: '登录状态',
  session_expired: '会话已失效',
  browser_unavailable: '浏览器不可用',
};

const snapshot = ref<VpnAdminSnapshot | null>(null);
const loading = ref(false);
const errorMessage = ref('');
const needsToken = ref(!getVpnAdminToken());
const tokenInput = ref('');
const qrSrc = ref('');
const qrVersion = ref<string | null>(null);
const now = ref(Date.now());
const showVncHint = ref(false);
const isRefreshingQr = ref(false);
const smsCode = ref('');
const smsError = ref('');
const isSubmittingSms = ref(false);
const isResendingSms = ref(false);
const lastSmsResendAt = ref(0);
const mailBusy = ref(false);
const mailTip = ref('');

let pollTimer: number | null = null;
let clockTimer: number | null = null;
let fetchSeq = 0;
let lastQrRefreshAt = 0;
let disposed = false;
let activeFetchController: AbortController | null = null;
let originalTitle = '';
let robotsMetaEl: HTMLMetaElement | null = null;

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return '';
  }
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

const isProtocolDriver = computed(() => snapshot.value?.driver === 'protocol');
const state = computed<VpnAdminState>(() => snapshot.value?.state ?? 'browser_unavailable');
const stateMeta = computed(() => getVpnStateMeta(state.value));
const mainTitle = computed(() => {
  if (state.value === 'browser_unavailable' && isProtocolDriver.value) {
    return '隧道未连接';
  }
  return MAIN_TITLES[state.value] ?? 'VPN 状态';
});
const smsResendCooldownLeft = computed(() => {
  if (!isProtocolDriver.value) {
    return 0;
  }
  const elapsed = now.value - lastSmsResendAt.value;
  return Math.max(0, Math.ceil((55000 - elapsed) / 1000));
});
const stepIndex = computed(() => {
  if (state.value === 'sms_waiting') {
    return 2;
  }
  if (state.value === 'logged_in') {
    return 3;
  }
  return 1;
});
const lastCheckText = computed(() => formatRelativeTime(snapshot.value?.lastCheckAt, now.value));
const lastSuccessText = computed(() => formatRelativeTime(snapshot.value?.lastSuccessAt, now.value));
const latencyText = computed(() => formatLatency(snapshot.value?.probeLatencyMs));
const events = computed(() => snapshot.value?.events ?? []);
const canSubmitSms = computed(
  () => /^\d{4,8}$/.test(smsCode.value.trim()) && !isSubmittingSms.value,
);
const qrRemaining = computed(() => {
  const expiresAt = snapshot.value?.qrExpiresAt;
  if (!expiresAt) {
    return '';
  }
  const diff = Date.parse(expiresAt) - now.value;
  if (Number.isNaN(diff)) {
    return '';
  }
  if (diff <= 0) {
    return '00:00';
  }
  const total = Math.floor(diff / 1000);
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
});
const qrExpiringSoon = computed(() => {
  const expiresAt = snapshot.value?.qrExpiresAt;
  if (!expiresAt) {
    return false;
  }
  const diff = Date.parse(expiresAt) - now.value;
  return Number.isFinite(diff) && diff <= 30000;
});
const qrExpiredByCountdown = computed(() => {
  const expiresAt = snapshot.value?.qrExpiresAt;
  if (!expiresAt) {
    return false;
  }
  const diff = Date.parse(expiresAt) - now.value;
  return Number.isFinite(diff) && diff <= 0;
});
const smsTimeoutRemaining = computed(() => {
  const expiresAt = snapshot.value?.smsExpiresAt;
  if (!expiresAt) {
    return '';
  }
  const diff = Math.max(0, Date.parse(expiresAt) - now.value);
  if (!Number.isFinite(diff)) {
    return '';
  }
  const total = Math.ceil(diff / 1000);
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
});
const sessionExpiredAlertText = computed(() =>
  formatShortTime(snapshot.value?.sessionExpiredAlertAt),
);

function clearPollTimer(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function applySnapshot(next: VpnAdminSnapshot): void {
  snapshot.value = next;
  if (next.qrImage && next.qrVersion) {
    if (next.qrVersion !== qrVersion.value) {
      qrSrc.value = next.qrImage;
      qrVersion.value = next.qrVersion;
    }
  } else {
    qrSrc.value = '';
    qrVersion.value = null;
  }
}

function handleAuthFailure(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
    clearVpnAdminToken();
    needsToken.value = true;
    clearPollTimer();
    errorMessage.value = '管理员口令错误或已失效，请重新输入';
    return true;
  }
  return false;
}

function schedulePoll(): void {
  clearPollTimer();
  if (disposed || needsToken.value || document.hidden) {
    return;
  }
  const delay = snapshot.value ? getVpnPollDelay(snapshot.value.state) : 5000;
  pollTimer = window.setTimeout(() => {
    void fetchState();
  }, delay);
}

async function fetchState(manual = false): Promise<void> {
  if (disposed || needsToken.value) {
    return;
  }
  // 取消上一轮未完成的请求，避免慢请求叠加排队
  activeFetchController?.abort();
  const controller = new AbortController();
  activeFetchController = controller;
  const seq = ++fetchSeq;
  if (manual) {
    loading.value = true;
  }
  try {
    const next = await getVpnAdminSnapshot(controller.signal);
    if (disposed || seq !== fetchSeq) {
      return;
    }
    applySnapshot(next);
    errorMessage.value = '';
  } catch (error) {
    if (disposed || seq !== fetchSeq || controller.signal.aborted) {
      return;
    }
    if (handleAuthFailure(error)) {
      return;
    }
    errorMessage.value = getErrorMessage(error, '获取 VPN 状态失败');
  } finally {
    if (activeFetchController === controller) {
      activeFetchController = null;
    }
    if (!disposed && seq === fetchSeq) {
      loading.value = false;
      schedulePoll();
    }
  }
}

async function submitToken(): Promise<void> {
  const token = tokenInput.value.trim();
  if (!token) {
    errorMessage.value = '请输入管理员口令';
    return;
  }
  setVpnAdminToken(token);
  needsToken.value = false;
  tokenInput.value = '';
  errorMessage.value = '';
  await fetchState(true);
}

async function handleRefreshQr(): Promise<void> {
  if (isRefreshingQr.value) {
    return;
  }
  if (Date.now() - lastQrRefreshAt < 5000) {
    return;
  }
  lastQrRefreshAt = Date.now();
  isRefreshingQr.value = true;
  try {
    await refreshVpnAdminQr();
    await fetchState();
  } catch (error) {
    if (!handleAuthFailure(error)) {
      errorMessage.value = getErrorMessage(error, '刷新二维码失败');
    }
  } finally {
    isRefreshingQr.value = false;
  }
}

async function handleSubmitSms(): Promise<void> {
  const code = smsCode.value.trim();
  if (!/^\d{4,8}$/.test(code)) {
    smsError.value = '请输入 4-8 位数字验证码';
    return;
  }
  if (isSubmittingSms.value) {
    return;
  }
  isSubmittingSms.value = true;
  smsError.value = '';
  try {
    const result = await submitVpnAdminSms(code);
    if (result.state !== 'sms_waiting') {
      smsCode.value = '';
    }
    if (result.state === 'sms_waiting') {
      smsError.value = result.message ?? '验证码校验未通过，请重试';
    }
    await fetchState();
    window.setTimeout(() => {
      if (!disposed) {
        void fetchState();
      }
    }, 1500);
  } catch (error) {
    if (!handleAuthFailure(error)) {
      smsError.value = getErrorMessage(error, '提交验证码失败');
    }
  } finally {
    isSubmittingSms.value = false;
  }
}

async function handleTestMail(): Promise<void> {
  if (mailBusy.value) {
    return;
  }
  mailBusy.value = true;
  mailTip.value = '';
  try {
    const result = await sendVpnAdminTestMail();
    mailTip.value = result.message || (result.ok ? '测试邮件已发送' : '发送失败');
  } catch (error) {
    if (!handleAuthFailure(error)) {
      mailTip.value = getErrorMessage(error, '发送测试邮件失败');
    }
  } finally {
    mailBusy.value = false;
  }
}

async function handleResendSms(): Promise<void> {
  if (isResendingSms.value || smsResendCooldownLeft.value > 0) {
    return;
  }
  isResendingSms.value = true;
  smsError.value = '';
  try {
    const result = await resendVpnAdminSms();
    if (result.ok) {
      lastSmsResendAt.value = Date.now();
    } else {
      smsError.value = result.message || '重发失败';
    }
    await fetchState();
  } catch (error) {
    if (!handleAuthFailure(error)) {
      smsError.value = getErrorMessage(error, '重发验证码失败');
    }
  } finally {
    isResendingSms.value = false;
  }
}

function handleVisibilityChange(): void {
  if (document.hidden) {
    clearPollTimer();
    return;
  }
  if (!needsToken.value) {
    void fetchState();
  }
}

onMounted(() => {
  disposed = false;
  originalTitle = document.title;
  document.title = 'VPN 登录控制台 - 云上工时';
  robotsMetaEl = document.createElement('meta');
  robotsMetaEl.name = 'robots';
  robotsMetaEl.content = 'noindex,nofollow';
  document.head.appendChild(robotsMetaEl);

  document.addEventListener('visibilitychange', handleVisibilityChange);
  clockTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);
  if (!needsToken.value) {
    void fetchState(true);
  }
});

onUnmounted(() => {
  disposed = true;
  fetchSeq += 1;
  activeFetchController?.abort();
  activeFetchController = null;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  clearPollTimer();
  if (clockTimer !== null) {
    window.clearInterval(clockTimer);
    clockTimer = null;
  }
  if (robotsMetaEl) {
    robotsMetaEl.remove();
    robotsMetaEl = null;
  }
  if (originalTitle) {
    document.title = originalTitle;
  }
});
</script>

<template>
  <main class="vpn-page">
    <section v-if="needsToken" class="vpn-gate">
      <div class="vpn-gate__card">
        <p class="vpn-eyebrow">VPN Ops</p>
        <h1 class="vpn-title">VPN 登录控制台</h1>
        <p class="vpn-muted">独立运维入口，请输入管理员口令后查看 VPN 状态和管理用户。</p>
        <form class="vpn-gate__form" @submit.prevent="submitToken">
          <label class="vpn-field">
            <span>管理员口令</span>
            <input
              v-model="tokenInput"
              type="password"
              autocomplete="current-password"
              placeholder="X-VPN-Admin-Token"
            />
          </label>
          <p v-if="errorMessage" class="vpn-error">{{ errorMessage }}</p>
          <button class="vpn-btn vpn-btn--primary" type="submit">进入控制台</button>
        </form>
      </div>
    </section>

    <template v-else>
      <header class="vpn-head">
        <div>
          <h1 class="vpn-title">VPN 登录控制台</h1>
          <p class="vpn-head__sub">aTrust 会话 · 内网工时系统通道</p>
        </div>
        <div class="vpn-head__right">
          <span v-if="snapshot" class="vpn-badge" :class="`is-${stateMeta.tone}`">
            {{ stateMeta.label }}
          </span>
          <span v-if="snapshot" class="vpn-head__meta">
            {{ lastCheckText }}检查<template v-if="snapshot.probeLatencyMs !== null"> · 延迟 {{ latencyText }}</template>
          </span>
          <button class="vpn-btn vpn-btn--ghost" type="button" :disabled="loading" @click="fetchState(true)">
            刷新状态
          </button>
        </div>
      </header>

      <p v-if="errorMessage" class="vpn-error vpn-error--banner">{{ errorMessage }}</p>

      <div v-if="!snapshot" class="vpn-card vpn-loading">正在读取 VPN 状态…</div>

      <div v-else class="vpn-grid">
        <section class="vpn-card vpn-main">
          <header class="vpn-main__head">
            <h2 class="vpn-card__title">{{ mainTitle }}</h2>
            <div class="vpn-steps" aria-label="登录步骤">
              <span :class="{ 'is-active': stepIndex === 1, 'is-done': stepIndex > 1 }">1 扫码</span>
              <span>·</span>
              <span :class="{ 'is-active': stepIndex === 2, 'is-done': stepIndex > 2 }">2 短信</span>
              <span>·</span>
              <span :class="{ 'is-active': stepIndex === 3 }">3 完成</span>
            </div>
          </header>

          <div v-if="state === 'qr_waiting' || state === 'qr_expired'" class="vpn-qr">
            <div class="vpn-qr__frame" :class="{ 'is-expired': state === 'qr_expired' }">
              <img v-if="qrSrc" :src="qrSrc" alt="钉钉登录二维码" class="vpn-qr__img" />
              <div v-else class="vpn-qr__empty">
                {{ state === 'qr_expired' ? '二维码已失效' : '二维码加载中…' }}
              </div>
              <div v-if="state === 'qr_expired'" class="vpn-qr__mask">
                <span>二维码已失效</span>
                <button
                  class="vpn-btn vpn-btn--primary vpn-btn--small"
                  type="button"
                  :disabled="isRefreshingQr"
                  @click="handleRefreshQr"
                >
                  {{ isRefreshingQr ? '刷新中…' : '刷新二维码' }}
                </button>
              </div>
            </div>
            <div class="vpn-qr__side">
              <p class="vpn-lead">用钉钉扫描二维码</p>
              <p class="vpn-muted">
                手机端确认后输入短信验证码即可完成登录，登录态持久化在服务器卷中
              </p>
              <span
                v-if="state === 'qr_waiting' && qrExpiredByCountdown"
                class="vpn-chip is-warn"
              >
                倒计时已结束，如扫码失败请点刷新
              </span>
              <span
                v-else-if="state === 'qr_waiting' && qrRemaining"
                class="vpn-chip"
                :class="{ 'is-warn': qrExpiringSoon }"
              >
                预计有效期剩余 {{ qrRemaining }}
              </span>
              <div class="vpn-actions">
                <button
                  class="vpn-btn vpn-btn--primary"
                  type="button"
                  :disabled="isRefreshingQr"
                  @click="handleRefreshQr"
                >
                  {{ isRefreshingQr ? '刷新中…' : '刷新二维码' }}
                </button>
                <button
                  v-if="!isProtocolDriver"
                  class="vpn-btn"
                  type="button"
                  @click="showVncHint = !showVncHint"
                >
                  用 VNC 登录
                </button>
              </div>
            </div>
          </div>

          <div v-else-if="state === 'sms_waiting'" class="vpn-sms">
            <div class="vpn-sms__head">
              <p class="vpn-lead">输入短信验证码</p>
              <span class="vpn-badge is-info">待验证</span>
              <span v-if="smsTimeoutRemaining" class="vpn-chip" title="超过该时长未提交将触发短信超时提醒">
                超时提醒倒计时 {{ smsTimeoutRemaining }}
              </span>
            </div>
            <p class="vpn-muted">
              钉钉扫码已确认，门户已向{{
                isProtocolDriver && snapshot.smsPhoneHint ? `绑定手机 ${snapshot.smsPhoneHint}` : '绑定手机'
              }}发送验证码，请尽快提交，超时需重新扫码。
            </p>
            <form class="vpn-sms__form" @submit.prevent="handleSubmitSms">
              <input
                v-model="smsCode"
                class="vpn-sms__input"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxlength="8"
                placeholder="短信验证码"
              />
              <button class="vpn-btn vpn-btn--primary" type="submit" :disabled="!canSubmitSms">
                {{ isSubmittingSms ? '提交中…' : '提交验证码' }}
              </button>
            </form>
            <p v-if="smsError" class="vpn-error">{{ smsError }}</p>
            <p v-else-if="snapshot.message" class="vpn-muted vpn-muted--small">{{ snapshot.message }}</p>
            <div class="vpn-actions">
              <button
                v-if="isProtocolDriver"
                class="vpn-btn"
                type="button"
                :disabled="isResendingSms || smsResendCooldownLeft > 0"
                @click="handleResendSms"
              >
                {{ smsResendCooldownLeft > 0 ? `重发短信 (${smsResendCooldownLeft}s)` : '重发短信' }}
              </button>
              <button
                class="vpn-btn"
                type="button"
                :disabled="isRefreshingQr"
                @click="handleRefreshQr"
              >
                重新扫码
              </button>
              <span class="vpn-muted vpn-muted--small">日志仅记录提交结果，不记录验证码明文</span>
            </div>
          </div>

          <div v-else-if="state === 'logged_in'" class="vpn-state vpn-state--ok">
            <p class="vpn-state__title">通道正常</p>
            <p class="vpn-muted">VPN 已登录，内网工时系统可访问，无需操作。</p>
          </div>

          <div v-else-if="state === 'session_expired'" class="vpn-state vpn-state--danger">
            <p class="vpn-state__title">VPN 会话已失效</p>
            <p class="vpn-muted">工时接口连续探测失败，请重新扫码登录；失效时会按配置发送邮件提醒。</p>
            <p v-if="snapshot.message" class="vpn-muted vpn-muted--small">{{ snapshot.message }}</p>
            <p v-if="sessionExpiredAlertText" class="vpn-muted vpn-muted--small">
              上次失效告警邮件发出：{{ sessionExpiredAlertText }}
            </p>
            <div class="vpn-actions">
              <button
                class="vpn-btn vpn-btn--primary"
                type="button"
                :disabled="isRefreshingQr"
                @click="handleRefreshQr"
              >
                {{ isRefreshingQr ? '处理中…' : '重新扫码登录' }}
              </button>
              <button class="vpn-btn" type="button" @click="showVncHint = !showVncHint">
                用 VNC 登录
              </button>
            </div>
          </div>

          <div v-else class="vpn-state vpn-state--muted">
            <p class="vpn-state__title">
              {{ isProtocolDriver ? '纯协议隧道不可用' : '无法连接 aTrust 浏览器' }}
            </p>
            <p class="vpn-muted">
              {{
                isProtocolDriver
                  ? '纯协议隧道进程未就绪或 zju-connect 二进制缺失，请查看后端日志或重新扫码登录。'
                  : 'CDP 桥接不可达或浏览器页面不存在，请检查 fuck-atrust 与 fuck-atrust-cdp 容器。'
              }}
            </p>
            <div class="vpn-actions">
              <button
                class="vpn-btn vpn-btn--primary"
                type="button"
                :disabled="loading"
                @click="fetchState(true)"
              >
                重新检测
              </button>
            </div>
          </div>

          <div v-if="showVncHint && !isProtocolDriver" class="vpn-hint">
            <p>本机执行 SSH 隧道，再用 VNC 客户端连接 127.0.0.1:5901：</p>
            <code>ssh -L 5901:127.0.0.1:5901 &lt;user&gt;@&lt;server&gt;</code>
            <code>open vnc://127.0.0.1:5901</code>
            <p>VNC 密码见服务器 docker/.env 中的 ATRUST_VNC_PASSWORD 配置。</p>
          </div>

          <div class="vpn-metrics">
            <div class="vpn-metric">
              <span>最近成功验证</span>
              <strong>{{ lastSuccessText }}</strong>
            </div>
            <div class="vpn-metric">
              <span>连续失败</span>
              <strong>{{ snapshot.consecutiveFailures }} 次</strong>
            </div>
            <div class="vpn-metric">
              <span>探针延迟</span>
              <strong>{{ latencyText }}</strong>
            </div>
          </div>
        </section>

        <aside class="vpn-side">
          <section class="vpn-card">
            <h2 class="vpn-card__title">会话状态</h2>
            <dl class="vpn-rows">
              <div class="vpn-row">
                <dt>登录状态</dt>
                <dd :class="`tone-${stateMeta.tone}`">{{ stateMeta.label }}</dd>
              </div>
              <div class="vpn-row">
                <dt>最近检查</dt>
                <dd>{{ lastCheckText }}</dd>
              </div>
              <div class="vpn-row">
                <dt>最近成功</dt>
                <dd>{{ lastSuccessText }}</dd>
              </div>
              <div class="vpn-row">
                <dt>探针延迟</dt>
                <dd>{{ latencyText }}</dd>
              </div>
              <div class="vpn-row">
                <dt>运行模式</dt>
                <dd>{{ isProtocolDriver ? '纯协议 zju-connect' : '图形容器 CDP' }}</dd>
              </div>
              <div class="vpn-row">
                <dt>邮件提醒</dt>
                <dd :class="snapshot.mailConfigured ? 'tone-success' : 'tone-muted'">
                  {{ snapshot.mailConfigured ? `已启用 · ${snapshot.mailTo || '未配置收件人'}` : '未配置' }}
                </dd>
              </div>
            </dl>
            <div class="vpn-side__actions">
              <button
                class="vpn-btn vpn-btn--ghost vpn-btn--small"
                type="button"
                :disabled="mailBusy"
                @click="handleTestMail"
              >
                {{ mailBusy ? '发送中…' : '发送测试邮件' }}
              </button>
              <span v-if="mailTip" class="vpn-muted vpn-muted--small">{{ mailTip }}</span>
            </div>
          </section>

          <section class="vpn-card">
            <h2 class="vpn-card__title">最近事件</h2>
            <ul v-if="events.length" class="vpn-events">
              <li v-for="(item, index) in events" :key="`${item.at}-${index}`">
                <span class="vpn-events__time">{{ formatClock(item.at) }}</span>
                <span class="vpn-events__text" :class="`is-${item.level}`">{{ item.text }}</span>
              </li>
            </ul>
            <p v-else class="vpn-muted">暂无事件</p>
          </section>
        </aside>
      </div>

      <VpnAdminUsers @auth-failure="handleAuthFailure" />
    </template>
  </main>
</template>

<style scoped>
.vpn-page {
  width: min(100%, 1120px);
  margin: 0 auto;
  padding: 1.25rem clamp(0.75rem, 2vw, 1.5rem) 2rem;
  display: grid;
  gap: 1rem;
  align-content: start;
  font-family: var(--font-body);
  color: var(--color-text-primary);
}

.vpn-eyebrow {
  margin: 0;
  font-family: var(--font-display);
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--color-primary);
}

.vpn-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: clamp(1.35rem, 2.4vw, 1.8rem);
  font-weight: 700;
  color: var(--color-text-primary);
}

.vpn-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.vpn-head__sub {
  margin: 0.25rem 0 0;
  font-size: 0.8rem;
  color: var(--color-text-tertiary);
}

.vpn-head__right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.vpn-head__meta {
  font-size: 0.76rem;
  color: var(--color-text-tertiary);
}

.vpn-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.62rem;
  border-radius: 999px;
  font-family: var(--font-display);
  font-size: 0.74rem;
  white-space: nowrap;
}

.vpn-badge.is-warning {
  background: rgba(239, 154, 24, 0.14);
  color: var(--color-warning);
}

.vpn-badge.is-info {
  background: rgba(29, 122, 252, 0.12);
  color: var(--color-info);
}

.vpn-badge.is-success {
  background: rgba(31, 157, 99, 0.12);
  color: var(--color-success);
}

.vpn-badge.is-danger {
  background: rgba(220, 76, 66, 0.1);
  color: var(--color-danger);
}

.vpn-badge.is-muted {
  background: rgba(100, 116, 139, 0.12);
  color: var(--color-text-tertiary);
}

.vpn-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.vpn-card {
  display: grid;
  gap: 0.75rem;
  padding: 1rem 1.15rem;
  background: var(--color-bg-panel);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-soft);
}

.vpn-card__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 0.96rem;
  font-weight: 700;
  color: var(--color-text-primary);
}

.vpn-main {
  gap: 1rem;
}

.vpn-main__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.vpn-steps {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.74rem;
  color: var(--color-text-tertiary);
  font-family: var(--font-display);
}

.vpn-steps .is-active {
  color: var(--color-primary);
  font-weight: 600;
}

.vpn-steps .is-done {
  color: var(--color-text-secondary);
}

.vpn-qr {
  display: flex;
  gap: 18px;
  flex-wrap: wrap;
  align-items: center;
}

.vpn-qr__frame {
  position: relative;
  width: 176px;
  height: 176px;
  flex: 0 0 auto;
  overflow: hidden;
  display: grid;
  place-items: center;
  border: 1px dashed var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-soft);
}

.vpn-qr__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #ffffff;
}

.vpn-qr__frame.is-expired .vpn-qr__img {
  opacity: 0.22;
  filter: grayscale(1);
}

.vpn-qr__empty {
  padding: 0.5rem;
  font-size: 0.78rem;
  color: var(--color-text-tertiary);
  text-align: center;
}

.vpn-qr__mask {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 8px;
  background: rgba(255, 255, 255, 0.86);
  font-size: 0.78rem;
  color: var(--color-text-secondary);
  text-align: center;
}

.vpn-qr__side {
  flex: 1 1 200px;
  min-width: 0;
  display: grid;
  gap: 10px;
  align-content: center;
}

.vpn-lead {
  margin: 0;
  font-family: var(--font-display);
  font-size: 0.95rem;
  font-weight: 700;
  color: var(--color-text-primary);
}

.vpn-muted {
  margin: 0;
  font-size: 0.8rem;
  line-height: 1.65;
  color: var(--color-text-secondary);
}

.vpn-muted--small {
  font-size: 0.72rem;
  color: var(--color-text-tertiary);
}

.vpn-chip {
  justify-self: start;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 0.74rem;
  background: rgba(239, 154, 24, 0.14);
  color: var(--color-warning);
}

.vpn-chip.is-warn {
  background: rgba(220, 76, 66, 0.1);
  color: var(--color-danger);
}

.vpn-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.vpn-btn {
  border: 1px solid var(--color-border);
  border-radius: 999px;
  padding: 0.45rem 0.95rem;
  background: var(--color-bg-panel);
  color: var(--color-text-secondary);
  font-family: var(--font-display);
  font-size: 0.8rem;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 160ms ease, color 160ms ease, background 160ms ease;
}

.vpn-btn:hover:not(:disabled) {
  border-color: var(--color-border-strong);
  color: var(--color-primary);
}

.vpn-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.vpn-btn--primary {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: #ffffff;
}

.vpn-btn--primary:hover:not(:disabled) {
  background: var(--color-primary-strong);
  border-color: var(--color-primary-strong);
  color: #ffffff;
}

.vpn-btn--small {
  padding: 0.3rem 0.72rem;
  font-size: 0.72rem;
}

.vpn-sms {
  display: grid;
  gap: 0.75rem;
}

.vpn-sms__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.vpn-sms__form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.vpn-sms__input {
  flex: 1 1 180px;
  min-width: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: 0.68rem 0.85rem;
  background: var(--color-bg-panel);
  color: var(--color-text-primary);
  font-family: var(--font-display);
  font-size: 1rem;
  letter-spacing: 0.22em;
}

.vpn-sms__input:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

.vpn-state {
  display: grid;
  gap: 0.5rem;
}

.vpn-state__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 1.08rem;
  font-weight: 700;
  color: var(--color-text-primary);
}

.vpn-state--ok .vpn-state__title {
  color: var(--color-success);
}

.vpn-state--danger .vpn-state__title {
  color: var(--color-danger);
}

.vpn-state--muted .vpn-state__title {
  color: var(--color-text-secondary);
}

.vpn-hint {
  display: grid;
  gap: 6px;
  padding: 0.7rem 0.8rem;
  border-radius: var(--radius-md);
  background: var(--color-bg-soft);
  font-size: 0.74rem;
  color: var(--color-text-secondary);
}

.vpn-hint p {
  margin: 0;
}

.vpn-hint code {
  display: block;
  padding: 0.35rem 0.5rem;
  border-radius: 6px;
  background: var(--color-bg-panel);
  border: 1px solid var(--color-border);
  font-family: var(--font-display);
  font-size: 0.72rem;
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.vpn-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.vpn-metric {
  display: grid;
  gap: 0.15rem;
  padding: 0.65rem 0.75rem;
  border-radius: var(--radius-md);
  background: var(--color-bg-soft);
}

.vpn-metric span {
  font-size: 0.72rem;
  color: var(--color-text-tertiary);
}

.vpn-metric strong {
  font-family: var(--font-display);
  font-size: 1rem;
  font-weight: 700;
  color: var(--color-text-primary);
}

.vpn-side {
  display: grid;
  gap: 16px;
  align-content: start;
}

.vpn-rows {
  margin: 0;
  display: grid;
}

.vpn-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0.45rem 0;
  border-bottom: 1px solid var(--color-border);
  font-size: 0.8rem;
}

.vpn-row:last-child {
  border-bottom: 0;
}

.vpn-row dt {
  color: var(--color-text-tertiary);
}

.vpn-row dd {
  margin: 0;
  color: var(--color-text-secondary);
  text-align: right;
  overflow-wrap: anywhere;
}

.tone-warning {
  color: var(--color-warning);
}

.tone-info {
  color: var(--color-info);
}

.tone-success {
  color: var(--color-success);
}

.tone-danger {
  color: var(--color-danger);
}

.tone-muted {
  color: var(--color-text-tertiary);
}

.vpn-side__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.vpn-events {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 0.35rem;
}

.vpn-events li {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 0.78rem;
}

.vpn-events__time {
  flex: 0 0 56px;
  font-family: var(--font-display);
  font-size: 0.72rem;
  color: var(--color-text-tertiary);
}

.vpn-events__text {
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.vpn-events__text.is-warn {
  color: var(--color-warning);
}

.vpn-events__text.is-error {
  color: var(--color-danger);
}

.vpn-error {
  margin: 0;
  font-size: 0.78rem;
  color: var(--color-danger);
}

.vpn-error--banner {
  padding: 0.6rem 0.8rem;
  border-radius: var(--radius-md);
  background: rgba(220, 76, 66, 0.08);
}

.vpn-loading {
  color: var(--color-text-tertiary);
  font-size: 0.85rem;
}

.vpn-gate {
  min-height: 60vh;
  display: grid;
  place-items: center;
}

.vpn-gate__card {
  width: min(100%, 420px);
  display: grid;
  gap: 0.75rem;
  padding: 1.5rem;
  background: var(--color-bg-panel);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-soft);
}

.vpn-gate__form {
  display: grid;
  gap: 0.75rem;
}

.vpn-field {
  display: grid;
  gap: 0.35rem;
  font-size: 0.78rem;
  color: var(--color-text-tertiary);
}

.vpn-field input {
  width: 100%;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: 0.72rem 0.85rem;
  background: var(--color-bg-panel);
  color: var(--color-text-primary);
  font-size: 1rem;
}

.vpn-field input:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

@media (max-width: 767px) {
  .vpn-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .vpn-qr {
    gap: 14px;
  }

  .vpn-qr__frame {
    width: 148px;
    height: 148px;
  }

  .vpn-metrics {
    gap: 6px;
  }

  .vpn-metric strong {
    font-size: 0.92rem;
  }
}
</style>
