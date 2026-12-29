import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { createHash } from 'crypto';
import WebSocket = require('ws');

export type CdpPageKind = 'qr_waiting' | 'qr_expired' | 'sms_waiting' | 'other' | 'unreachable';

export interface CdpPageInfo {
  kind: CdpPageKind;
  url: string | null;
  error?: string;
}

export interface CdpQrCapture {
  /** data:image/png;base64,... */
  image: string;
  version: string;
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

const DEFAULT_PORTAL_LOGIN_URL = 'https://117.187.5.139:44431/portal/#/login';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
      timeout: 4000,
      proxy: false,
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
    const portal = targets.find(
      (target) => target.url.includes('117.187.5.139') || target.url.includes('/portal'),
    );
    if (portal) {
      return portal;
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

  private async sendCommand<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5000,
  ): Promise<T> {
    if (!this.isEnabled()) {
      throw new Error('未配置 VPN_CDP_URL');
    }
    const target = this.pickTarget(await this.listPageTargets());
    if (!target) {
      throw new Error('未找到可用的浏览器页面目标');
    }
    const wsUrl = this.buildWsUrl(target);

    return new Promise<T>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const finish = (error: Error | null, value?: T): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        if (error) {
          reject(error);
        } else {
          resolve(value as T);
        }
      };
      const timer = setTimeout(() => finish(new Error('CDP 命令执行超时')), timeoutMs);

