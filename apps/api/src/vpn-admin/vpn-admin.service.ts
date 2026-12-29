import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { VpnAdminStore } from './vpn-admin.store';
import { VpnCdpService } from './vpn-cdp.service';
import { VpnProbeService } from './vpn-probe.service';
import { VpnMailerService } from './vpn-mailer.service';
import type {
  VpnAdminEventLevel,
  VpnAdminPersistedState,
  VpnAdminSnapshot,
  VpnAdminState,
  VpnAdminStatus,
  VpnMailSendResult,
  VpnSmsSubmitResponse,
} from './vpn-admin.types';

const FAILURE_THRESHOLD = 3;
const MAX_EVENTS = 30;
const QR_CAPTURE_CACHE_MS = 4000;
const PERSIST_THROTTLE_MS = 30000;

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
export class VpnAdminService implements OnModuleInit {
  private readonly logger = new Logger(VpnAdminService.name);
  private state: VpnAdminPersistedState;
  private hasPreviousState = false;
  private qrCache: {
    version: string;
    image: string;
    capturedAt: number;
    expiresAt: number;
  } | null = null;
  private actionMessage: string | null = null;
  private lock: Promise<unknown> = Promise.resolve();
  private lastPersistedAt = 0;

  constructor(
    private readonly store: VpnAdminStore,
    private readonly cdp: VpnCdpService,
    private readonly probe: VpnProbeService,
    private readonly mailer: VpnMailerService,
  ) {
    // 初始占位，onModuleInit 会用持久化文件或默认值覆盖
    this.state = {
      state: 'session_expired',
      lastCheckAt: null,
      lastSuccessAt: null,
      probeLatencyMs: null,
      consecutiveFailures: 0,
      lastAlertKind: null,
      lastAlertAt: null,
      smsWaitingSince: null,
      events: [],
    };
  }

