<script lang="ts">
import { computed, onMounted, onUnmounted, shallowRef, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import {
  getQrcode,
  pollStatus,
  type LoginStatusResult,
  type QrcodeResult,
} from '../api/dingtalk-client';
import { getErrorMessage } from '../api/request';
import { useIsMobile } from '../composables/useIsMobile';
import { useAuthStore } from '../stores/auth';

type LoginStatus =
  | 'loading'
  | 'waiting'
  | 'scanned'
  | 'processing'
  | 'hydrating'
  | 'timeout'
  | 'error'
  | 'disabled';

interface QrLoginDependencies {
  route: { query: Record<string, unknown> };
  router: { replace(path: string): Promise<unknown> | void };
  authStore: Pick<ReturnType<typeof useAuthStore>, 'hydrateUser'>;
  isMobile: Ref<boolean>;
  getQrcode: () => Promise<QrcodeResult>;
  pollStatus: (taskId: string) => Promise<LoginStatusResult>;
  getErrorMessage: (error: unknown, fallback: string) => string;
}

type PollingStatus = 'waiting' | 'scanned' | 'processing';

const POLL_INTERVAL_MS = 2000;
const DISABLED_MESSAGE = '当前钉钉账号已停用，请联系管理员。';

/**
 * redirect 必须是站内路径，避免开放重定向（例如 `//evil.com` 或 `https://evil.com`）。
 */
function resolveSafeRedirect(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) {
    return '/';
  }
  // 必须以单个 / 开头，不能以 // 或 /\\ 开头（会被浏览器解析为协议相对/绝对 URL）
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return '/';
  }
  return raw;
}

