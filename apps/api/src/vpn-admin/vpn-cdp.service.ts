import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { createHash } from 'crypto';
import WebSocket = require('ws');

export type CdpPageKind = 'qr_waiting' | 'qr_expired' | 'sms_waiting' | 'other' | 'unreachable';

export interface CdpPageInfo {
  kind: CdpPageKind;
  url: string | null;
  error?: string;
  /** 二维码 iframe 已加载出内容 */
  qrReady?: boolean;
  /** 页面提示的错误文案（如验证码错误） */
  errorText?: string | null;
}

export interface CdpQrCapture {
  /** data:image/png;base64,... */
  image: string;
  version: string;
}

export interface CdpSmsSubmitResult {
  submitted: boolean;
  info: CdpPageInfo;
  message: string | null;
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_PORTAL_LOGIN_URL = 'https://117.187.5.139:44431/portal/#/login';
/**
 * Chromium DevTools 拒绝非 IP/localhost 的 Host 头（否则经 socat 桥访问返回 500）。
 * 这里统一把 Host 写成容器内 Chromium 实际监听的 IP:端口。
 */
const CDP_HOST_HEADER = '127.0.0.1:55555';
const CDP_HTTP_TIMEOUT_MS = 3500;
const CDP_CONNECT_TIMEOUT_MS = 4000;
const CDP_COMMAND_TIMEOUT_MS = 4000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 单个页面目标的临时 CDP 会话：一次业务流程内复用同一条 WebSocket，结束后关闭。 */
class CdpSession {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;

