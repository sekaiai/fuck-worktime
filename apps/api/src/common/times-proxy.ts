import { Agent } from 'https';

import { HttpsProxyAgent } from 'https-proxy-agent';

export interface BrowserProxyOption {
  server: string;
  /** 逗号分隔的绕过代理域名后缀，使钉钉登录页/扫码轮询直连，只有工时内网走 VPN */
  bypass?: string;
}

/**
 * 浏览器代理绕过列表：钉钉登录二维码页、扫码轮询、钉钉静态资源均直连。
 * 只有回调地址所在的 times.gzbdgc.com.cn 等未命中 bypass 的主机走 VPN 代理。
 */
export const BROWSER_PROXY_BYPASS = '.dingtalk.com,login.dingtalk.com,.alicdn.com,.mmstat.com';

export type VpnDriver = 'protocol' | 'cdp';

/**
 * VPN 驱动模式：protocol（默认，后端内嵌 zju-connect 纯协议隧道）或 cdp（旧 kenvix 图形容器回退方案）。
 */
export function getVpnDriver(): VpnDriver {
  return (process.env.VPN_DRIVER ?? 'protocol').trim().toLowerCase() === 'cdp' ? 'cdp' : 'protocol';
}

/**
 * 工时系统（times.gzbdgc.com.cn）的 HTTP 代理地址。
 * 显式设置 TIMES_PROXY_URL 时优先使用；未设置时纯协议模式默认走本机 zju-connect HTTP 代理 127.0.0.1:10881，
 * CDP 模式返回 undefined 保持直连（旧 compose 会显式注入 http://fuck-atrust:8888）。
 */
export function getTimesProxyUrl(): string | undefined {
  const value = process.env.TIMES_PROXY_URL?.trim();
  if (value) {
    return value;
  }
  if (getVpnDriver() === 'protocol') {
    const bind = (process.env.VPN_PROTOCOL_HTTP_BIND ?? '').trim() || '127.0.0.1:10881';
    const host = bind.split(':')[0] === '0.0.0.0' ? '127.0.0.1' : bind.split(':')[0];
    const port = bind.split(':')[1] || '10881';
    return `http://${host}:${port}`;
  }
  return undefined;
}

/**
 * 访问工时系统使用的 HTTPS Agent：配置了代理时经 HTTP CONNECT 隧道转发。
 */
export function createTimesHttpsAgent(): Agent {
  const proxyUrl = getTimesProxyUrl();
  if (proxyUrl) {
    return new HttpsProxyAgent(proxyUrl, { rejectUnauthorized: false });
  }
  return new Agent({ rejectUnauthorized: false });
}

/**
 * Playwright 浏览器代理配置：仅把工时内网请求走 VPN 代理，钉钉登录相关域名直连。
 */
export function getBrowserProxy(): BrowserProxyOption | undefined {
  const proxyUrl = getTimesProxyUrl();
  return proxyUrl ? { server: proxyUrl, bypass: BROWSER_PROXY_BYPASS } : undefined;
}

/** 日志展示用：隐藏代理 URL 中可能携带的 user:password。 */
export function maskProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    return proxyUrl.replace(/\/\/[^@/]+@/, '//***:***@');
  }
}