export function createQrLoginController(deps: QrLoginDependencies) {
  const qrcode = shallowRef('');
  const status = shallowRef<LoginStatus>(
    deps.route.query.reason === 'disabled' ? 'disabled' : 'loading',
  );
  const loginState = shallowRef<'qrcode' | 'auto_login'>('qrcode');
  const message = shallowRef('');
  const retryTarget = shallowRef<'poll' | 'hydrate' | null>(null);
  const isPolling = shallowRef(false);

  let taskId = '';
  let approvedUserId = '';
  let lastPollStatus: PollingStatus = 'waiting';
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  const isBusy = computed(() => status.value === 'processing' || status.value === 'hydrating');
  const showOverlay = computed(
    () =>
      isBusy.value ||
      (status.value === 'error' && retryTarget.value === 'hydrate') ||
      (status.value === 'error' &&
        retryTarget.value === 'poll' &&
        lastPollStatus === 'processing'),
  );
  const showQr = computed(
    () =>
      Boolean(qrcode.value) &&
      (status.value === 'waiting' ||
        status.value === 'scanned' ||
        (status.value === 'error' &&
          retryTarget.value === 'poll' &&
          lastPollStatus !== 'processing')),
  );
  const isPrimaryDisabled = computed(
    () =>
      status.value === 'loading' ||
      isBusy.value ||
      status.value === 'disabled' ||
      isPolling.value,
  );

  const statusLabel = computed(() => ({
    loading: '准备中',
    waiting: loginState.value === 'auto_login' ? '自动恢复' : '等待扫码',
    scanned: '已扫码',
    processing: '处理中',
    hydrating: '确认登录',
    timeout: '已过期',
    disabled: '已停用',
    error: '异常',
  })[status.value]);

  const primaryLabel = computed(() => {
    if (status.value === 'disabled') return '账号已停用';
    if (status.value === 'loading') return '处理中...';
    if (retryTarget.value === 'poll') {
      return isPolling.value ? '查询中...' : '重试查询';
    }
    if (retryTarget.value === 'hydrate') return '重试确认';
    if (isBusy.value) return '处理中...';
    return '刷新二维码';
  });

  const hintText = computed(() => {
    if (retryTarget.value === 'poll') {
      return `${message.value || '查询登录状态失败。'}登录任务已保留，请重试查询，无需重新扫码。`;
    }
    if (retryTarget.value === 'hydrate') {
      return `${message.value || '暂时无法完成登录。'}请重试确认用户信息，无需重新扫码。`;
    }
    if (showOverlay.value) return '请勿刷新页面或重复扫码。';
    if (status.value === 'scanned') {
      return '请在钉钉中确认授权，确认后会自动继续。';
    }
    if (status.value === 'waiting') {
      if (loginState.value === 'auto_login') {
        return '正在复用当前钉钉登录状态，请稍候。';
      }
      return deps.isMobile.value
        ? '长按保存上方二维码图片，在钉钉中长按识别（或扫一扫 → 相册选图），确认后回到本页等待自动跳转。'
        : '请使用钉钉扫码完成授权，成功后会自动恢复数据。';
    }
    return '';
  });

  const emptyStateText = computed(() => {
    if (status.value === 'loading') return '正在获取二维码...';
    if (status.value === 'disabled') return DISABLED_MESSAGE;
    if (loginState.value === 'auto_login' && status.value === 'waiting') {
      return '正在自动完成授权...';
    }
    return message.value || '二维码暂不可用。';
  });

  function clearTimer(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function finishTask(nextStatus: 'timeout' | 'error' | 'disabled', nextMessage = ''): void {
    clearTimer();
    qrcode.value = '';
    taskId = '';
    approvedUserId = '';
    retryTarget.value = null;
    status.value = nextStatus;
    message.value = nextMessage;
  }

  function scheduleNextPoll(version: number): void {
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce(version);
    }, POLL_INTERVAL_MS);
  }

  async function finishLogin(version: number): Promise<void> {
    status.value = 'hydrating';
    retryTarget.value = null;
    let result: {
      ok: boolean;
      status: string;
      userId: string | null;
    };
    try {
      result = await deps.authStore.hydrateUser(approvedUserId);
    } catch {
      result = { ok: false, status: 'error', userId: approvedUserId };
    }
    if (version !== generation) return;

    if (result.ok) {
      try {
        await deps.router.replace(resolveSafeRedirect(deps.route.query.redirect));
        return;
      } catch {
        if (version !== generation) return;
      }
    } else if (result.status === 'disabled') {
      return finishTask('disabled');
    } else if (result.status === 'expired' || result.status === 'refreshing') {
      return finishTask('timeout', '登录信息已失效，请重新扫码登录。');
    } else if (result.status !== 'error') {
      return finishTask('error', '获取用户信息失败，请重新扫码登录。');
    }

    status.value = 'error';
    retryTarget.value = 'hydrate';
    message.value = '暂时无法完成登录。';
  }

  async function pollOnce(version: number): Promise<void> {
    if (version !== generation || !taskId || isPolling.value) return;
    isPolling.value = true;
    let result: LoginStatusResult;
    try {
      result = await deps.pollStatus(taskId);
    } catch (error) {
      if (version === generation) {
        status.value = 'error';
        retryTarget.value = 'poll';
        message.value = deps.getErrorMessage(error, '查询登录状态失败。');
      }
      return;
    } finally {
      if (version === generation) isPolling.value = false;
    }
    if (version !== generation) return;
    retryTarget.value = null;

    if (result.status === 'waiting' || result.status === 'scanned' || result.status === 'processing') {
      if (lastPollStatus !== 'processing') lastPollStatus = result.status;
      status.value = lastPollStatus;
      if (status.value === 'processing') qrcode.value = '';
      scheduleNextPoll(version);
      return;
    }

    if (result.status === 'success') {
      if (!result.userId) {
        return finishTask('error', '登录响应缺少用户信息，请重新扫码。');
      }
      approvedUserId = result.userId;
      qrcode.value = '';
      await finishLogin(version);
      return;
    }
    if (result.status === 'disabled') return finishTask('disabled');
    if (result.status === 'timeout' || result.status === 'not_found') {
      return finishTask('timeout', '二维码已过期，请刷新后重新扫码。');
    }
    finishTask('error', '钉钉登录失败，请稍后重试。');
  }

  async function loadQrcode(): Promise<void> {
    if (status.value === 'disabled') return;
    const version = ++generation;
    clearTimer();
    status.value = 'loading';
    message.value = '';
    qrcode.value = '';
    taskId = '';
    retryTarget.value = null;
    approvedUserId = '';
    lastPollStatus = 'waiting';

    try {
      const result = await deps.getQrcode();
      if (version !== generation) return;
      taskId = result.taskId;
      qrcode.value = result.qrcode;
      loginState.value = result.loginState;
      status.value = 'waiting';
      scheduleNextPoll(version);
    } catch (error) {
      if (version === generation) {
        finishTask('error', deps.getErrorMessage(error, '获取二维码失败。'));
      }
    }
  }

  async function handlePrimaryAction(): Promise<void> {
    if (isPrimaryDisabled.value) return;
    if (retryTarget.value === 'poll') {
      return pollOnce(generation);
    }
    if (retryTarget.value === 'hydrate') {
      return finishLogin(generation);
    }
    return loadQrcode();
  }

  return {
    qrcode,
    status,
    loginState,
    showQr,
    showOverlay,
    retryTarget,
    overlayTitle: computed(() => {
      if (status.value === 'error' && retryTarget.value === 'poll') return '连接暂时中断';
      if (status.value === 'error' && retryTarget.value === 'hydrate') return '需要重试确认';
      if (status.value === 'hydrating') return '授权已通过，正在确认登录';
      return '正在处理授权';
    }),
    overlayText: computed(() => {
      if (status.value === 'error' && retryTarget.value === 'poll') {
        return `${message.value || '查询登录状态失败。'}请重试查询当前任务。`;
      }
      if (status.value === 'error' && retryTarget.value === 'hydrate') {
        return '请重试确认用户信息，无需重新扫码。';
      }
      return '请勿刷新页面或重复扫码。';
    }),
    isPrimaryDisabled,
    statusLabel,
    primaryLabel,
    hintText,
    emptyStateText,
    handlePrimaryAction,
    start: () => (status.value === 'loading' ? loadQrcode() : Promise.resolve()),
    stop: () => {
      generation += 1;
      isPolling.value = false;
      clearTimer();
    },
  };
}
</script>