  static connect(wsUrl: string, hostHeader: string): Promise<CdpSession> {
    return new Promise<CdpSession>((resolve, reject) => {
      const session = new CdpSession();
      const ws = new WebSocket(wsUrl, { headers: { Host: hostHeader } });
      session.ws = ws;
      let opened = false;

      const openTimer = setTimeout(() => {
        if (!opened) {
          ws.terminate();
          reject(new Error('CDP WebSocket 连接超时'));
        }
      }, CDP_CONNECT_TIMEOUT_MS);

      ws.on('open', () => {
        opened = true;
        clearTimeout(openTimer);
        resolve(session);
      });
      ws.on('message', (raw) => session.handleMessage(raw));
      ws.on('error', (error) => {
        if (!opened) {
          clearTimeout(openTimer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
        session.handleClose(error instanceof Error ? error : new Error(String(error)));
      });
      ws.on('close', () => {
        clearTimeout(openTimer);
        if (!opened) {
          reject(new Error('CDP WebSocket 握手被关闭'));
        }
        session.handleClose(new Error('CDP 连接已关闭'));
      });
    });
  }

  send<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = CDP_COMMAND_TIMEOUT_MS): Promise<T> {
    const ws = this.ws;
    if (this.closed || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 会话不可用'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 执行超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.handleClose(new Error('CDP 会话已结束'));
    try {
      this.ws?.terminate();
    } catch {
      // ignore
    }
  }

  private handleMessage(raw: WebSocket.RawData): void {
    try {
      const message = JSON.parse(raw.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof message.id !== 'number') {
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new Error(message.error.message ?? 'CDP 调用失败'));
      } else {
        entry.resolve(message.result);
      }
    } catch {
      // 忽略非 JSON 事件帧
    }
  }

  private handleClose(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

@Injectable()
export class VpnCdpService {
  private readonly logger = new Logger(VpnCdpService.name);

  private get baseUrl(): string {
    return (process.env.VPN_CDP_URL ?? '').trim().replace(/\/+$/, '');
  }

  private get portalLoginUrl(): string {
    return (process.env.VPN_PORTAL_URL ?? '').trim() || DEFAULT_PORTAL_LOGIN_URL;
  }

  isEnabled(): boolean {
    return Boolean(this.baseUrl);
  }

  private async listPageTargets(): Promise<CdpTarget[]> {
    const response = await axios.get<CdpTarget[]>(`${this.baseUrl}/json`, {
      timeout: CDP_HTTP_TIMEOUT_MS,
      proxy: false,
      headers: { Host: CDP_HOST_HEADER },
    });
    const targets = Array.isArray(response.data) ? response.data : [];
    return targets.filter(
      (target) =>
        target.type === 'page' &&
        /^https?:/i.test(target.url) &&
        typeof target.webSocketDebuggerUrl === 'string' &&
        target.webSocketDebuggerUrl.length > 0,
    );
  }

  private pickTarget(targets: CdpTarget[]): CdpTarget | null {
    if (targets.length === 0) {
      return null;
    }
    // 优先门户标签；多个门户标签时优先处于登录/短信流程而非门户首页的标签
    const portalTargets = targets.filter(
      (target) => target.url.includes('117.187.5.139') || target.url.includes('/portal'),
    );
    const portalFlow = portalTargets.find((target) => /#\/(login|smsAuth)/.test(target.url));
    if (portalFlow) {
      return portalFlow;
    }
    if (portalTargets[0]) {
      return portalTargets[0];
    }
    const app = targets.find((target) => target.url.includes('gzbdgc'));
    return app ?? targets[0];
  }

  /**
   * Chromium 返回的 webSocketDebuggerUrl 指向容器内的 127.0.0.1:55555，
   * 这里改写成通过 CDP 桥接地址（如 http://fuck-atrust:9222）访问的 ws 地址。
   */
  private buildWsUrl(target: CdpTarget): string {
    const targetUrl = new URL(target.webSocketDebuggerUrl);
    const base = new URL(this.baseUrl);
    targetUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    targetUrl.hostname = base.hostname;
    targetUrl.port = base.port;
    return targetUrl.toString();
  }

  private async withSession<T>(fn: (session: CdpSession) => Promise<T>): Promise<T> {
    if (!this.isEnabled()) {
      throw new Error('未配置 VPN_CDP_URL');
    }
    const target = this.pickTarget(await this.listPageTargets());
    if (!target) {
      throw new Error('未找到可用的浏览器页面目标');
    }
    const session = await CdpSession.connect(this.buildWsUrl(target), CDP_HOST_HEADER);
    try {
      return await fn(session);
    } finally {
      session.close();
    }
  }

  private async evaluateOnSession<T>(
    session: CdpSession,
    expression: string,
    timeoutMs = CDP_COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    const result = await session.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    );
    if (result?.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          '页面脚本执行失败',
      );
    }
    return result?.result?.value as T;
  }

  /** 纯只读读取当前登录页状态，不点击任何页面元素。 */
  async readPageInfo(): Promise<CdpPageInfo> {
    if (!this.isEnabled()) {
      return { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' };
    }
    try {
      return await this.withSession((session) => this.readPageInfoInSession(session));
    } catch (error) {
      return { kind: 'unreachable', url: null, error: describeError(error) };
    }
  }

  private async readPageInfoInSession(session: CdpSession): Promise<CdpPageInfo> {
    const info = await this.evaluateOnSession<{
      url: string;
      isPortal: boolean;
      sms: boolean;
      expired: boolean;
      qrFound: boolean;
      errorText: string | null;
    }>(session, `(() => {
      const url = location.href || '';
      const hash = location.hash || '';
      const isPortal = url.includes('/portal') || url.includes('117.187.5.139');
      const out = { url, isPortal, sms: hash.includes('/smsAuth') || url.includes('/smsAuth'), expired: false, qrFound: false, errorText: null };
      const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
      if (iframe) {
        try {
          const doc = iframe.contentDocument;
          if (doc && doc.body) {
            out.qrFound = true;
            out.expired = /已失效/.test(doc.body.innerText || '');
          }
        } catch (e) {}
      }
      if (out.sms) {
        const toasts = [...document.querySelectorAll('.ix-message-content, .ix-message, .ant-message-notice-content, .el-message__content')]
          .filter((e) => (e.getClientRects().length > 0))
          .map((e) => (e.textContent || '').trim())
          .filter((t) => t && t.length < 120 && /错误|失败|失效|过期|不正确|验证码/.test(t));
        if (toasts.length) out.errorText = toasts[toasts.length - 1];
      }
      return out;
    })()`);

    let kind: CdpPageKind;
    if (info.sms) {
      kind = 'sms_waiting';
    } else if (info.isPortal && (info.url.includes('/login') || info.qrFound || info.expired)) {
      kind = info.expired ? 'qr_expired' : 'qr_waiting';
    } else {
      kind = 'other';
    }
    return { kind, url: info.url, qrReady: info.qrFound, errorText: info.errorText };
  }

  /** 截取当前二维码区域（与测距在同一会话内完成）；无二维码或失败时返回 null。 */
  async captureQr(): Promise<CdpQrCapture | null> {
    try {
      return await this.withSession(async (session) => {
        const state = await this.evaluateOnSession<{
          url: string;
          rect: { x: number; y: number; width: number; height: number } | null;
        }>(
          session,
          `(() => {
            const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
            if (!iframe) return { url: location.href || '', rect: null };
            const r = iframe.getBoundingClientRect();
            if (!r || r.width < 20 || r.height < 20) return { url: location.href || '', rect: null };
            return {
              url: location.href || '',
              rect: {
                x: Math.max(0, Math.floor(r.x)),
                y: Math.max(0, Math.floor(r.y)),
                width: Math.ceil(r.width),
                height: Math.ceil(r.height),
              },
            };
          })()`,
        );
        if (!state?.rect || !state.url.includes('/login')) {
          return null;
        }
        const shot = await session.send<{ data?: string }>(
          'Page.captureScreenshot',
          { format: 'png', clip: { ...state.rect, scale: 1 } },
          CDP_COMMAND_TIMEOUT_MS,
        );
        const base64 = shot?.data;
        if (!base64) {
          return null;
        }
        const version = createHash('sha1').update(base64).digest('hex').slice(0, 16);
        return { image: `data:image/png;base64,${base64}`, version };
      });
    } catch (error) {
      this.logger.debug(`二维码截图失败：${describeError(error)}`);
      return null;
    }
  }

  /** 仅在用户主动刷新二维码时调用：导航到门户登录页并勾选协议。 */
  async refreshQrPage(): Promise<CdpPageInfo> {
    if (!this.isEnabled()) {
      return { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' };
    }
    try {
      return await this.withSession(async (session) => {
        await session.send('Page.navigate', { url: this.portalLoginUrl }, 5000);
        await sleep(600);

        const deadline = Date.now() + 10000;
        let info: CdpPageInfo = { kind: 'other', url: null };
        while (Date.now() < deadline) {
          // 仅在门户登录页勾选协议勾选框，不触碰其他页面的复选框
          await this.ensurePortalTermsChecked(session);
          info = await this.readPageInfoInSession(session);
          if (info.kind === 'unreachable') {
            return info;
          }
          if (info.kind === 'qr_expired') {
            await this.tryClickQrRefresh(session);
          } else if (info.kind === 'qr_waiting' && info.qrReady) {
            await sleep(300);
            return this.readPageInfoInSession(session);
          } else if (info.kind === 'other' && info.url && !info.url.includes('/login')) {
            return info;
          }
          await sleep(500);
        }
        return info;
      });
    } catch (error) {
      return { kind: 'unreachable', url: null, error: describeError(error) };
    }
  }

  private async ensurePortalTermsChecked(session: CdpSession): Promise<void> {
    try {
      await this.evaluateOnSession(
        session,
        `(() => {
          const url = location.href || '';
          if (!url.includes('/portal') && !url.includes('117.187.5.139')) return false;
          const cb = document.querySelector('input[type=checkbox].ix-checkbox-input-inner') || document.querySelector('input[type=checkbox]');
          if (cb && !cb.checked) { cb.click(); return true; }
          return false;
        })()`,
        2500,
      );
    } catch {
      // 页面跳转中勾选失败可忽略，下一轮重试
    }
  }

  private async tryClickQrRefresh(session: CdpSession): Promise<void> {
    try {
      await this.evaluateOnSession(
        session,
        `(() => {
          const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
          try {
            const doc = iframe && iframe.contentDocument;
            const cover = doc && (doc.querySelector('#cover .message_container') || doc.querySelector('#cover'));
            if (cover) { cover.click(); return true; }
          } catch (e) {}
          return false;
        })()`,
        2500,
      );
    } catch {
      // ignore
    }
  }

  /** 在 #/smsAuth 页面填入验证码并点击提交，轮询页面反馈（最长约 4.5s）。 */
  async submitSms(code: string): Promise<CdpSmsSubmitResult> {
    if (!this.isEnabled()) {
      return {
        submitted: false,
        info: { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' },
        message: '未配置 VPN_CDP_URL',
      };
    }
    try {
      return await this.withSession(async (session) => {
        const result = await this.evaluateOnSession<{ ok: boolean; error?: string }>(
          session,
          `(() => {
            const url = location.href || '';
            const hash = location.hash || '';
            if (!(hash.includes('/smsAuth') || url.includes('/smsAuth'))) {
              return { ok: false, error: 'not-sms-page' };
            }
            const code = ${JSON.stringify(code)};
            const inputs = [...document.querySelectorAll('input.ix-input-inner')].filter((i) => i.getClientRects().length > 0);
            const el = inputs[0];
            if (!el) return { ok: false, error: 'no-input' };
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            el.focus();
            setter.call(el, code);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            const candidates = [...document.querySelectorAll('button, [role="button"], .ix-button')].filter(
              (e) => e.getClientRects().length > 0 && /^(OK|确定|Confirm|提交)$/i.test((e.textContent || '').trim()),
            );
            const btn = candidates[0] || [...document.querySelectorAll('div,span')].find(
              (e) => e.children.length === 0 && e.getClientRects().length > 0 && /^(OK|确定|Confirm)$/i.test((e.textContent || '').trim()),
            );
            if (!btn) return { ok: false, error: 'no-button' };
            btn.click();
            return { ok: true };
          })()`,
        );

        if (!result?.ok) {
          const info = await this.readPageInfoInSession(session);
          const message =
            result?.error === 'not-sms-page'
              ? '当前页面不在短信验证步骤，请先扫码或刷新状态'
              : result?.error === 'no-button'
                ? '未找到提交按钮，请刷新二维码后重试'
                : '未找到验证码输入框，请刷新二维码后重试';
          return { submitted: false, info, message };
        }

        const deadline = Date.now() + 4500;
        let info: CdpPageInfo = { kind: 'sms_waiting', url: null };
        while (Date.now() < deadline) {
          await sleep(500);
          info = await this.readPageInfoInSession(session);
          if (info.kind !== 'sms_waiting') {
            const message =
              info.kind === 'unreachable'
                ? '验证码已提交，但暂时无法读取页面状态'
                : '验证码已提交，正在确认 VPN 登录状态';
            return { submitted: true, info, message };
          }
          if (info.errorText) {
            return { submitted: false, info, message: `验证码未通过：${info.errorText}` };
          }
        }
        return {
          submitted: true,
          info,
          message: '验证码已提交，页面仍在等待确认；若长时间未跳转请核对短信是否过期',
        };
      });
    } catch (error) {
      const info = await this.readPageInfo();
      return { submitted: false, info, message: describeError(error) };
    }
  }
}
