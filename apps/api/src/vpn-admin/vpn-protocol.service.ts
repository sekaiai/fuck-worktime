import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { spawn, ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import type { IncomingHttpHeaders } from 'http';
import * as net from 'net';
import * as path from 'path';
import * as QRCode from 'qrcode';

import { getVpnDriver } from '../common/times-proxy';

export type VpnProtocolFlowKind =
  | 'idle'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'sms_waiting'
  | 'logged_in'
  | 'error';

export interface VpnProtocolSessionInfo {
  kind: VpnProtocolFlowKind;
  qrImage: string | null;
  qrVersion: string | null;
  qrCreatedAt: number | null;
  qrExpiresAt: number | null;
  phoneHint: string | null;
  message: string | null;
  tunnelPid: number | null;
  tunnelRunning: boolean;
  tunnelSidInvalid: boolean;
}

export interface VpnProtocolSmsResult {
  ok: boolean;
  message: string | null;
  smsAttemptsLeft: number | null;
}

interface StoredCookie {
  hostKey: string;
  name: string;
  value: string;
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface NextServiceItem {
  authType?: string;
  authId?: string;
}

const DEFAULT_PORTAL_ORIGIN = 'https://117.187.5.139:44431';
const UA_BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SDP_SIGN_SALT = '3uW5IEy8KwDaOMK8uw1TmNr50U3aK1Qdu8b6vopXxGstzan3AJXxVNR6piuKi5Nq';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 8;
const QR_POLL_INTERVAL_MS = 1_800;
const QR_AUTO_REFRESH_MS = 105_000;
const SMS_RESEND_MIN_INTERVAL_MS = 55_000;
const MAX_AUTH_CHAIN_STEPS = 8;
const SID_REJECTION = /(?:\b(?:invalid|expired)\s+sid\b|\bsid\s+(?:is\s+)?(?:invalid|expired)\b|(?:Login error|VPN client setup error): login method is nil, but user is not logged in\s*$)/i;

export function isTunnelSidRejection(line: string): boolean {
  return SID_REJECTION.test(line);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isVpnProtocolDriver(): boolean {
  return getVpnDriver() === 'protocol';
}

export function computeSignKey(
  anti?: { devicePubKeyMod?: string; devicePubKeyExp?: string; challenge?: string } | null,
): Buffer | null {
  if (!anti || !anti.devicePubKeyMod) {
    return null;
  }
  const first = crypto
    .createHash('sha256')
    .update(anti.devicePubKeyMod + (anti.devicePubKeyExp || '') + SDP_SIGN_SALT)
    .digest();
  const second = crypto
    .createHash('sha256')
    .update(first.toString('hex').toUpperCase() + (anti.challenge || ''))
    .digest();
  const out = Buffer.alloc(first.length);
  for (let i = 0; i < first.length; i++) {
    out[i] = first[i] ^ second[i];
  }
  return out;
}

export function hmacSignHex(key: Buffer, message: Buffer): string {
  return crypto.createHmac('sha256', key).update(message).digest('hex').toUpperCase();
}

export function buildSortedQuery(obj: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(obj).sort()) {
    params.set(key, String(obj[key]));
  }
  return params.toString();
}

export function resolveAuthStep(
  nextService: string | undefined,
  list: NextServiceItem[] | undefined,
): { service: string; authId: string } {
  const arr = Array.isArray(list) ? list : [];
  const selected = arr.find((x) => x.authType === nextService) || arr[0];
  let service = nextService || '';
  const authId = selected?.authId || '';
  if (!service && selected?.authType) {
    service = selected.authType;
  }
  if (service === 'auth/sendSms') {
    service = 'auth/sms';
  }
  if (!service && authId) {
    service = 'auth/sms';
  }
  return { service, authId };
}

export function parseSmsAttemptsLeft(message: string | undefined | null): number | null {
  if (!message) {
    return null;
  }
  const m = /(\d+)\s+attempts?\s+left/i.exec(message);
  return m ? Number(m[1]) : null;
}

@Injectable()
export class VpnProtocolService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VpnProtocolService.name);
  private readonly jar = new Map<string, StoredCookie>();
  private csrfToken = '';
  private signKey: Buffer | null = null;
  private ticket = '';
  private smsAuthId = '';
  private smsWithAuthId = false;
  private deviceId = '';
  private macAddresses: string[] = [];
  private identityLoaded = false;

  private kind: VpnProtocolFlowKind = 'idle';
  private qrImage: string | null = null;
  private qrVersionNum = 0;
  private qrCreatedAt: number | null = null;
  private gotoUrl = '';
  private qrToken = '';
  private appId = '';
  private phoneHint: string | null = null;
  private message: string | null = null;
  private lastSmsSentAt = 0;
  private flowBusy = false;
  private lastAutoQrAt = 0;

  private pollTimer: NodeJS.Timeout | null = null;
  private tunnelProc: ChildProcess | null = null;
  private tunnelGeneration = 0;
  private tunnelSidInvalid = false;
  private readonly sidInvalidListeners = new Set<() => void>();
  private tunnelRestartAttempts = 0;
  private tunnelRestartTimer: NodeJS.Timeout | null = null;

  async onModuleInit(): Promise<void> {
    if (!isVpnProtocolDriver()) {
      return;
    }
    await this.ensureIdentity();
    if (this.hasSavedClientData()) {
      this.startTunnelFromSavedData();
    }
  }

  onModuleDestroy(): void {
    this.stopQrTimer();
    if (this.tunnelRestartTimer) {
      clearTimeout(this.tunnelRestartTimer);
      this.tunnelRestartTimer = null;
    }
    this.tunnelGeneration += 1;
    this.stopTunnelProcess(this.tunnelProc);
    this.tunnelProc = null;
    this.sidInvalidListeners.clear();
  }

  get dataDir(): string {
    return path.resolve(__dirname, '..', '..', 'data', 'vpn-admin');
  }

  get clientDataPath(): string {
    return path.join(this.dataDir, 'client-data.json');
  }

  private get identityPath(): string {
    return path.join(this.dataDir, 'protocol-device.json');
  }

  get portalOrigin(): string {
    const explicit = (process.env.VPN_PROTOCOL_PORTAL_ORIGIN ?? '').trim();
    const raw = explicit || (process.env.VPN_PORTAL_URL ?? '').trim() || DEFAULT_PORTAL_ORIGIN;
    try {
      return new URL(raw).origin;
    } catch {
      return DEFAULT_PORTAL_ORIGIN;
    }
  }

  get portalHostKey(): string {
    const u = new URL(this.portalOrigin);
    return u.hostname + (u.port && u.port !== '443' ? ':' + u.port : '');
  }

  get httpBind(): string {
    return (process.env.VPN_PROTOCOL_HTTP_BIND ?? '').trim() || '127.0.0.1:10881';
  }

  get socksBind(): string {
    return (process.env.VPN_PROTOCOL_SOCKS_BIND ?? '').trim() || '127.0.0.1:11081';
  }

  get qrTtlMs(): number {
    const value = Number(process.env.VPN_QR_TTL_SECONDS ?? 120);
    return (Number.isFinite(value) && value > 0 ? value : 120) * 1000;
  }

  resolveBinaryPath(): string {
    const explicit = (process.env.ZJU_CONNECT_BIN ?? '').trim();
    if (explicit) {
      return explicit;
    }
    const candidates = [
      path.resolve('bin', 'zju-connect'),
      path.resolve(__dirname, '..', '..', 'bin', 'zju-connect'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return 'zju-connect';
  }

  hasSavedClientData(): boolean {
    try {
      return fs.existsSync(this.clientDataPath);
    } catch {
      return false;
    }
  }

  isTunnelRunning(): boolean {
    return this.tunnelProc !== null && this.tunnelProc.exitCode === null && !this.tunnelProc.killed;
  }

  getTunnelGeneration(): number {
    return this.tunnelGeneration;
  }

  isTunnelSidInvalid(): boolean {
    return this.tunnelSidInvalid;
  }

  onTunnelSidInvalid(listener: () => void): () => void {
    this.sidInvalidListeners.add(listener);
    return () => this.sidInvalidListeners.delete(listener);
  }

  getSessionInfo(): VpnProtocolSessionInfo {
    return {
      kind: this.kind,
      qrImage: this.kind === 'qr_waiting' || this.kind === 'qr_scanned' ? this.qrImage : null,
      qrVersion:
        this.kind === 'qr_waiting' || this.kind === 'qr_scanned'
          ? String(this.qrVersionNum)
          : null,
      qrCreatedAt: this.qrCreatedAt,
      qrExpiresAt: this.qrCreatedAt !== null ? this.qrCreatedAt + this.qrTtlMs : null,
      phoneHint: this.phoneHint,
      message: this.message,
      tunnelPid: this.isTunnelRunning() ? (this.tunnelProc?.pid ?? null) : null,
      tunnelRunning: this.isTunnelRunning(),
      tunnelSidInvalid: this.tunnelSidInvalid,
    };
  }

  /** 首次无可用凭证时由管理台调用，避免频繁调 authConfig（每次 authConfig 都会重置门户 sid） */
  async ensureInitialQr(): Promise<void> {
    if (this.kind !== 'idle' && this.kind !== 'error') {
      return;
    }
    if (Date.now() - this.lastAutoQrAt < 30_000) {
      return;
    }
    this.lastAutoQrAt = Date.now();
    try {
      await this.refreshQr();
    } catch (error) {
      this.logger.warn(`自动初始化钉钉二维码失败：${describeError(error)}`);
    }
  }

  async refreshQr(): Promise<void> {
    if (this.flowBusy) {
      throw new Error('登录操作进行中，请稍后再试');
    }
    this.flowBusy = true;
    try {
      await this.doRefreshQr();
    } finally {
      this.flowBusy = false;
    }
  }

  private async doRefreshQr(): Promise<void> {
    try {
      await this.ensureIdentity();
      this.stopQrTimer();
      this.ticket = '';
      this.smsAuthId = '';
      this.smsWithAuthId = false;
      this.phoneHint = null;
      this.message = null;

      // 注意：authConfig 必须在每次刷码只调一次，扫码后严禁再调（会重置门户 sid）
      const ac = await this.rawGet(
        `${this.portalOrigin}/passport/v1/public/authConfig?${this.baseQuery('&needTicket=1')}`,
      );
      const acj = this.parseJson(ac.body, '获取门户认证配置失败');
      this.absorbTokenAndKey(acj.data);
      const list = acj.data?.authServerInfoList;
      const item = Array.isArray(list)
        ? list.find((x: { loginDomain?: string }) => x.loginDomain === 'dingtalk')
        : undefined;
      if (!item?.dingTalkQrcodeConf) {
        throw new Error('门户未返回钉钉扫码配置（dingTalkQrcodeConf）');
      }
      const conf = item.dingTalkQrcodeConf;
      const gotoUrl =
        `${conf.require_url}?appid=${conf.appid}&response_type=${conf.response_type}` +
        `&scope=${conf.scope}&state=${conf.state}&redirect_uri=${encodeURIComponent(conf.redirect_uri)}`;
      const appId = String(conf.appid);
      const gen = await this.rawRequest(
        `https://login.dingtalk.com/user/qrcode/generate?bizScene=http_third_party&sceneId=${encodeURIComponent(appId)}`,
        {
          headers: { Referer: 'https://login.dingtalk.com/login/qrcode.htm' },
        },
      );
      const genData = this.parseJson(gen.body, '钉钉二维码生成失败');
      if (!genData.success || !genData.result) {
        throw new Error(`钉钉二维码生成失败：${gen.body.slice(0, 160)}`);
      }
      const qrToken = String(genData.result);
      const redirectUriParam = new URL(gotoUrl).searchParams.get('redirect_uri') || '';
      const qrText =
        `https://oapi.dingtalk.com/connect/qrcommit?showmenu=false&code=${encodeURIComponent(qrToken)}` +
        `&appid=${encodeURIComponent(appId)}&redirect_uri=${encodeURIComponent(redirectUriParam)}`;
      const qrImage = await QRCode.toDataURL(qrText, { width: 300, margin: 1 });

      this.gotoUrl = gotoUrl;
      this.qrToken = qrToken;
      this.appId = appId;
      this.qrImage = qrImage;
      this.qrVersionNum += 1;
      this.qrCreatedAt = Date.now();
      this.kind = 'qr_waiting';
      this.message = '请使用钉钉 App 扫码并在手机上确认';
      this.startQrTimer();
      this.logger.log(`已生成钉钉登录二维码 (version=${this.qrVersionNum})`);
    } catch (error) {
      this.kind = 'error';
      this.qrImage = null;
      this.qrCreatedAt = null;
      this.message = `刷新二维码失败：${describeError(error)}`;
      throw error;
    }
  }

  async resendSms(): Promise<VpnProtocolSmsResult> {
    if (this.kind !== 'sms_waiting') {
      return { ok: false, message: '当前不在短信验证阶段，请先扫码', smsAttemptsLeft: null };
    }
    const remaining = this.smsResendWaitSeconds();
    if (remaining > 0) {
      return { ok: false, message: `发送太频繁，请 ${remaining} 秒后再试`, smsAttemptsLeft: null };
    }
    const sent = await this.sendSmsInternal();
    return {
      ok: sent.ok,
      message: sent.message,
      smsAttemptsLeft: null,
    };
  }

  async submitSms(code: string): Promise<VpnProtocolSmsResult> {
    if (this.kind !== 'sms_waiting') {
      return { ok: false, message: '当前不在短信验证阶段，请先扫码确认', smsAttemptsLeft: null };
    }
    if (this.flowBusy) {
      return { ok: false, message: '正在处理上一次请求，请稍后再试', smsAttemptsLeft: null };
    }
    this.flowBusy = true;
    try {
      const extra: Record<string, string> = { action: 'checkcode' };
      if (this.smsWithAuthId) {
        extra.authId = this.smsAuthId;
      }
      const opts: { method: string; extraQuery: Record<string, string>; bodyObj?: Record<string, unknown>; formObj?: Record<string, string> } = {
        method: 'POST',
        extraQuery: extra,
      };
      if (this.smsWithAuthId) {
        opts.bodyObj = {
          isPrevEffect: false,
          code,
          skipSecondaryAuth: '0',
          taskId: '',
          authId: this.smsAuthId,
        };
      } else {
        opts.formObj = { code, skipSecondaryAuth: '0' };
      }
      const j = await this.signedPortalRequest('/passport/v1/auth/sms', opts);
      this.logger.log(`短信校验返回 code=${j.code} message=${j.message ?? ''}`);
      if (j.code === 0) {
        const data = j.data || {};
        const nextService = data.nextService || '';
        const nextList = Array.isArray(data.nextServiceList) ? data.nextServiceList : [];
        if (data.onlineInfo?.isOnline === true || (!nextService && nextList.length === 0)) {
          await this.onPortalLoggedIn();
          await this.waitForProxyPort(10_000);
          return { ok: true, message: '短信验证成功，VPN 隧道已启动', smsAttemptsLeft: null };
        }
        const chain = await this.runAuthChain(nextService, nextList, false);
        if (chain.ok && !chain.needSms) {
          await this.waitForProxyPort(10_000);
          return { ok: true, message: '短信验证成功，VPN 隧道已启动', smsAttemptsLeft: null };
        }
        return {
          ok: false,
          message: chain.message || (this.kind === 'sms_waiting' ? '仍需短信验证' : this.message),
          smsAttemptsLeft: null,
        };
      }
      const msg = j.message || `验证码校验失败 (code=${j.code})`;
      this.message = msg;
      return { ok: false, message: msg, smsAttemptsLeft: parseSmsAttemptsLeft(msg) };
    } catch (error) {
      const msg = describeError(error);
      this.message = `提交短信异常：${msg}`;
      return { ok: false, message: this.message, smsAttemptsLeft: null };
    } finally {
      this.flowBusy = false;
    }
  }

  private smsResendWaitSeconds(): number {
    const elapsed = Date.now() - this.lastSmsSentAt;
    if (elapsed >= SMS_RESEND_MIN_INTERVAL_MS) {
      return 0;
    }
    return Math.ceil((SMS_RESEND_MIN_INTERVAL_MS - elapsed) / 1000);
  }

  private startQrTimer(): void {
    this.stopQrTimer();
    const timer = setInterval(() => {
      void this.pollQrOnce().catch((error) =>
        this.logger.debug(`扫码轮询异常：${describeError(error)}`),
      );
    }, QR_POLL_INTERVAL_MS);
    timer.unref?.();
    this.pollTimer = timer;
  }

  private stopQrTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollQrOnce(): Promise<void> {
    if (this.flowBusy) {
      return;
    }
    if (this.kind !== 'qr_waiting' && this.kind !== 'qr_scanned') {
      return;
    }
    this.flowBusy = true;
    try {
      if (this.qrCreatedAt && Date.now() - this.qrCreatedAt > QR_AUTO_REFRESH_MS) {
        await this.doRefreshQr().catch((error) => {
          this.kind = 'error';
          this.message = `自动刷新二维码失败：${describeError(error)}`;
        });
        return;
      }
      const form = new URLSearchParams({
        qrCode: this.qrToken,
        goto: this.gotoUrl,
        pdmToken: '',
        bizScene: 'http_third_party',
        sceneId: this.appId,
      }).toString();
      const res = await this.rawRequest('https://login.dingtalk.com/login/login_with_qr', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://login.dingtalk.com',
          Referer: 'https://login.dingtalk.com/login/qrcode.htm',
        },
        body: form,
      });
      const data = this.parseJson(res.body, '扫码状态查询失败');
      if (data.success) {
        this.stopQrTimer();
        this.kind = 'qr_scanned';
        this.message = '扫码已确认，正在交换门户票据…';
        let tmpCode: string = data.data;
        if (typeof tmpCode !== 'string' || tmpCode.includes('=')) {
          const m = /loginTmpCode=([^&]+)/.exec(String(tmpCode));
          tmpCode = m ? decodeURIComponent(m[1]) : String(tmpCode);
        }
        // 票据交换期间保持 flowBusy=true 防止并发操作；调内部方法避免死锁
        await this.handleDingTalkExchanged(tmpCode);
      } else if (data.code === '11041') {
        this.kind = 'qr_scanned';
        this.message = '已扫码，请在手机上点击确认登录';
      } else if (data.code === '11019') {
        await this.doRefreshQr().catch(() => undefined);
      }
    } finally {
      this.flowBusy = false;
    }
  }

  private async handleDingTalkExchanged(tmpCode: string): Promise<void> {
    this.kind = 'qr_scanned';
    const exchanged = await this.followChain(
      `${this.gotoUrl}&loginTmpCode=${encodeURIComponent(tmpCode)}`,
    );
    const chain = await this.runAuthChain(
      exchanged.nextService || 'auth/authCheck',
      exchanged.nextServiceList,
      true,
    );
    if (chain.ok && !chain.needSms) {
      this.logger.log('钉钉扫码后认证链已完成，未要求短信验证');
    }
  }

  private async followChain(
    startUrl: string,
  ): Promise<{ nextService: string; nextServiceList: NextServiceItem[] }> {
    let cur = startUrl;
    let lastPortalLoc = '';
    for (let i = 0; i < MAX_REDIRECT_HOPS; i++) {
      const r = await this.rawRequest(cur, {
        headers: { Referer: 'https://login.dingtalk.com/' },
      });
      const loc = r.headers.location || '';
      if (r.status >= 300 && r.status < 400 && loc) {
        const next = new URL(loc, cur).toString();
        if (next.includes('qrcode_middle.html')) {
          lastPortalLoc = next;
        }
        cur = next;
        continue;
      }
      if (cur.includes('qrcode_middle.html')) {
        lastPortalLoc = cur;
      }
      break;
    }
    if (!lastPortalLoc) {
      throw new Error('钉钉回调跳转未到达门户 qrcode_middle（可能未绑定钉钉或跳转异常）');
    }
    const u = new URL(lastPortalLoc);
    let ticket = '';
    try {
      ticket = JSON.parse(u.searchParams.get('data') || '{}').ticket || '';
    } catch {
      // ignore JSON parse
    }
    if (!ticket) {
      ticket = u.searchParams.get('ticket') || '';
    }
    if (!ticket) {
      throw new Error('回调页面 URL 中未找到 ticket');
    }
    this.ticket = ticket;
    const nextService = u.searchParams.get('nextService') || '';
    let nextServiceList: NextServiceItem[] = [];
    try {
      const parsed = JSON.parse(u.searchParams.get('nextServiceList') || '[]');
      nextServiceList = Array.isArray(parsed) ? parsed : [];
    } catch {
      nextServiceList = [];
    }
    this.logger.log('钉钉回调票据获取成功，开始门户认证链');
    return { nextService, nextServiceList };
  }

  private async runAuthChain(
    initialNext: string,
    initialList: NextServiceItem[],
    doReportEnv: boolean,
  ): Promise<{ ok: boolean; needSms?: boolean; message?: string }> {
    if (doReportEnv && this.ticket) {
      const rep = await this.signedPortalRequest('/controller/v1/public/reportEnv', {
        method: 'POST',
        sign: true,
        bodyObj: {
          ticket: this.ticket,
          deviceId: this.deviceId,
          env: {
            endpoint: {
              device_id: this.deviceId,
              device: { type: 'browser' },
              mac_addresses: this.macAddresses,
            },
          },
        },
      });
      if (rep.code !== 0) {
        this.logger.warn(`reportEnv 返回非 0：code=${rep.code} message=${rep.message ?? ''}`);
      }
    }

    let curService = initialNext || (initialList?.length ? 'auth/authCheck' : '');
    let curList = Array.isArray(initialList) ? initialList : [];

    for (let step = 0; step < MAX_AUTH_CHAIN_STEPS; step++) {
      const { service, authId } = resolveAuthStep(curService, curList);
      if (!service) {
        break;
      }

      if (service === 'auth/authCheck') {
        const ac = await this.signedPortalRequest('/passport/v1/auth/authCheck');
        if (ac.code === 75500006) {
          break;
        }
        if (ac.code !== 0) {
          this.kind = 'error';
          this.message = `authCheck 失败：${ac.message || ac.code}`;
          return { ok: false, message: this.message };
        }
        curService = ac.data?.nextService || '';
        curList = Array.isArray(ac.data?.nextServiceList) ? ac.data.nextServiceList : [];
        if (!curService && curList.length === 0) {
          break;
        }
        continue;
      }

      if (service === 'auth/sms') {
        this.smsAuthId = authId || '';
        this.smsWithAuthId = this.smsAuthId !== '';
        let phoneHint = '';
        try {
          const pn = await this.signedPortalRequest('/passport/v1/public/phoneNumber', {
            extraQuery: this.smsWithAuthId ? { authId: this.smsAuthId } : {},
          });
          if (pn.code === 0 && pn.data) {
            phoneHint = pn.data.maskIdentifierValue || '';
          }
        } catch {
          // 手机号脱敏提示非必需
        }
        this.phoneHint = phoneHint || null;
        this.kind = 'sms_waiting';
        const sent = await this.sendSmsInternal();
        this.message = sent.message || `验证码已${phoneHint ? '发送至 ' + phoneHint : '发送'}`;
        this.logger.log(`进入短信二次验证，手机号=${phoneHint || 'unknown'}，自动发送结果 ok=${sent.ok}`);
        return { ok: true, needSms: true };
      }

      if (service === 'auth/accessCheck') {
        const acc = await this.signedPortalRequest('/passport/v1/auth/accessCheck', {
          method: 'POST',
          bodyObj: {},
        });
        if (acc.code !== 0) {
          this.kind = 'error';
          this.message = `accessCheck 失败：${acc.message || acc.code}`;
          return { ok: false, message: this.message };
        }
        curService = acc.data?.nextService || '';
        curList = Array.isArray(acc.data?.nextServiceList) ? acc.data.nextServiceList : [];
        if (!curService && curList.length === 0) {
          break;
        }
        continue;
      }

      this.kind = 'error';
      this.message = `暂不支持的认证步骤：${service}`;
      return { ok: false, message: this.message };
    }

    const oi = await this.signedPortalRequest('/passport/v1/user/onlineInfo');
    if (oi.code === 0) {
      await this.onPortalLoggedIn();
      return { ok: true };
    }
    // 部分场景 accessCheck/authCheck 已通过但 onlineInfo 需要 Cookie 已在 jar，再尝试 reportEnv 后重查一次
    this.kind = 'error';
    this.message = `认证链完成但未确认在线状态 (code=${oi.code})`;
    return { ok: false, message: this.message };
  }

  private async sendSmsInternal(): Promise<{ ok: boolean; message: string }> {
    const extra: Record<string, string> = { action: 'sendsms' };
    if (this.smsWithAuthId) {
      extra.isPrevEffect = '0';
      extra.taskId = '';
      extra.authId = this.smsAuthId;
    }
    try {
      const j = await this.signedPortalRequest('/passport/v1/auth/sms', {
        method: 'GET',
        extraQuery: extra,
      });
      if (j.code === 0 || j.code === 75500401) {
        this.lastSmsSentAt = Date.now();
        const tips = j.data?.tips || j.message || '验证码已发送';
        return { ok: true, message: tips };
      }
      return { ok: false, message: j.message || `短信发送失败 (code=${j.code})` };
    } catch (error) {
      return { ok: false, message: `短信发送异常：${describeError(error)}` };
    }
  }

  private async onPortalLoggedIn(): Promise<void> {
    const hostKey = this.portalHostKey;
    const cookies: Array<{ host: string; scheme: string; name: string; value: string }> = [];
    for (const item of this.jar.values()) {
      if (item.hostKey === hostKey) {
        cookies.push({ host: item.hostKey, scheme: 'https', name: item.name, value: item.value });
      }
    }
    if (!cookies.some((c) => c.name === 'sid')) {
      throw new Error('门户 Cookie 中未找到 sid，登录态不完整');
    }

    const clientData = {
      cookies,
      device_id: this.deviceId,
      mac_addresses: this.macAddresses,
    };
    await fs.promises.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.clientDataPath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(clientData, null, 2), { mode: 0o600 });
    await fs.promises.rename(tmpPath, this.clientDataPath);

    this.stopQrTimer();
    this.kind = 'logged_in';
    this.qrImage = null;
    this.csrfToken = '';
    this.signKey = null;
    this.ticket = '';
    this.message = '门户登录成功，正在启动纯协议隧道…';
    this.tunnelRestartAttempts = 0;
    // 若已有旧隧道进程在跑，重启以加载最新 sid/cookie
    this.restartTunnel();
    this.logger.log(`门户登录态已保存（cookie=${cookies.length} 个），zju-connect 隧道启动中`);
  }

  private async ensureIdentity(): Promise<void> {
    if (this.identityLoaded) {
      return;
    }
    await fs.promises.mkdir(this.dataDir, { recursive: true }).catch(() => undefined);
    try {
      const saved = JSON.parse(await fs.promises.readFile(this.identityPath, 'utf-8'));
      if (typeof saved.deviceId === 'string' && saved.deviceId.length >= 16) {
        this.deviceId = saved.deviceId;
        this.macAddresses = Array.isArray(saved.macAddresses) ? saved.macAddresses : [];
      }
    } catch {
      // 首次生成
    }
    if (!this.deviceId) {
      this.deviceId = crypto.randomBytes(16).toString('hex');
      this.macAddresses = [
        '02:' +
          Array.from({ length: 5 }, () =>
            crypto.randomBytes(1).toString('hex'),
          ).join(':'),
      ];
      await fs.promises
        .writeFile(
          this.identityPath,
          JSON.stringify({ deviceId: this.deviceId, macAddresses: this.macAddresses }, null, 2),
          { mode: 0o600 },
        )
        .catch((error) => this.logger.warn(`保存设备标识失败：${describeError(error)}`));
    }
    if (this.macAddresses.length === 0) {
      this.macAddresses = ['02:00:00:00:00:01'];
    }
    this.identityLoaded = true;
  }

  private baseQuery(extra = ''): string {
    return buildSortedQuery({
      clientType: 'SDPBrowserClient',
      platform: 'Mac',
      lang: 'en-US',
    }) + (extra ? `&${extra.replace(/^&/, '')}` : '');
  }

  private absorbTokenAndKey(data: Record<string, unknown> | undefined): void {
    if (!data) {
      return;
    }
    const sec = (data.security as Record<string, unknown> | undefined) || {};
    const token = (data.csrfToken as string) || (sec.csrfToken as string);
    if (token) {
      this.csrfToken = token;
    }
    const sk = computeSignKey(
      data.antiMITMAttackData as { devicePubKeyMod?: string; devicePubKeyExp?: string; challenge?: string },
    );
    if (sk) {
      this.signKey = sk;
    }
  }

  private async signedPortalRequest(
    pathname: string,
    opts: {
      method?: string;
      extraQuery?: Record<string, string>;
      bodyObj?: Record<string, unknown>;
      formObj?: Record<string, string>;
      sign?: boolean;
    } = {},
  ): Promise<Record<string, any>> {
    const method = opts.method || 'GET';
    const queryObj: Record<string, string> = {
      clientType: 'SDPBrowserClient',
      platform: 'Mac',
      lang: 'en-US',
      ...(opts.extraQuery || {}),
    };
    const fullPath = `${pathname}?${buildSortedQuery(queryObj)}`;
    const buildBodyAndHeaders = (): { bodyBuf: Buffer | null; headers: Record<string, string> } => {
      const headers: Record<string, string> = {
        'x-csrf-token': this.csrfToken,
        'x-sdp-traceid': crypto.randomBytes(16).toString('hex'),
        'x-sdp-env': Buffer.from(JSON.stringify({ deviceId: this.deviceId })).toString('base64'),
      };
      let bodyBuf: Buffer | null = null;
      if (opts.formObj) {
        bodyBuf = Buffer.from(new URLSearchParams(opts.formObj).toString());
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      } else if (opts.bodyObj) {
        bodyBuf = Buffer.from(JSON.stringify(opts.bodyObj));
        headers['Content-Type'] = 'application/json;charset=utf-8';
      }
      if (opts.sign === true && this.signKey) {
        // reportEnv 等接口必须带签名；短信/在线查询接口带签名服务端同样接受（PoC 已验证）
        headers['X-Request-Sig'] = hmacSignHex(
          this.signKey,
          Buffer.concat([Buffer.from(fullPath), bodyBuf || Buffer.alloc(0)]),
        );
      }
      return { bodyBuf, headers };
    };

    const first = buildBodyAndHeaders();
    const r = await this.rawRequest(this.portalOrigin + fullPath, {
      method,
      headers: first.headers,
      body: first.bodyBuf,
    });
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(r.body);
    } catch {
      return { code: -1, message: `HTTP ${r.status}: ${r.body.slice(0, 120)}` };
    }
    if (parsed.code !== 0 && parsed.data && parsed.data.csrfToken) {
      this.csrfToken = parsed.data.csrfToken;
      const retry = buildBodyAndHeaders();
      const r2 = await this.rawRequest(this.portalOrigin + fullPath, {
        method,
        headers: retry.headers,
        body: retry.bodyBuf,
      });
      try {
        return JSON.parse(r2.body);
      } catch {
        return { code: -1, message: `HTTP ${r2.status}` };
      }
    }
    return parsed;
  }

  private async rawGet(url: string): Promise<RawResponse> {
    return this.rawRequest(url, { method: 'GET' });
  }

  private rawRequest(
    urlStr: string,
    opts: { method?: string; headers?: Record<string, string>; body?: Buffer | string | null },
  ): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const hostKey = u.hostname + (u.port && u.port !== '443' ? ':' + u.port : '');
      const cookieHeader = [...this.jar.values()]
        .filter((c) => c.hostKey === hostKey)
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      const headers: Record<string, string> = {
        'User-Agent': UA_BROWSER,
        ...(opts.headers || {}),
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }
      const req = https.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          path: u.pathname + u.search,
          method: opts.method || 'GET',
          headers,
          // 直连门户与钉钉公网，绝不走 VPN 隧道代理
          agent: false,
          rejectUnauthorized: false,
          timeout: REQUEST_TIMEOUT_MS,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            const setCookies = res.headers['set-cookie'];
            if (setCookies) {
              for (const sc of setCookies) {
                const pair = sc.split(';')[0];
                const idx = pair.indexOf('=');
                if (idx > 0) {
                  const name = pair.slice(0, idx).trim();
                  const value = pair.slice(idx + 1).trim();
                  this.jar.set(`${hostKey}|${name}`, { hostKey, name, value });
                }
              }
            }
            resolve({ status: res.statusCode || 0, headers: res.headers, body });
          });
        },
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      if (opts.body) {
        req.write(opts.body);
      }
      req.end();
    });
  }

  private parseJson(body: string, label: string): Record<string, any> {
    try {
      return JSON.parse(body);
    } catch {
      throw new Error(`${label}：HTTP 响应非 JSON (${body.slice(0, 120)})`);
    }
  }

  /** 等待 zju-connect 本地 HTTP 代理端口开始监听（仅做 TCP 连通探测，不触发业务请求） */
  private async waitForProxyPort(timeoutMs: number): Promise<boolean> {
    const [hostRaw, portRaw] = this.httpBind.split(':');
    const host = hostRaw === '0.0.0.0' ? '127.0.0.1' : hostRaw || '127.0.0.1';
    const port = Number(portRaw || '10881');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const connected = await new Promise<boolean>((resolve) => {
        const socket = net.createConnection({ host, port });
        socket.setTimeout(1000);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        const fail = (): void => {
          socket.destroy();
          resolve(false);
        };
        socket.once('error', fail);
        socket.once('timeout', fail);
      });
      if (connected) {
        return true;
      }
      await sleep(400);
    }
    return false;
  }

  startTunnelFromSavedData(): void {
    if (!isVpnProtocolDriver() || this.tunnelSidInvalid || !this.hasSavedClientData() || this.isTunnelRunning()) {
      return;
    }
    if (this.tunnelRestartTimer) {
      clearTimeout(this.tunnelRestartTimer);
      this.tunnelRestartTimer = null;
    }
    const portalUrl = new URL(this.portalOrigin);
    const bin = this.resolveBinaryPath();
    const args = [
      '--protocol', 'atrust',
      '--server', portalUrl.hostname,
      '--port', portalUrl.port || '443',
      '--client-data-file', this.clientDataPath,
      '--device-id', this.deviceId,
      '--http-bind', this.httpBind,
      '--socks-bind', this.socksBind,
      '--update-best-nodes-interval', '300',
    ];

    // zju-connect 自身用 ZJU_CONNECT_ 前缀读取环境变量，若继承本服务的 ZJU_CONNECT_BIN
    // 会被它当作未知配置项 bin 并立即退出，因此启动时不把该前缀变量传给子进程
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('ZJU_CONNECT_')) {
        env[key] = value;
      }
    }

    let child: ChildProcess;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (error) {
      this.logger.error(`启动 zju-connect 失败：${describeError(error)}`);
      this.message = `启动隧道进程失败：${describeError(error)}`;
      this.scheduleTunnelRestart();
      return;
    }

    const gen = ++this.tunnelGeneration;
    this.tunnelProc = child;
    const handleLine = (line: string): void => {
      if (!line.trim() || gen !== this.tunnelGeneration || this.tunnelProc !== child) {
        return;
      }
      if (isTunnelSidRejection(line)) {
        if (!this.tunnelSidInvalid) {
          this.tunnelSidInvalid = true;
          this.logger.warn('zju-connect 当前会话 SID 已被拒绝，等待重新登录');
          for (const listener of this.sidInvalidListeners) {
            listener();
          }
          this.stopTunnelProcess(child);
        }
      } else {
        this.logger.log(`[zju-connect] ${line}`);
      }
    };
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = '';
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => {
        const lines = (buffer + chunk).split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          handleLine(line);
        }
      });
      stream?.on('end', () => handleLine(buffer));
    }
    child.on('error', (error) => {
      if (gen !== this.tunnelGeneration || this.tunnelProc !== child) {
        return;
      }
      this.logger.error(`zju-connect 进程错误：${describeError(error)}`);
      this.message = `隧道进程异常：${describeError(error)}`;
    });
    child.on('close', (code, signal) => {
      this.logger.warn(`zju-connect 退出 code=${code} signal=${signal ?? ''}`);
      if (gen !== this.tunnelGeneration) {
        return;
      }
      if (this.tunnelProc === child) {
        this.tunnelProc = null;
      }
      if (this.tunnelSidInvalid) {
        return;
      }
      if (this.kind !== 'logged_in') {
        this.kind = 'error';
      }
      this.message = '隧道进程已退出，正在自动重试（如持续失败请重新扫码）';
      this.scheduleTunnelRestart();
    });
  }

  private scheduleTunnelRestart(): void {
    if (this.tunnelSidInvalid || this.tunnelRestartTimer || !this.hasSavedClientData()) {
      return;
    }
    if (this.tunnelRestartAttempts >= 8) {
      this.logger.warn('zju-connect 自动重启次数已达上限，等待重新登录');
      return;
    }
    const delaySec = Math.min(60, 5 * Math.pow(2, Math.min(this.tunnelRestartAttempts, 4)));
    this.tunnelRestartAttempts += 1;
    this.tunnelRestartTimer = setTimeout(() => {
      this.tunnelRestartTimer = null;
      this.startTunnelFromSavedData();
    }, delaySec * 1000);
    this.tunnelRestartTimer.unref?.();
  }

  restartTunnel(): void {
    this.tunnelGeneration += 1;
    this.tunnelSidInvalid = false;
    this.stopTunnelProcess(this.tunnelProc);
    this.tunnelProc = null;
    this.startTunnelFromSavedData();
  }

  private stopTunnelProcess(proc: ChildProcess | null): void {
    if (this.tunnelRestartTimer) {
      clearTimeout(this.tunnelRestartTimer);
      this.tunnelRestartTimer = null;
    }
    if (proc && proc.exitCode === null) {
      try {
        proc.kill('SIGTERM');
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 3000);
        killTimer.unref?.();
      } catch {
        // ignore
      }
    }
  }
}