<script setup lang="ts">
const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();
const isMobile = useIsMobile();
const heroTitle = computed(() =>
  route.query.reason === 'expired' ? '登录信息已失效' : '云上工时系统，非官方。',
);
const heroCopy =
  '主要功能是AI填补、自动填报。这玩意儿只是为了方便我自己填报用的，我不会收集你的任何信息，拿来也没用。';
const cardTitle = '扫码登录';

// 手机号登录已停用：输入框与 submitPhoneLogin 一并注释，恢复时还原
// const phone = shallowRef('');

const {
  qrcode,
  status,
  showQr,
  showOverlay,
  retryTarget,
  overlayTitle,
  overlayText,
  isPrimaryDisabled,
  statusLabel,
  primaryLabel,
  hintText,
  emptyStateText,
  handlePrimaryAction,
  start,
  stop,
} = createQrLoginController({
  route,
  router,
  authStore,
  isMobile,
  getQrcode,
  pollStatus,
  getErrorMessage,
});

// 手机号登录已停用：登录页不再提供手机号入口，恢复时取消注释本函数与模板中的表单区块。
// async function submitPhoneLogin(): Promise<void> {
//   const normalizedPhone = phone.value.replace(/[^\d]/g, '');
//   if (!normalizedPhone) {
//     status.value = 'error';
//     message.value = '请输入手机号。';
//     return;
//   }
//
//   status.value = 'waiting';
//   message.value = '';
//
//   const result = await authStore.hydrateUserByPhone(normalizedPhone);
//   if (!result.ok) {
//     status.value = 'error';
//     if (result.status === 'expired' || result.status === 'refreshing') {
//       message.value = '登录信息已失效，请在网页端重新登录。';
//       return;
//     }
//
//     message.value = '未找到该手机号的登录数据，请先在网页上扫码登录。';
//     return;
//   }
//
//   status.value = 'success';
//   const redirect = resolveSafeRedirect(route.query.redirect);
//   await router.replace(redirect);
// }

onMounted(() => {
  start();
});

onUnmounted(() => {
  stop();
});
</script>

