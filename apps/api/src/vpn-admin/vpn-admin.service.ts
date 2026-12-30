import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { getVpnDriver } from '../common/times-proxy';
import { isAdminTokenConfigured } from './admin-auth.guard';
import { VpnAdminStore, DEFAULT_VPN_ADMIN_STATE } from './vpn-admin.store';
import { VpnCdpService, type CdpPageInfo } from './vpn-cdp.service';
import { VpnProbeService, type VpnProbeResult } from './vpn-probe.service';
import { VpnProtocolService, isVpnProtocolDriver, type VpnProtocolSessionInfo } from './vpn-protocol.service';
import { VpnMailerService } from './vpn-mailer.service';
import type {
  VpnAdminEventLevel,
  VpnAdminFailureKind,
  VpnAdminPersistedState,
  VpnAdminSnapshot,
  VpnAdminState,
  VpnAdminStatus,
  VpnAlertKind,
  VpnMailSendResult,
  VpnSmsSubmitResponse,
} from './vpn-admin.types';

const MAX_EVENTS = 30;
const QR_CAPTURE_CACHE_MS = 4000;
const SNAPSHOT_MIN_INTERVAL_MS = 1500;
const PERSIST_THROTTLE_MS = 30000;
const ALERT_FAIL_RETRY_MS = 5 * 60_000;
export const VPN_MONITOR_INTERVAL_MS = 10 * 60_000;
const PROBE_STALE_MS = 2 * VPN_MONITOR_INTERVAL_MS;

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

function getProbeRetryDelayMs(): number {
  const value = Number(process.env.VPN_PROBE_RETRY_SECONDS ?? 30);
  return (Number.isFinite(value) && value > 0 ? value : 30) * 1000;
}

