import { Agent } from 'https';

import { HttpsProxyAgent } from 'https-proxy-agent';

export interface BrowserProxyOption {
  server: string;
}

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
 * Playwright 浏览器代理配置：配置了代理时浏览器全部请求经该代理转发。
 */
export function getBrowserProxy(): BrowserProxyOption | undefined {
  const proxyUrl = getTimesProxyUrl();
  return proxyUrl ? { server: proxyUrl } : undefined;
}