<template>
  <main class="login-page">
    <section v-if="!isMobile" class="login-page__hero">
      <p class="login-page__eyebrow">DingTalk Gateway</p>
      <h1 class="login-page__title">{{ heroTitle }}</h1>
      <p class="login-page__copy">{{ heroCopy }}</p>
    </section>

    <section class="login-card">
      <div class="login-card__header">
        <div>
          <h2 class="login-card__title">{{ cardTitle }}</h2>
        </div>
        <span class="login-card__badge" :class="`is-${status}`" role="status">{{ statusLabel }}</span>
      </div>

      <!-- 扫码区（两端共用）：桌面端用钉钉扫一扫，手机端保存图片后长按识别 -->
      <div class="login-card__frame">
        <img v-if="showQr" :src="`data:image/png;base64,${qrcode}`" alt="钉钉登录二维码" />
        <template v-else-if="showOverlay">
          <div class="login-card__qr-obscured" aria-hidden="true"></div>
          <div class="login-card__overlay" role="status">
            <span v-if="!retryTarget" class="login-card__spinner" aria-hidden="true"></span>
            <strong>{{ overlayTitle }}</strong>
            <span>{{ overlayText }}</span>
          </div>
        </template>
        <div v-else class="login-card__state" role="status">{{ emptyStateText }}</div>
      </div>

      <p v-if="hintText && !showOverlay" class="login-card__hint">{{ hintText }}</p>

      <button
        class="login-card__button"
        type="button"
        :disabled="isPrimaryDisabled"
        @click="handlePrimaryAction"
      >
        {{ primaryLabel }}
      </button>

      <div v-if="isMobile" class="login-card__form">
        <div class="login-card__notice">
          <p class="login-card__notice-title">推荐使用电脑端</p>
          <p class="login-card__notice-text">
            <strong>电脑端</strong>打开本程序扫码登录体验更佳，推荐体验下电脑端哦~
          </p>
        </div>
      </div>
      <!-- 手机端兜底：手机号恢复登录。已停用：后端 user-by-phone 与前端逻辑均注释，恢复时取消下方块注释并还原 submitPhoneLogin -->
      <!--
      <div v-if="isMobile" class="login-card__form">
        <div class="login-card__notice">
          <p class="login-card__notice-title">识别不了二维码？</p>
          <p class="login-card__notice-text">
            可先在<strong>电脑端</strong>扫码登录一次，然后在这里输入手机号恢复登录状态。
          </p>
        </div>

        <label class="login-card__field">
          <span>手机号</span>
          <input
            v-model.trim="phone"
            class="login-card__input"
            type="tel"
            inputmode="numeric"
            autocomplete="tel"
            placeholder="请输入绑定手机号"
            :disabled="isLoading"
            @keyup.enter="submitPhoneLogin"
          />
        </label>

        <button class="login-card__button" type="button" :disabled="isLoading" @click="submitPhoneLogin">
          {{ isLoading ? '处理中...' : '手机号登录' }}
        </button>
      </div>
      -->
    </section>
  </main>
</template>

<style scoped>
.login-page {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(320px, 420px);
  gap: 1.2rem;
  align-items: stretch;
  padding: clamp(1rem, 3vw, 2rem);
}

.login-page__hero,
.login-card {
  position: relative;
  overflow: hidden;
  border-radius: var(--radius-2xl);
  padding: clamp(1.2rem, 2.5vw, 2rem);
}

.login-page__hero {
  /* display: grid; */
  /* align-content: space-between; */
  min-height: min(44rem, calc(100vh - 4rem));
  background:
    radial-gradient(circle at 82% 10%, rgba(112, 170, 255, 0.32), transparent 38%),
    radial-gradient(circle at 8% 92%, rgba(32, 61, 134, 0.55), transparent 42%),
    linear-gradient(135deg, #203d86, #2455d6);
  color: #ffffff;
}

.login-page__eyebrow,
.login-card__eyebrow {
  margin: 0 0 0.65rem;
  color: var(--color-info);
  font-family: var(--font-display);
  font-size: 0.84rem;
  letter-spacing: 0.18em;
  text-transform: uppercase;
}

/* hero 为深蓝底，info 蓝对比度不足（约 2.5:1），提亮为浅蓝保证可读性 */
.login-page__hero .login-page__eyebrow {
  color: rgba(168, 203, 255, 0.92);
}

.login-page__title {
  font-size: clamp(2.4rem, 6vw, 4.8rem);
  line-height: 0.92;
  margin-bottom: auto;
}

.login-page__copy {
  max-width: 32rem;
  margin-top: 1rem;
  color: rgba(255, 255, 255, 0.78);
  font-size: 1.04rem;
  line-height: 1.75;
}

.login-card {
  display: grid;
  gap: 1rem;
  align-content: start;
  background: var(--color-bg-panel);
  border: 1px solid var(--color-border);
  box-shadow: var(--shadow-soft);
}

.login-card__header {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  align-items: flex-start;
}

.login-card__title {
  font-size: 1.9rem;
}

.login-card__badge {
  display: inline-flex;
  align-items: center;
  min-height: 2.3rem;
  padding: 0 0.9rem;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  color: var(--color-text-secondary);
  font-family: var(--font-display);
  font-size: 0.86rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.login-card__badge.is-processing,
.login-card__badge.is-hydrating,
.login-card__badge.is-scanned {
  background: rgba(52, 110, 245, 0.12);
  color: var(--color-primary);
}

.login-card__badge.is-error {
  background: rgba(220, 76, 66, 0.12);
  color: var(--color-danger);
}

.login-card__badge.is-timeout {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}

.login-card__badge.is-disabled {
  background: rgba(100, 116, 139, 0.14);
  color: var(--color-text-secondary);
}

.login-card__form {
  display: grid;
  gap: 0.9rem;
}

.login-card__field {
  display: grid;
  gap: 0.55rem;
}

.login-card__field span {
  color: var(--color-text-tertiary);
  font-family: var(--font-display);
  font-size: 0.76rem;
  letter-spacing: 0.08em;
}

.login-card__input {
  width: 100%;
  min-height: 3.2rem;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: 0.85rem 1rem;
  background: var(--color-bg-panel);
  color: var(--color-text-primary);
  font-family: var(--font-body);
}

.login-card__input::placeholder {
  color: var(--color-text-tertiary);
}

.login-card__input:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

.login-card__input:disabled {
  background: var(--color-bg-soft);
  color: var(--color-text-tertiary);
}

.login-card__frame {
  position: relative;
  isolation: isolate;
  width: min(100%, 310px);
  aspect-ratio: 1;
  margin: 0 auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-2xl);
  background: var(--color-bg-panel);
  display: grid;
  place-items: center;
  overflow: hidden;
}

.login-card__notice {
  display: grid;
  gap: 0.4rem;
  padding: 0.85rem 1rem;
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--color-primary) 6%, white);
  border: 1px solid color-mix(in srgb, var(--color-primary) 16%, var(--color-border));
}

