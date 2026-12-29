import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { getVpnDriver } from '../common/times-proxy';
import { isAdminTokenConfigured } from './admin-auth.guard';
import { VpnAdminStore, DEFAULT_VPN_ADMIN_STATE } from './vpn-admin.store';
import { VpnCdpService } from './vpn-cdp.service';
import { VpnProbeService } from './vpn-probe.service';
import { VpnProtocolService, isVpnProtocolDriver } from './vpn-protocol.service';
import { VpnMailerService } from './vpn-mailer.service';
import type {
  VpnAdminEventLevel,
  VpnAdminPersistedState,
  VpnAdminSnapshot,
  VpnAdminState,
  VpnAdminStatus,
  VpnAlertKind,
  VpnMailSendResult,
  VpnSmsSubmitResponse,
} from './vpn-admin.types';

const FAILURE_THRESHOLD = 3;
const MAX_EVENTS = 30;
const QR_CAPTURE_CACHE_MS = 4000;
const SNAPSHOT_MIN_INTERVAL_MS = 1500;
const PERSIST_THROTTLE_MS = 30000;
const ALERT_FAIL_RETRY_MS = 5 * 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatLatency(ms: number | null): string {
  if (ms === null || Number.isNaN(ms)) {
    return '—';
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatMailTime(date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toLocaleString('zh-CN', { hour12: false });
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

@Injectable()
export class VpnAdminService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VpnAdminService.name);
  private state: VpnAdminPersistedState = {
    ...DEFAULT_VPN_ADMIN_STATE,
    alertCooldowns: {},
    events: [],
  };
  private hasPreviousState = false;
  private qrCache: {
    version: string;
    image: string;
    capturedAt: number;
    expiresAt: number;
  } | null = null;
  private actionMessage: string | null = null;
  private smsAttemptsLeft: number | null = null;
  private lastPersistedAt = 0;

  /** 用户主动操作互斥锁（刷码、交短信） */
  private actionLock: Promise<unknown> = Promise.resolve();
  /** 状态刷新单飞去重：并发 /state 与 cron 共享同一次执行，不排队积压 */
  private refreshInflight: Promise<void> | null = null;
  private lastRefreshFinishedAt = 0;
  /** 主动刷码/交短信时递增，防止在途的旧二维码截图回写到新流程 */
  private actionEpoch = 0;

  private readonly pendingAlerts = new Set<VpnAlertKind>();
  private readonly alertRetryAfter: Partial<Record<VpnAlertKind, number>> = {};
  private readonly disabledNoticeAt: Partial<Record<VpnAlertKind, number>> = {};
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly store: VpnAdminStore,
    private readonly cdp: VpnCdpService,
    private readonly probe: VpnProbeService,
    private readonly mailer: VpnMailerService,
    private readonly protocol: VpnProtocolService,
  ) {}

  async onModuleInit(): Promise<void> {
    const { state, existed } = await this.store.load();
    this.state = state;
    this.hasPreviousState = existed;
    this.logger.log(
      isVpnProtocolDriver()
        ? `VPN 管理台已初始化（纯协议 zju-connect 模式，邮件${this.mailer.isConfigured() ? '已配置' : '未配置'}）`
        : `VPN 管理台已初始化（CDP ${this.cdp.isEnabled() ? '已配置' : '未配置'}，邮件${this.mailer.isConfigured() ? '已配置' : '未配置'}）`,
    );
    void this.tick();
    if (isVpnProtocolDriver()) {
      // 后端启动时若已有持久化会话，zju-connect 需要数秒建隧道，8s 后强制复查一次避免探针失败缓存误报
      this.later(8000, () => {
        void this.refreshShared(true).catch((error) =>
          this.logger.warn(`初始化后隧道复查失败：${describeError(error)}`),
        );
      });
    }
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private withActionLock<T>(task: () => Promise<T>): Promise<T> {
    const next = this.actionLock.then(task, task);
    this.actionLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private get qrTtlMs(): number {
    const value = Number(process.env.VPN_QR_TTL_SECONDS ?? 120);
    return (Number.isFinite(value) && value > 0 ? value : 120) * 1000;
  }

  private get alertCooldownMs(): number {
    const hours = Number(process.env.VPN_ALERT_COOLDOWN_HOURS ?? 6);
    return (Number.isFinite(hours) && hours > 0 ? hours : 6) * 3600 * 1000;
  }

  private get smsTimeoutMs(): number {
    const minutes = Number(process.env.VPN_SMS_TIMEOUT_MINUTES ?? 10);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 10) * 60 * 1000;
  }

  private get consoleUrl(): string {
    const configured = (process.env.VPN_CONSOLE_URL ?? '').trim();
    return configured || '（未配置 VPN_CONSOLE_URL，请访问部署站点的 /vpn-admin）';
  }

  getStatus(): VpnAdminStatus {
    const protocolMode = isVpnProtocolDriver();
    return {
      state: this.state.state,
      lastCheckAt: this.state.lastCheckAt,
      lastSuccessAt: this.state.lastSuccessAt,
      probeLatencyMs: this.state.probeLatencyMs,
      consecutiveFailures: this.state.consecutiveFailures,
      vpnAdminEnabled: isAdminTokenConfigured() && (protocolMode || this.cdp.isEnabled()),
      driver: getVpnDriver(),
    };
  }

  async getSnapshot(): Promise<VpnAdminSnapshot> {
    if (
      !this.refreshInflight &&
      Date.now() - this.lastRefreshFinishedAt >= SNAPSHOT_MIN_INTERVAL_MS
    ) {
      await this.refreshShared(false);
    } else if (this.refreshInflight) {
      await this.refreshInflight;
    }
    return this.buildSnapshot();
  }

  async refreshQr(): Promise<VpnAdminState> {
    return this.withActionLock(async () => {
      this.actionEpoch += 1;
      this.actionMessage = null;
      this.smsAttemptsLeft = null;
      this.qrCache = null;
      if (isVpnProtocolDriver()) {
        try {
          await this.protocol.refreshQr();
          this.actionMessage = '二维码已刷新，请使用钉钉扫码';
          this.pushEvent('info', '已重新生成钉钉登录二维码');
        } catch (error) {
          this.actionMessage = describeError(error);
          this.pushEvent('error', `刷新二维码失败：${describeError(error)}`);
        }
      } else {
        const page = await this.cdp.refreshQrPage();
        if (page.kind === 'unreachable') {
          this.pushEvent('error', `刷新二维码失败：${page.error ?? '浏览器不可达'}`);
        }
      }
      await this.refreshShared(false);
      await this.persistIfNeeded(true);
      return this.state.state;
    });
  }

  async resendSms(): Promise<{ ok: boolean; message: string | null }> {
    return this.withActionLock(async () => {
      if (!isVpnProtocolDriver()) {
        return { ok: false, message: '当前 CDP 模式下请在门户短信页自行重发或重新扫码' };
      }
      const result = await this.protocol.resendSms();
      this.actionMessage = result.message;
      this.pushEvent(result.ok ? 'info' : 'warn', result.message ?? '短信重发结果未知');
      await this.persistIfNeeded(true);
      return { ok: result.ok, message: result.message };
    });
  }

  async submitSms(code: string): Promise<VpnSmsSubmitResponse> {
    return this.withActionLock(async () => {
      this.actionEpoch += 1;
      this.actionMessage = null;
      this.smsAttemptsLeft = null;
      this.qrCache = null;
      const result = isVpnProtocolDriver()
        ? await this.protocol.submitSms(code).then((r) => ({
            submitted: r.ok,
            message: r.message,
            smsAttemptsLeft: r.smsAttemptsLeft,
          }))
        : await this.cdp.submitSms(code);
      if ('smsAttemptsLeft' in result && result.smsAttemptsLeft !== undefined) {
        this.smsAttemptsLeft = result.smsAttemptsLeft;
      }
      if (result.submitted) {
        this.pushEvent('info', result.message ?? '验证码已提交');
      } else {
        this.pushEvent('warn', `提交验证码未成功：${result.message ?? '未知原因'}`);
      }
      this.actionMessage = result.message;
      await this.refreshShared(Boolean(result.submitted && isVpnProtocolDriver()));
      await this.persistIfNeeded(true);

      if (result.submitted) {
        // HTTP 立即返回，后台在 4s / 10s 再补一次真实探针与状态刷新，避免长时间占锁
        for (const delayMs of [4000, 10000]) {
          this.later(delayMs, () => {
            void this.refreshShared(true).catch((error) =>
              this.logger.warn(`短信提交后状态复查失败：${describeError(error)}`),
            );
          });
        }
      }

      return {
        state: this.state.state,
        smsAttemptsLeft: this.smsAttemptsLeft,
        message: this.actionMessage,
      };
    });
  }

  async testMail(): Promise<VpnMailSendResult> {
    const time = formatMailTime();
    return this.mailer.send(
      '[云上工时] VPN 管理台测试邮件',
      `这是一封来自云上工时 VPN 管理台的测试邮件。\n时间：${time}\n若收到此邮件，说明邮件提醒配置正常。`,
    );
  }

  @Cron('*/30 * * * * *')
  async tick(): Promise<void> {
    try {
      await this.refreshShared(false);
    } catch (error) {
      this.logger.warn(`VPN 状态刷新失败：${describeError(error)}`);
    }
  }

  private refreshShared(forceProbe: boolean): Promise<void> {
    if (this.refreshInflight) {
      return this.refreshInflight;
    }
    this.refreshInflight = this.runRefresh(forceProbe).finally(() => {
      this.refreshInflight = null;
      this.lastRefreshFinishedAt = Date.now();
    });
    return this.refreshInflight;
  }

  private async runRefresh(forceProbe: boolean): Promise<void> {
    const epochAtStart = this.actionEpoch;
    const previousState = this.state.state;
    const hadPreviousState = this.hasPreviousState;
    const probe = await this.probe.check(forceProbe);

    if (!isVpnProtocolDriver()) {
      await this.runCdpRefresh(probe, epochAtStart, previousState, hadPreviousState);
      return;
    }

    if (!probe.ok) {
      const infoBefore = this.protocol.getSessionInfo();
      if (infoBefore.kind === 'idle' && !this.protocol.hasSavedClientData()) {
        await this.protocol.ensureInitialQr();
      }
    }

    const info = this.protocol.getSessionInfo();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const probeChanged = this.applyProbeResult(probe);
    let nextState: VpnAdminState;
    if (probe.ok) {
      nextState = 'logged_in';
    } else if (info.kind === 'sms_waiting') {
      nextState = 'sms_waiting';
    } else if (info.kind === 'qr_waiting' || info.kind === 'qr_scanned') {
      nextState = 'qr_waiting';
    } else if (this.state.consecutiveFailures >= FAILURE_THRESHOLD) {
      nextState = 'session_expired';
    } else if (previousState === 'logged_in') {
      nextState = 'logged_in';
    } else {
      nextState = 'session_expired';
    }

    if (nextState === 'qr_waiting') {
      this.qrCache = info.qrImage
        ? {
            version: info.qrVersion ?? '0',
            image: info.qrImage,
            capturedAt: now,
            expiresAt: info.qrCreatedAt !== null ? info.qrCreatedAt + this.qrTtlMs : now + this.qrTtlMs,
          }
        : null;
    } else {
      this.qrCache = null;
    }

    this.updateSmsTimer(nextState, previousState, nowIso);

    const stateChanged = nextState !== previousState;
    if (stateChanged) {
      this.state.state = nextState;
      this.pushEvent(
        this.levelForState(nextState),
        this.describeTransition(previousState, nextState, probe, { error: info.message ?? undefined }),
      );
    }

    this.hasPreviousState = true;
    if (hadPreviousState) {
      this.evaluateAlerts(previousState, nextState, stateChanged, now);
    }
    await this.persistIfNeeded(stateChanged || probeChanged);
  }

  private applyProbeResult(probe: { ok: boolean; checkedAt: string; latencyMs: number }): boolean {
    if (probe.checkedAt === this.state.lastCheckAt) {
      return false;
    }
    this.state.lastCheckAt = probe.checkedAt;
    this.state.probeLatencyMs = probe.latencyMs;
    if (probe.ok) {
      this.state.lastSuccessAt = probe.checkedAt;
      this.state.consecutiveFailures = 0;
    } else {
      this.state.consecutiveFailures = Math.min(this.state.consecutiveFailures + 1, 999);
    }
    return true;
  }

  private updateSmsTimer(
    nextState: VpnAdminState,
    previousState: VpnAdminState,
    nowIso: string,
  ): void {
    if (nextState === 'sms_waiting') {
      if (previousState !== 'sms_waiting' || !this.state.smsWaitingSince) {
        this.state.smsWaitingSince = nowIso;
      }
    } else {
      this.state.smsWaitingSince = null;
    }
  }

  private async runCdpRefresh(
    probe: { ok: boolean; checkedAt: string; latencyMs: number; statusCode: number | null },
    epochAtStart: number,
    previousState: VpnAdminState,
    hadPreviousState: boolean,
  ): Promise<void> {
    const page = await this.cdp.readPageInfo();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const probeChanged = this.applyProbeResult(probe);

    let nextState: VpnAdminState;
    if (page.kind === 'unreachable') {
      nextState = 'browser_unavailable';
    } else if (probe.ok) {
      // 隧道实测正常优先判 logged_in，避免残留旧登录页标签掩盖健康会话
      nextState = 'logged_in';
    } else if (page.kind === 'qr_waiting' || page.kind === 'qr_expired' || page.kind === 'sms_waiting') {
      nextState = page.kind;
    } else if (this.state.consecutiveFailures >= FAILURE_THRESHOLD) {
      nextState = 'session_expired';
    } else if (previousState === 'logged_in') {
      nextState = 'logged_in';
    } else {
      nextState = 'session_expired';
    }

    if (nextState === 'qr_waiting') {
      const needCapture =
        !this.qrCache || now - this.qrCache.capturedAt >= QR_CAPTURE_CACHE_MS;
      if (needCapture) {
        const shot = await this.cdp.captureQr();
        // 若期间用户点了刷码/交短信，丢弃这次过期截图
        if (epochAtStart === this.actionEpoch) {
          if (shot) {
            if (!this.qrCache || this.qrCache.version !== shot.version) {
              this.qrCache = {
                version: shot.version,
                image: shot.image,
                capturedAt: now,
                expiresAt: now + this.qrTtlMs,
              };
            } else {
              this.qrCache.capturedAt = now;
            }
          } else {
            // 截图失败不保留旧图，前端显示加载占位
            this.qrCache = null;
          }
        }
      }
    } else {
      this.qrCache = null;
    }

    this.updateSmsTimer(nextState, previousState, nowIso);

    const stateChanged = nextState !== previousState;
    if (stateChanged) {
      this.state.state = nextState;
      this.pushEvent(
        this.levelForState(nextState),
        this.describeTransition(previousState, nextState, probe, page),
      );
    }

    this.hasPreviousState = true;
    if (hadPreviousState) {
      this.evaluateAlerts(previousState, nextState, stateChanged, now);
    }
    await this.persistIfNeeded(stateChanged || probeChanged);
  }

  private levelForState(state: VpnAdminState): VpnAdminEventLevel {
    switch (state) {
      case 'logged_in':
      case 'qr_expired':
      case 'qr_waiting':
      case 'sms_waiting':
        return 'info';
      default:
        return 'error';
    }
  }

  private describeTransition(
    previousState: VpnAdminState,
    nextState: VpnAdminState,
    probe: { latencyMs: number; statusCode: number | null },
    page: { error?: string },
  ): string {
    switch (nextState) {
      case 'qr_waiting':
        return previousState === 'qr_expired'
          ? '二维码已刷新，等待钉钉扫码'
          : '等待钉钉扫码登录';
      case 'qr_expired':
        return '登录二维码已过期，请刷新二维码';
      case 'sms_waiting':
        return '二维码已确认，等待输入短信验证码';
      case 'logged_in':
        return previousState === 'session_expired'
          ? `VPN 会话已恢复 · 探测通过 · ${formatLatency(probe.latencyMs)}`
          : `探测通过 · HTTP ${probe.statusCode ?? 200} · ${formatLatency(probe.latencyMs)}`;
      case 'session_expired':
        return `VPN 会话失效：工时站点探测连续失败 ${this.state.consecutiveFailures} 次`;
      case 'browser_unavailable': {
        const detail = page.error ? `：${page.error.slice(0, 120)}` : '';
        return `无法连接 aTrust 浏览器${detail}`;
      }
      default:
        return '';
    }
  }

  private evaluateAlerts(
    previousState: VpnAdminState,
    nextState: VpnAdminState,
    stateChanged: boolean,
    now: number,
  ): void {
    if (previousState === 'session_expired' && nextState === 'logged_in') {
      this.triggerAlert(
        'recovered',
        '[云上工时] VPN 已恢复',
        `时间：${formatMailTime()}\n事件：VPN 会话已恢复，工时站点探测通过\n延迟：${formatLatency(this.state.probeLatencyMs)}\n处理入口：${this.consoleUrl}`,
      );
    }

    if (
      nextState === 'session_expired' &&
      (stateChanged || this.state.consecutiveFailures >= FAILURE_THRESHOLD) &&
      this.state.consecutiveFailures >= FAILURE_THRESHOLD
    ) {
      this.triggerAlert(
        'session_expired',
        '[云上工时] VPN 会话已失效，请重新登录',
        [
          `时间：${formatMailTime()}`,
          `事件：VPN 会话已失效（工时站点探测连续失败 ${this.state.consecutiveFailures} 次）`,
          `上次成功：${this.state.lastSuccessAt ?? '无记录'}`,
          `处理入口：${this.consoleUrl}`,
          `服务器验证：curl -sS -x ${process.env.VPN_PROBE_PROXY || 'http://127.0.0.1:10881'} -o /dev/null -w "%{http_code}\\n" https://times.gzbdgc.com.cn:8099/（在 fuck-api 容器内执行）`,
        ].join('\n'),
      );
    }

    if (nextState === 'qr_expired') {
      this.triggerAlert(
        'qr_expired',
        '[云上工时] VPN 登录二维码已失效',
        [
          `时间：${formatMailTime()}`,
          '事件：VPN 登录二维码已过期，需要重新获取',
          `处理入口：${this.consoleUrl}`,
          '处理方式：打开控制台点击「刷新二维码」，再用钉钉重新扫码',
        ].join('\n'),
      );
    }

    if (nextState === 'sms_waiting' && this.state.smsWaitingSince) {
      const waited = now - Date.parse(this.state.smsWaitingSince);
      if (waited >= this.smsTimeoutMs) {
        this.triggerAlert(
          'sms_timeout',
          '[云上工时] VPN 短信验证未完成',
          [
            `时间：${formatMailTime()}`,
            `事件：VPN 登录等待短信验证码已超过 ${Math.round(this.smsTimeoutMs / 60000)} 分钟仍未完成`,
            `处理入口：${this.consoleUrl}`,
            '处理方式：打开控制台输入新的验证码，或点击「重新扫码」',
          ].join('\n'),
        );
      }
    }
  }

  private triggerAlert(kind: VpnAlertKind, subject: string, text: string): void {
    if (this.pendingAlerts.has(kind)) {
      return;
    }
    const now = Date.now();
    const lastSentIso = this.state.alertCooldowns[kind];
    if (lastSentIso && now - Date.parse(lastSentIso) < this.alertCooldownMs) {
      return;
    }
    if ((this.alertRetryAfter[kind] ?? 0) > now) {
      return;
    }

    if (!this.mailer.isConfigured()) {
      const lastNotice = this.disabledNoticeAt[kind] ?? 0;
      if (now - lastNotice >= this.alertCooldownMs) {
        this.disabledNoticeAt[kind] = now;
        this.pushEvent('info', `已触发「${this.alertLabel(kind)}」告警，未配置 MAIL_PASS 故仅记录不发信`);
      }
      return;
    }

    this.pendingAlerts.add(kind);
    this.mailer
      .send(subject, text)
      .then(async (result) => {
        if (result.ok) {
          const sentIso = new Date().toISOString();
          this.state.alertCooldowns[kind] = sentIso;
          this.state.lastAlertAt = sentIso;
          this.pushEvent('info', `告警邮件已发送至 ${this.mailer.primaryRecipient ?? ''}`);
        } else {
          this.alertRetryAfter[kind] = Date.now() + ALERT_FAIL_RETRY_MS;
          this.pushEvent('error', `告警邮件发送失败：${result.message}`);
        }
        await this.persistIfNeeded(true);
      })
      .catch((error) => {
        this.alertRetryAfter[kind] = Date.now() + ALERT_FAIL_RETRY_MS;
        this.pushEvent('error', `告警邮件异常：${describeError(error)}`);
        void this.persistIfNeeded(true);
      })
      .finally(() => {
        this.pendingAlerts.delete(kind);
      });
  }

  private alertLabel(kind: VpnAlertKind): string {
    const labels: Record<VpnAlertKind, string> = {
      session_expired: '会话失效',
      qr_expired: '二维码过期',
      sms_timeout: '短信验证超时',
      recovered: '会话恢复',
    };
    return labels[kind];
  }

  private pushEvent(level: VpnAdminEventLevel, text: string): void {
    if (!text) {
      return;
    }
    this.state.events = [
      ...this.state.events,
      { at: new Date().toISOString(), level, text },
    ].slice(-MAX_EVENTS);
  }

  private async persistIfNeeded(force: boolean): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastPersistedAt < PERSIST_THROTTLE_MS) {
      return;
    }
    this.lastPersistedAt = now;
    await this.store.save(this.state);
  }

  private buildSnapshot(): VpnAdminSnapshot {
    const state = this.state.state;
    const smsExpiresAt =
      state === 'sms_waiting' && this.state.smsWaitingSince
        ? new Date(Date.parse(this.state.smsWaitingSince) + this.smsTimeoutMs).toISOString()
        : null;
    return {
      ...this.getStatus(),
      mailConfigured: this.mailer.isConfigured(),
      mailTo: this.mailer.primaryRecipient,
      smsPhoneHint:
        state === 'sms_waiting' && isVpnProtocolDriver()
          ? this.protocol.getSessionInfo().phoneHint
          : null,
      qrImage: state === 'qr_waiting' ? (this.qrCache?.image ?? null) : null,
      qrVersion: state === 'qr_waiting' ? (this.qrCache?.version ?? null) : null,
      qrExpiresAt:
        state === 'qr_waiting' && this.qrCache
          ? new Date(this.qrCache.expiresAt).toISOString()
          : null,
      smsExpiresAt,
      sessionExpiredAlertAt: this.state.alertCooldowns.session_expired ?? null,
      smsAttemptsLeft: this.smsAttemptsLeft,
      message: this.actionMessage,
      events: this.state.events.slice(-8).reverse(),
    };
  }
}