export function classifyProbeFailure(probe: Pick<VpnProbeResult, 'statusCode' | 'error' | 'errorCode'>): VpnAdminFailureKind {
  if (
    (probe.errorCode !== undefined && probe.errorCode.startsWith('E')) ||
    probe.statusCode === 408 ||
    probe.statusCode === 429 ||
    (probe.statusCode !== null && probe.statusCode >= 500) ||
    /timeout|timed out|socket hang up|econnreset|network socket disconnected/i.test(probe.error ?? '')
  ) {
    return 'connection';
  }
  return probe.statusCode === 401 ||
    probe.statusCode === 403 ||
    (probe.statusCode !== null && probe.statusCode >= 300 && probe.statusCode < 400)
    ? 'invalid_sid'
    : 'connection';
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
  private unsubscribeSidInvalid: (() => void) | null = null;
  private monitorInterval: NodeJS.Timeout | null = null;
  private probeRetry: { timer: NodeJS.Timeout; result: VpnProbeResult } | null = null;
  private stopped = false;
  private lastProbeGeneration: number | null = null;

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
    if (isVpnProtocolDriver()) {
      this.unsubscribeSidInvalid = this.protocol.onTunnelSidInvalid(() => {
        void this.handleConfirmedInvalidSid().catch((error) =>
          this.logger.warn(`VPN 会话失效告警处理失败：${describeError(error)}`),
        );
      });
    }
    this.logger.log(
      isVpnProtocolDriver()
        ? `VPN 管理台已初始化（纯协议 zju-connect 模式，邮件${this.mailer.isConfigured() ? '已配置' : '未配置'}）`
        : `VPN 管理台已初始化（CDP ${this.cdp.isEnabled() ? '已配置' : '未配置'}，邮件${this.mailer.isConfigured() ? '已配置' : '未配置'}）`,
    );
    this.monitorInterval = setInterval(() => void this.tick(), VPN_MONITOR_INTERVAL_MS);
    this.monitorInterval.unref();
    if (isVpnProtocolDriver() && this.protocol.hasSavedClientData()) {
      if (this.protocol.isTunnelSidInvalid()) {
        await this.handleConfirmedInvalidSid();
      } else {
        this.later(8000, () => void this.tick());
      }
    } else {
      void this.tick();
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
    }
    this.cancelProbeRetry();
    this.unsubscribeSidInvalid?.();
    this.unsubscribeSidInvalid = null;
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
    const checkedAt = Date.parse(this.state.lastCheckAt ?? '');
    const probeStale = !Number.isFinite(checkedAt) || Date.now() - checkedAt >= PROBE_STALE_MS;
    return {
      state: probeStale && this.state.state === 'logged_in' ? 'browser_unavailable' : this.state.state,
      lastCheckAt: this.state.lastCheckAt,
      probeStale,
      lastSuccessAt: this.state.lastSuccessAt,
      probeLatencyMs: this.state.probeLatencyMs,
      consecutiveFailures: this.state.consecutiveFailures,
      lastFailureKind: this.state.lastFailureKind ?? null,
      lastFailureDetail: this.state.lastFailureDetail ?? null,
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
      this.cancelProbeRetry();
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
      this.cancelProbeRetry();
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
      this.cancelProbeRetry();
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

  async tick(): Promise<void> {
    try {
      await this.refreshShared(false);
    } catch (error) {
      this.logger.warn(`VPN 状态刷新失败：${describeError(error)}`);
    }
  }

  private refreshShared(forceProbe: boolean): Promise<void> {
    return this.startRefresh(() => this.runRefresh(forceProbe));
  }

  private startRefresh(run: () => Promise<void>): Promise<void> {
    if (this.refreshInflight) {
      return this.refreshInflight;
    }
    const flight = run().finally(() => {
      if (this.refreshInflight === flight) {
        this.refreshInflight = null;
        this.lastRefreshFinishedAt = Date.now();
      }
    });
    this.refreshInflight = flight;
    return flight;
  }

  private cancelProbeRetry(): void {
    if (!this.probeRetry) {
      return;
    }
    clearTimeout(this.probeRetry.timer);
    this.timers.delete(this.probeRetry.timer);
    this.probeRetry = null;
  }

  private scheduleProbeRetry(probe: VpnProbeResult): void {
    if (this.stopped || this.probeRetry) {
      return;
    }
    const delayMs = getProbeRetryDelayMs();
    this.logger.warn(`VPN 探针失败，${Math.round(delayMs / 1000)} 秒后复查一次`);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const pending = this.probeRetry;
      if (pending?.timer !== timer || this.stopped) {
        return;
      }
      void this.retryProbeOnce(pending).catch((error) =>
        this.logger.warn(`VPN 探针复查失败：${describeError(error)}`),
      );
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
    this.probeRetry = { timer, result: probe };
  }

  private async retryProbeOnce(pending: { timer: NodeJS.Timeout; result: VpnProbeResult }): Promise<void> {
    if (this.refreshInflight) {
      await this.refreshInflight;
    }
    if (this.stopped || this.probeRetry !== pending) {
      return;
    }
    this.probeRetry = null;
    if (
      isVpnProtocolDriver() &&
      this.lastProbeGeneration !== null &&
      (this.protocol.getTunnelGeneration?.() ?? 0) !== this.lastProbeGeneration
    ) {
      return;
    }
    await this.startRefresh(() => this.runProbeRetry(pending.result));
  }

  private async runProbeRetry(failedProbe: VpnProbeResult): Promise<void> {
    if (this.stopped) {
      return;
    }
    const probe = await this.probe.check(true);
    if (this.stopped) {
      return;
    }
    await this.refreshAfterProbe(probe, probe.ok ? undefined : failedProbe);
  }

  private async runRefresh(forceProbe: boolean): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (isVpnProtocolDriver()) {
      this.lastProbeGeneration = this.protocol.getTunnelGeneration?.() ?? 0;
    }
    const probe = await this.probe.check(forceProbe);
    if (this.stopped) {
      return;
    }
    await this.refreshAfterProbe(probe, undefined);
  }

  private async refreshAfterProbe(probe: VpnProbeResult, failedProbe?: VpnProbeResult): Promise<void> {
    const epochAtStart = this.actionEpoch;
    const previousState = this.state.state;
    const hadPreviousState = this.hasPreviousState;
    const protocolMode = isVpnProtocolDriver();

    if (!protocolMode) {
      const page = await this.cdp.readPageInfo();
      await this.runCdpRefresh(
        probe,
        page,
        epochAtStart,
        previousState,
        hadPreviousState,
        failedProbe,
      );
      return;
    }

    if (!probe.ok) {
      const infoBefore = this.protocol.getSessionInfo();
      if (infoBefore.kind === 'idle' && !this.protocol.hasSavedClientData()) {
        await this.protocol.ensureInitialQr();
      }
    }

    const info = this.protocol.getSessionInfo();
    await this.runProtocolRefresh(
      probe,
      info,
      previousState,
      hadPreviousState,
      this.isTunnelRejected(info),
      failedProbe,
    );
  }

  private isTunnelRejected(info: Pick<VpnProtocolSessionInfo, 'tunnelSidInvalid'>): boolean {
    return Boolean(
      (typeof this.protocol.isTunnelSidInvalid === 'function' && this.protocol.isTunnelSidInvalid()) ||
        info.tunnelSidInvalid === true,
    );
  }

  private classifyProbeFailure(probe: VpnProbeResult): VpnAdminFailureKind {
    return classifyProbeFailure(probe);
  }

  private async runProtocolRefresh(
    probe: VpnProbeResult,
    info: VpnProtocolSessionInfo,
    previousState: VpnAdminState,
    hadPreviousState: boolean,
    sidInvalid: boolean,
    failedProbe?: VpnProbeResult,
  ): Promise<void> {
    const confirmedSidInvalid = sidInvalid === true;
    const probeOk = probe.ok && !confirmedSidInvalid;
    const effectiveProbe: VpnProbeResult = probeOk === probe.ok ? probe : { ...probe, ok: false };
    if (probeOk) {
      this.cancelProbeRetry();
    }
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const probeChanged = this.applyProbeResult(effectiveProbe);
    const classification = probeOk ? undefined : this.classifyProbeFailure(probe);
    const rawFailureKind: VpnAdminFailureKind | undefined = probeOk
      ? undefined
      : confirmedSidInvalid || classification === 'invalid_sid'
        ? 'invalid_sid'
        : 'connection';
    let nextState: VpnAdminState;
    if (probeOk) {
      nextState = 'logged_in';
    } else if (info.kind === 'sms_waiting') {
      nextState = 'sms_waiting';
    } else if (info.kind === 'qr_waiting' || info.kind === 'qr_scanned') {
      nextState = 'qr_waiting';
    } else if (rawFailureKind === 'invalid_sid') {
      nextState = 'session_expired';
    } else if (previousState === 'session_expired' && hadPreviousState) {
      nextState = 'session_expired';
    } else if (failedProbe || previousState !== 'logged_in') {
      nextState = 'browser_unavailable';
    } else {
      // 首次普通探测失败先保留当前状态，约 30 秒复查后再定性
      nextState = 'logged_in';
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

    const failureKind =
      rawFailureKind && nextState !== 'qr_waiting' && nextState !== 'sms_waiting'
        ? rawFailureKind
        : undefined;
    const shouldRetry = this.shouldRetryConnectionFailure(
      probeOk,
      rawFailureKind,
      failedProbe,
      previousState,
      nextState,
    );
    await this.finishRefresh({
      probe: effectiveProbe,
      probeChanged,
      previousState,
      nextState,
      hadPreviousState,
      now,
      nowIso,
      failureKind,
      failureDetail: confirmedSidInvalid ? 'zju-connect 当前隧道 SID 已被拒绝' : undefined,
      suppressConnectionAlert: shouldRetry,
      page: { error: info.message ?? undefined },
    });
    if (shouldRetry) {
      this.scheduleProbeRetry(probe);
    }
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
    probe: VpnProbeResult,
    page: CdpPageInfo,
    epochAtStart: number,
    previousState: VpnAdminState,
    hadPreviousState: boolean,
    failedProbe?: VpnProbeResult,
  ): Promise<void> {
    if (probe.ok) {
      this.cancelProbeRetry();
    }
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const probeChanged = this.applyProbeResult(probe);
    const classification = probe.ok ? undefined : this.classifyProbeFailure(probe);
    const rawFailureKind: VpnAdminFailureKind | undefined = probe.ok
      ? undefined
      : classification === 'invalid_sid'
        ? 'invalid_sid'
        : 'connection';

    let nextState: VpnAdminState;
    if (probe.ok) {
      // 隧道实测正常优先判 logged_in，避免残留旧登录页标签掩盖健康会话
      nextState = page.kind === 'unreachable' ? 'browser_unavailable' : 'logged_in';
    } else if (page.kind === 'qr_waiting' || page.kind === 'qr_expired' || page.kind === 'sms_waiting') {
      nextState = page.kind;
    } else if (rawFailureKind === 'invalid_sid' || (previousState === 'session_expired' && hadPreviousState)) {
      nextState = 'session_expired';
    } else if (page.kind === 'unreachable') {
      nextState = 'browser_unavailable';
    } else if (failedProbe || previousState !== 'logged_in') {
      nextState = 'browser_unavailable';
    } else {
      // 首次普通探测失败先保留当前状态，约 30 秒复查后再定性
      nextState = 'logged_in';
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

    const failureKind =
      rawFailureKind &&
      nextState !== 'qr_waiting' &&
      nextState !== 'qr_expired' &&
      nextState !== 'sms_waiting'
        ? rawFailureKind
        : undefined;
    const shouldRetry = this.shouldRetryConnectionFailure(
      probe.ok,
      rawFailureKind,
      failedProbe,
      previousState,
      nextState,
    );
    await this.finishRefresh({
      probe,
      probeChanged,
      previousState,
      nextState,
      hadPreviousState,
      now,
      nowIso,
      failureKind,
      suppressConnectionAlert: shouldRetry,
      page,
    });
    if (shouldRetry) {
      this.scheduleProbeRetry(probe);
    }
  }

  private shouldRetryConnectionFailure(
    probeOk: boolean,
    rawFailureKind: VpnAdminFailureKind | undefined,
    failedProbe: VpnProbeResult | undefined,
    previousState: VpnAdminState,
    nextState: VpnAdminState,
  ): boolean {
    return (
      !probeOk &&
      !failedProbe &&
      rawFailureKind === 'connection' &&
      (nextState === 'logged_in' ||
        (nextState === 'browser_unavailable' && previousState !== 'browser_unavailable'))
    );
  }

  private async finishRefresh(context: {
    probe: VpnProbeResult;
    probeChanged: boolean;
    previousState: VpnAdminState;
    nextState: VpnAdminState;
    hadPreviousState: boolean;
    now: number;
    nowIso: string;
    failureKind?: VpnAdminFailureKind;
    failureDetail?: string;
    suppressConnectionAlert?: boolean;
    page: { error?: string };
  }): Promise<void> {
    const {
      probe,
      probeChanged,
      previousState,
      nextState,
      hadPreviousState,
      now,
      nowIso,
      failureKind,
      failureDetail,
      suppressConnectionAlert,
      page,
    } = context;
    this.updateSmsTimer(nextState, previousState, nowIso);
    if (probe.ok) {
      this.state.lastFailureKind = null;
      this.state.lastFailureDetail = null;
    } else if (failureKind) {
      this.state.lastFailureKind = failureKind;
      this.state.lastFailureDetail = (
        failureDetail ??
        probe.error ??
        `HTTP ${probe.statusCode ?? 'unknown'}`
      ).slice(0, 300);
    }

    const stateChanged = nextState !== previousState;
    if (stateChanged) {
      this.state.state = nextState;
      this.pushEvent(
        this.levelForState(nextState),
        this.describeTransition(previousState, nextState, probe, page, failureKind),
      );
    }

    this.hasPreviousState = true;
    if (hadPreviousState) {
      await this.evaluateAlerts(
        previousState,
        nextState,
        stateChanged,
        now,
        failureKind,
        suppressConnectionAlert,
      );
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
    failureKind?: VpnAdminFailureKind,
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
        return previousState === 'session_expired' || previousState === 'browser_unavailable'
          ? `VPN 会话已恢复 · 探测通过 · ${formatLatency(probe.latencyMs)}`
          : `探测通过 · HTTP ${probe.statusCode ?? 200} · ${formatLatency(probe.latencyMs)}`;
      case 'session_expired':
        return failureKind === 'invalid_sid'
          ? 'VPN 会话已失效：当前隧道 SID 已确认无效，请重新登录'
          : `VPN 会话失效：探测失败（${this.state.lastFailureDetail ?? '未知原因'}）`;
      case 'browser_unavailable': {
        const detail = page.error ? `：${page.error.slice(0, 120)}` : '';
        if (isVpnProtocolDriver()) {
          const failureDetail = this.state.lastFailureDetail ? `：${this.state.lastFailureDetail}` : '';
          return failureKind === 'connection'
            ? `VPN 连接异常${failureDetail}`
            : `VPN 隧道未就绪${detail}`;
        }
        return `无法连接 aTrust 浏览器${detail}`;
      }
      default:
        return '';
    }
  }

  private async evaluateAlerts(
    previousState: VpnAdminState,
    nextState: VpnAdminState,
    stateChanged: boolean,
    now: number,
    failureKind?: VpnAdminFailureKind,
    suppressConnectionAlert = false,
  ): Promise<void> {
    if (
      (previousState === 'session_expired' || previousState === 'browser_unavailable') &&
      nextState === 'logged_in'
    ) {
      await this.triggerAlert(
        'recovered',
        '[云上工时] VPN 已恢复',
        `时间：${formatMailTime()}\n事件：VPN 会话已恢复，工时站点探测通过\n延迟：${formatLatency(this.state.probeLatencyMs)}\n处理入口：${this.consoleUrl}`,
      );
    }

    if (nextState === 'session_expired' && failureKind === 'invalid_sid') {
      await this.triggerAlert(
        'session_expired',
        '[云上工时] VPN 会话已失效，请重新登录',
        [
          `时间：${formatMailTime()}`,
          `事件：VPN 会话已失效（${this.state.lastFailureDetail ?? '当前隧道 SID 已确认无效'}）`,
          `上次成功：${this.state.lastSuccessAt ?? '无记录'}`,
          `处理入口：${this.consoleUrl}`,
          `服务器验证：curl -sS -x ${process.env.VPN_PROBE_PROXY || 'http://127.0.0.1:10881'} -o /dev/null -w "%{http_code}\\n" https://times.gzbdgc.com.cn:8099/（在 fuck-api 容器内执行）`,
        ].join('\n'),
      );
    }

    if (nextState === 'browser_unavailable' && failureKind === 'connection' && !suppressConnectionAlert) {
      await this.triggerAlert(
        'connection_error',
        '[云上工时] VPN 连接异常，请检查隧道与网络',
        [
          `时间：${formatMailTime()}`,
          `事件：工时站点探测失败，约 ${Math.round(getProbeRetryDelayMs() / 1000)} 秒后复查仍失败`,
          `原因：${this.state.lastFailureDetail ?? '未知网络错误'}`,
          `上次成功：${this.state.lastSuccessAt ?? '无记录'}`,
          `处理入口：${this.consoleUrl}`,
          '处理方式：检查 fuck-api 容器中的 zju-connect 进程、门户连通性和网络；若稍后恢复会自动发送恢复通知',
        ].join('\n'),
      );
    }

    if (nextState === 'qr_expired') {
      await this.triggerAlert(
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
        await this.triggerAlert(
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

  private async triggerAlert(kind: VpnAlertKind, subject: string, text: string): Promise<void> {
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
    try {
      const result = await this.mailer.send(subject, text);
      if (result.ok) {
        const sentAt = Date.now();
        const sentIso = new Date(sentAt).toISOString();
        this.state.alertCooldowns[kind] = sentIso;
        this.state.lastAlertAt = sentIso;
        this.state.lastAlertError = null;
        this.pushEvent('info', `告警邮件已发送至 ${this.mailer.primaryRecipient ?? ''}`);
      } else {
        this.alertRetryAfter[kind] = Date.now() + ALERT_FAIL_RETRY_MS;
        this.state.lastAlertError = result.message;
        this.pushEvent('error', `告警邮件发送失败：${result.message}`);
      }
      await this.persistIfNeeded(true);
    } catch (error) {
      this.alertRetryAfter[kind] = Date.now() + ALERT_FAIL_RETRY_MS;
      this.state.lastAlertError = describeError(error);
      this.pushEvent('error', `告警邮件异常：${describeError(error)}`);
      await this.persistIfNeeded(true);
    } finally {
      this.pendingAlerts.delete(kind);
    }
  }

  private alertLabel(kind: VpnAlertKind): string {
    const labels: Record<VpnAlertKind, string> = {
      session_expired: '会话失效',
      connection_error: '连接异常',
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

  private async handleConfirmedInvalidSid(): Promise<void> {
    if (!isVpnProtocolDriver()) {
      return;
    }
    const previousState = this.state.state;
    if (previousState !== 'logged_in' && previousState !== 'browser_unavailable' && previousState !== 'session_expired') {
      return;
    }
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const stateChanged = previousState !== 'session_expired';
    this.state.lastCheckAt = nowIso;
    this.state.lastFailureKind = 'invalid_sid';
    this.state.lastFailureDetail = 'zju-connect 当前隧道 SID 已被拒绝';
    this.cancelProbeRetry();
    if (stateChanged) {
      this.state.state = 'session_expired';
      this.pushEvent('error', 'VPN 会话已失效：当前隧道 SID 已确认无效，请重新登录');
    }
    this.hasPreviousState = true;
    await this.evaluateAlerts(previousState, 'session_expired', stateChanged, now, 'invalid_sid');
    await this.persistIfNeeded(true);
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
    const status = this.getStatus();
    const state = status.state;
    const smsExpiresAt =
      state === 'sms_waiting' && this.state.smsWaitingSince
        ? new Date(Date.parse(this.state.smsWaitingSince) + this.smsTimeoutMs).toISOString()
        : null;
    return {
      ...status,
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