.login-card__notice-title {
  margin: 0;
  font-weight: 700;
  font-size: 0.88rem;
  color: var(--color-primary);
}

.login-card__notice-text {
  margin: 0;
  font-size: 0.85rem;
  color: var(--color-text-secondary);
  line-height: 1.65;
}

.login-card__notice-text strong {
  color: var(--color-text-primary);
}

.login-card__frame img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.login-card__qr-obscured {
  width: 100%;
  height: 100%;
  background:
    repeating-linear-gradient(0deg, rgba(100, 116, 139, 0.18) 0 10px, transparent 10px 20px),
    repeating-linear-gradient(90deg, rgba(100, 116, 139, 0.18) 0 10px, transparent 10px 20px),
    var(--color-bg-soft);
  filter: blur(8px);
  opacity: 0.75;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.login-card__overlay {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.65rem;
  padding: 1.25rem;
  border-radius: inherit;
  background: rgba(255, 255, 255, 0.84);
  backdrop-filter: blur(8px);
  color: var(--color-text-primary);
  text-align: center;
  pointer-events: all;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

.login-card__overlay strong {
  font-size: 1.05rem;
}

.login-card__overlay span {
  color: var(--color-text-secondary);
  font-size: 0.86rem;
  line-height: 1.6;
}

.login-card__spinner {
  box-sizing: border-box;
  width: 2.1rem;
  height: 2.1rem;
  border: 3px solid rgba(52, 110, 245, 0.2);
  border-top-color: var(--color-primary);
  border-radius: 50%;
  animation: qr-spin 800ms linear infinite;
}

@keyframes qr-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .login-card__spinner {
    animation: none;
  }
}

.login-card__state,
.login-card__hint {
  color: var(--color-text-tertiary);
  line-height: 1.7;
}

.login-card__state {
  padding: 1.5rem;
  text-align: center;
}

.login-card__button {
  border: 0;
  border-radius: 999px;
  min-height: 3.25rem;
  padding: 0.85rem 1.2rem;
  background: var(--color-primary);
  color: #ffffff;
  cursor: pointer;
  transition: background 180ms ease, transform 180ms ease, box-shadow 180ms ease;
}

.login-card__button:hover:not(:disabled) {
  background: var(--color-primary-strong);
  transform: translateY(-1px);
  box-shadow: 0 12px 24px rgba(52, 110, 245, 0.24);
}

.login-card__button:disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

@media (max-width: 900px) {
  .login-page {
    padding: 8px;
    grid-template-columns: 1fr;
  }

  .login-page__hero {
    min-height: 20rem;
  }
}

/* 移动端隐藏 hero 装饰区，登录/安装才是核心操作 */
@media (max-width: 767px) {
  .login-page__hero {
    display: none;
  }

  .login-page {
    padding: 1rem;
  }
}

@media (max-width: 640px) {
  .login-card__header {
    flex-direction: column;
  }

  .login-card__frame {
    width: 100%;
  }
}
</style>
