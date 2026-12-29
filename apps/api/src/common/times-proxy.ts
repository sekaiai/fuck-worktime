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

/**
 * 工时系统（times.gzbdgc.com.cn）的 HTTP 代理地址。
 * 通过环境变量 TIMES_PROXY_URL 配置（如 http://fuck-atrust:8888），未配置时返回 undefined 保持直连。
 */
export function getTimesProxyUrl(): string | undefined {
  const value = process.env.TIMES_PROXY_URL?.trim();
  return value ? value : undefined;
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