  async onModuleInit(): Promise<void> {
    const { state, existed } = await this.store.load();
    this.state = state;
    this.hasPreviousState = existed;
    this.logger.log(
      `VPN 管理台已初始化（CDP ${this.cdp.isEnabled() ? '已配置' : '未配置'}，邮件${this.mailer.isConfigured() ? '已配置' : '未配置'}）`,
    );
    void this.tick();
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lock.then(task, task);
    this.lock = next.then(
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
    return {
      state: this.state.state,
      lastCheckAt: this.state.lastCheckAt,
      lastSuccessAt: this.state.lastSuccessAt,
      probeLatencyMs: this.state.probeLatencyMs,
      consecutiveFailures: this.state.consecutiveFailures,
      vpnAdminEnabled: this.cdp.isEnabled(),
    };
  }

  async getSnapshot(): Promise<VpnAdminSnapshot> {
    await this.withLock(() => this.refreshInternal(false));
    return this.buildSnapshot();
  }

  async refreshQr(): Promise<VpnAdminState> {
    return this.withLock(async () => {
      this.actionMessage = null;
      this.qrCache = null;
      const page = await this.cdp.refreshQrPage();
      if (page.kind === 'unreachable') {
        this.pushEvent('error', `刷新二维码失败：${page.error ?? '浏览器不可达'}`);
      }
      await this.refreshInternal(false);
      await this.persistIfNeeded(true);
      return this.state.state;
    });
  }

  async submitSms(code: string): Promise<VpnSmsSubmitResponse> {
    return this.withLock(async () => {
      this.actionMessage = null;
      const result = await this.cdp.submitSms(code);
      this.pushEvent(
        result.submitted ? 'info' : 'warn',
        result.submitted ? '已提交短信验证码' : `提交验证码失败：${result.message ?? '未知原因'}`,
      );
      if (result.submitted) {
        // 验证码通过后页面会跳转，等待隧道建立（最长约 6 秒）
        const deadline = Date.now() + 6000;
        let probeOk = false;
        while (Date.now() < deadline) {
          const probe = await this.probe.check(true);
          if (probe.ok) {
            probeOk = true;
            break;
          }
          await sleep(1000);
        }
        if (!probeOk) {
          this.actionMessage = result.message;
        }
      } else {
        this.actionMessage = result.message;
      }
      await this.refreshInternal(false);
      await this.persistIfNeeded(true);
      return {
        state: this.state.state,
        smsAttemptsLeft: null,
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

  @Cron('0 * * * * *')
  async tick(): Promise<void> {
    try {
      await this.withLock(() => this.refreshInternal(false));
    } catch (error) {
      this.logger.warn(`VPN 状态刷新失败：${describeError(error)}`);
    }
  }

  private async refreshInternal(forceProbe: boolean): Promise<void> {
    const previousState = this.state.state;
    const hadPreviousState = this.hasPreviousState;

    const probe = await this.probe.check(forceProbe);
    const page = await this.cdp.readPageInfo();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    let probeChanged = false;
    if (probe.checkedAt !== this.state.lastCheckAt) {
      probeChanged = true;
      this.state.lastCheckAt = probe.checkedAt;
      this.state.probeLatencyMs = probe.latencyMs;
      if (probe.ok) {
        this.state.lastSuccessAt = probe.checkedAt;
        this.state.consecutiveFailures = 0;
      } else {
        this.state.consecutiveFailures = Math.min(this.state.consecutiveFailures + 1, 999);
      }
    }

    let nextState: VpnAdminState;
    if (page.kind === 'qr_waiting' || page.kind === 'qr_expired' || page.kind === 'sms_waiting') {
      nextState = page.kind;
    } else if (probe.ok) {
      nextState = 'logged_in';
    } else if (this.state.consecutiveFailures >= FAILURE_THRESHOLD) {
      nextState = 'session_expired';
    } else if (previousState === 'logged_in') {
      nextState = 'logged_in';
    } else if (page.kind === 'unreachable') {
      nextState = 'browser_unavailable';
    } else {
      nextState = 'session_expired';
    }

    if (nextState === 'qr_waiting') {
      const needCapture =
        !this.qrCache || now - this.qrCache.capturedAt >= QR_CAPTURE_CACHE_MS;
      if (needCapture) {
        const shot = await this.cdp.captureQr();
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
        }
      }
    } else if (nextState === 'logged_in') {
      this.qrCache = null;
    }

    if (nextState === 'sms_waiting') {
      if (previousState !== 'sms_waiting' || !this.state.smsWaitingSince) {
        this.state.smsWaitingSince = nowIso;
      }
    } else {
      this.state.smsWaitingSince = null;
    }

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
      if (stateChanged) {
        this.handleTransitionAlerts(previousState, nextState);
      }
      this.evaluatePersistentAlerts(nextState, now);
    }

    await this.persistIfNeeded(stateChanged || probeChanged);
  }

  private levelForState(state: VpnAdminState): VpnAdminEventLevel {
    switch (state) {
      case 'logged_in':
        return 'info';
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

  private handleTransitionAlerts(previousState: VpnAdminState, nextState: VpnAdminState): void {
    if (previousState === 'session_expired' && nextState === 'logged_in') {
      this.dispatchAlert(
        'recovered',
        '[云上工时] VPN 已恢复',
        `时间：${formatMailTime()}\n事件：VPN 会话已恢复，工时站点探测通过\n延迟：${formatLatency(this.state.probeLatencyMs)}\n处理入口：${this.consoleUrl}`,
      );
      return;
    }
    if (nextState === 'session_expired') {
      this.dispatchAlert(
        'session_expired',
        '[云上工时] VPN 会话已失效，请重新登录',
        [
          `时间：${formatMailTime()}`,
          `事件：VPN 会话已失效（工时站点探测连续失败 ${this.state.consecutiveFailures} 次）`,
          `上次成功：${this.state.lastSuccessAt ?? '无记录'}`,
          `处理入口：${this.consoleUrl}`,
          `服务器验证：docker compose exec fuck-api sh -lc 'curl -sS -x http://fuck-atrust:8888 -o /dev/null -w "%{http_code}\\n" https://times.gzbdgc.com.cn:8099/'`,
        ].join('\n'),
      );
      return;
    }
    if (nextState === 'qr_expired') {
      this.dispatchAlert(
        'qr_expired',
        '[云上工时] VPN 登录二维码已失效',
        [
          `时间：${formatMailTime()}`,
          '事件：VPN 扫码登录的二维码已过期，需要重新获取',
          `处理入口：${this.consoleUrl}`,
          '处理方式：打开控制台点击「刷新二维码」，再用钉钉重新扫码',
        ].join('\n'),
      );
    }
  }

  private evaluatePersistentAlerts(nextState: VpnAdminState, now: number): void {
    if (nextState === 'session_expired') {
      this.dispatchAlert(
        'session_expired',
        '[云上工时] VPN 会话已失效，请重新登录',
        [
          `时间：${formatMailTime()}`,
          `事件：VPN 会话仍处于失效状态（探测连续失败 ${this.state.consecutiveFailures} 次）`,
          `上次成功：${this.state.lastSuccessAt ?? '无记录'}`,
          `处理入口：${this.consoleUrl}`,
        ].join('\n'),
      );
    } else if (nextState === 'qr_expired') {
      this.dispatchAlert(
        'qr_expired',
        '[云上工时] VPN 登录二维码已失效',
        [
          `时间：${formatMailTime()}`,
          '事件：VPN 登录二维码仍处于失效状态',
          `处理入口：${this.consoleUrl}`,
        ].join('\n'),
      );
    } else if (nextState === 'sms_waiting' && this.state.smsWaitingSince) {
      const waited = now - Date.parse(this.state.smsWaitingSince);
      if (waited >= this.smsTimeoutMs) {
        this.dispatchAlert(
          'sms_timeout',
          '[云上工时] VPN 短信验证未完成',
          [
            `时间：${formatMailTime()}`,
            '事件：VPN 登录等待短信验证码已超过 ' +
              `${Math.round(this.smsTimeoutMs / 60000)} 分钟仍未完成`,
            `处理入口：${this.consoleUrl}`,
            '处理方式：打开控制台输入新的验证码，或点击「重新扫码」',
          ].join('\n'),
        );
      }
    }
  }

  private dispatchAlert(kind: string, subject: string, text: string): void {
    const now = Date.now();
    if (
      this.state.lastAlertKind === kind &&
      this.state.lastAlertAt &&
      now - Date.parse(this.state.lastAlertAt) < this.alertCooldownMs
    ) {
      return;
    }
    this.state.lastAlertKind = kind;
    this.state.lastAlertAt = new Date(now).toISOString();
    const recipient = this.mailer.primaryRecipient ?? '未配置收件人';
    this.pushEvent('warn', `已触发邮件告警：${this.alertLabel(kind)}`);
    void this.mailer.send(subject, text).then((result) => {
      this.pushEvent(
        result.ok ? 'info' : 'error',
        result.ok ? `告警邮件已发送至 ${recipient}` : `告警邮件发送失败：${result.message}`,
      );
      void this.persistIfNeeded(true);
    });
  }

  private alertLabel(kind: string): string {
    switch (kind) {
      case 'session_expired':
        return '会话失效';
      case 'qr_expired':
        return '二维码过期';
      case 'sms_timeout':
        return '短信验证超时';
      case 'recovered':
        return '会话恢复';
      default:
        return kind;
    }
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
    const qrRelated = state === 'qr_waiting' || state === 'qr_expired';
    return {
      ...this.getStatus(),
      mailConfigured: this.mailer.isConfigured(),
      mailTo: this.mailer.primaryRecipient,
      qrImage: qrRelated ? (this.qrCache?.image ?? null) : null,
      qrVersion: qrRelated ? (this.qrCache?.version ?? null) : null,
      qrExpiresAt:
        state === 'qr_waiting' && this.qrCache
          ? new Date(this.qrCache.expiresAt).toISOString()
          : null,
      smsAttemptsLeft: null,
      message: this.actionMessage,
      events: this.state.events.slice(-8).reverse(),
    };
  }
}