      ws.on('open', () => {
        ws.send(JSON.stringify({ id: 1, method, params }));
      });
      ws.on('message', (raw) => {
        try {
          const message = JSON.parse(raw.toString()) as {
            id?: number;
            result?: T;
            error?: { message?: string };
          };
          if (message.id !== 1) {
            return;
          }
          if (message.error) {
            finish(new Error(message.error.message ?? 'CDP 调用失败'));
          } else {
            finish(null, message.result);
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      ws.on('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
      ws.on('close', () => finish(new Error('CDP 连接已关闭')));
    });
  }

  private async evaluate<T>(expression: string, timeoutMs = 5000): Promise<T> {
    const result = await this.sendCommand<{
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

  /** 读取当前登录页状态；若协议未勾选会自动勾选使二维码可见。 */
  async readPageInfo(): Promise<CdpPageInfo> {
    if (!this.isEnabled()) {
      return { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' };
    }
    try {
      const info = await this.evaluate<{
        url: string;
        sms: boolean;
        expired: boolean;
        qrFound: boolean;
        clicked: boolean;
      }>(`(() => {
        const url = location.href || '';
        const hash = location.hash || '';
        const out = { url, sms: url.includes('/smsAuth') || hash.includes('/smsAuth'), expired: false, qrFound: false, clicked: false };
        const cb = document.querySelector('input[type=checkbox].ix-checkbox-input-inner') || document.querySelector('input[type=checkbox]');
        if (cb && !cb.checked) {
          try { cb.click(); out.clicked = true; } catch (e) {}
        }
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
        return out;
      })()`);

      if (info.clicked) {
        await sleep(250);
      }

      let kind: CdpPageKind;
      if (info.sms) {
        kind = 'sms_waiting';
      } else if (
        info.url.includes('/portal') &&
        (info.url.includes('/login') || info.qrFound || info.expired)
      ) {
        if (info.expired) {
          kind = 'qr_expired';
        } else if (info.url.includes('/login')) {
          kind = 'qr_waiting';
        } else {
          kind = 'other';
        }
      } else {
        kind = 'other';
      }
      return { kind, url: info.url };
    } catch (error) {
      return { kind: 'unreachable', url: null, error: describeError(error) };
    }
  }

  /** 截取当前二维码区域；无页面时返回 null。 */
  async captureQr(): Promise<CdpQrCapture | null> {
    try {
      const rect = await this.evaluate<{
        x: number;
        y: number;
        width: number;
        height: number;
      } | null>(`(() => {
        const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
        if (!iframe) return null;
        const r = iframe.getBoundingClientRect();
        if (!r || r.width < 20 || r.height < 20) return null;
        return {
          x: Math.max(0, Math.floor(r.x)),
          y: Math.max(0, Math.floor(r.y)),
          width: Math.ceil(r.width),
          height: Math.ceil(r.height),
        };
      })()`);

      const params: Record<string, unknown> = { format: 'png' };
      if (rect) {
        params.clip = { ...rect, scale: 1 };
      }
      const shot = await this.sendCommand<{ data?: string }>('Page.captureScreenshot', params);
      const base64 = shot?.data;
      if (!base64) {
        return null;
      }
      const version = createHash('sha1').update(base64).digest('hex').slice(0, 16);
      return { image: `data:image/png;base64,${base64}`, version };
    } catch (error) {
      this.logger.debug(`二维码截图失败：${describeError(error)}`);
      return null;
    }
  }

  /** 重新导航到门户登录页并等待二维码出现（勾选协议）。 */
  async refreshQrPage(): Promise<CdpPageInfo> {
    if (!this.isEnabled()) {
      return { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' };
    }
    try {
      await this.sendCommand('Page.navigate', { url: this.portalLoginUrl }, 6000);
    } catch (error) {
      return { kind: 'unreachable', url: null, error: describeError(error) };
    }

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await sleep(400);
      const page = await this.readPageInfo();
      if (page.kind === 'qr_expired') {
        // 新导航后若仍显示已失效，点击刷新遮罩再等下一次循环
        await this.tryClickQrRefresh();
        continue;
      }
      if (page.kind === 'qr_waiting') {
        const qrReady = await this.evaluate<boolean>(`(() => {
          const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
          try {
            return !!(iframe && iframe.contentDocument && iframe.contentDocument.body);
          } catch (e) { return false; }
        })()`).catch(() => false);
        if (qrReady) {
          await sleep(350);
          return this.readPageInfo();
        }
        continue;
      }
      // 已登录或门户跳转到应用页时停止等待，避免死循环
      if (page.kind === 'other' && page.url && !page.url.includes('/login')) {
        return page;
      }
    }
    return this.readPageInfo();
  }

  private async tryClickQrRefresh(): Promise<void> {
    try {
      await this.evaluate(`(() => {
        const iframe = [...document.querySelectorAll('iframe')].find((f) => (f.src || '').includes('qrcode'));
        try {
          const doc = iframe && iframe.contentDocument;
          const cover = doc && (doc.querySelector('#cover .message_container') || doc.querySelector('#cover'));
          if (cover) { cover.click(); return true; }
        } catch (e) {}
        return false;
      })()`);
    } catch {
      // ignore
    }
  }

  /** 把验证码填进当前页面并点击提交；返回提交后的页面状态。 */
  async submitSms(code: string): Promise<{ submitted: boolean; info: CdpPageInfo; message: string | null }> {
    if (!this.isEnabled()) {
      return {
        submitted: false,
        info: { kind: 'unreachable', url: null, error: '未配置 VPN_CDP_URL' },
        message: '未配置 VPN_CDP_URL',
      };
    }
    try {
      const result = await this.evaluate<{ ok: boolean; error?: string }>(`(() => {
        const code = ${JSON.stringify(code)};
        const inputs = [...document.querySelectorAll('input')].filter((i) => i.offsetParent !== null);
        const el = inputs.find((i) => i.classList.contains('ix-input-inner')) || inputs[0];
        if (!el) return { ok: false, error: 'no-input' };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        el.focus();
        setter.call(el, code);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const buttons = [...document.querySelectorAll('button,div,span')].filter(
          (e) => e.offsetParent !== null && /^(OK|确定|Confirm)$/i.test((e.textContent || '').trim()),
        );
        if (!buttons.length) return { ok: false, error: 'no-button' };
        buttons[buttons.length - 1].click();
        return { ok: true };
      })()`);

      if (!result?.ok) {
        const info = await this.readPageInfo();
        const message =
          result?.error === 'no-button'
            ? '未找到提交按钮，请手动刷新后重试'
            : '未找到验证码输入框，请刷新二维码后重试';
        return { submitted: false, info, message };
      }

      await sleep(1800);
      const info = await this.readPageInfo();
      const message =
        info.kind === 'sms_waiting'
          ? '验证码已提交，正在校验或页面提示错误'
          : '验证码已提交，正在确认登录状态';
      return { submitted: true, info, message };
    } catch (error) {
      const info = await this.readPageInfo();
      return { submitted: false, info, message: describeError(error) };
    }
  }
}
