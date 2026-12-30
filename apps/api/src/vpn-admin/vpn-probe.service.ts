import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { Agent } from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';

import { getTimesProxyUrl } from '../common/times-proxy';

export interface VpnProbeResult {
  ok: boolean;
  checkedAt: string;
  latencyMs: number;
  statusCode: number | null;
  error?: string;
  errorCode?: string;
}

const DEFAULT_PROBE_INTERVAL_SECONDS = 60;
const DEFAULT_FAIL_CACHE_TTL_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;

@Injectable()
export class VpnProbeService {
  private readonly logger = new Logger(VpnProbeService.name);
  private lastResult: VpnProbeResult | null = null;
  private lastResultKey: string | null = null;
  private inflight: { key: string; promise: Promise<VpnProbeResult> } | null = null;
  private cachedAgent: { key: string; agent: Agent } | null = null;

  private get intervalMs(): number {
    const value = Number(process.env.VPN_PROBE_INTERVAL_SECONDS ?? DEFAULT_PROBE_INTERVAL_SECONDS);
    return (Number.isFinite(value) && value >= 10 ? value : DEFAULT_PROBE_INTERVAL_SECONDS) * 1000;
  }

  private get timeoutMs(): number {
    const value = Number(process.env.VPN_PROBE_TIMEOUT_MS ?? DEFAULT_PROBE_TIMEOUT_MS);
    return Number.isFinite(value) && value >= 2000 ? value : DEFAULT_PROBE_TIMEOUT_MS;
  }

  /** 默认按 60s 节奏探测；失败结果仅缓存 10s 以便隧道恢复后快速翻绿，force=true 立即重测。 */
  async check(force = false): Promise<VpnProbeResult> {
    const target = this.target();
    if (target.key !== this.lastResultKey) {
      this.lastResult = null;
      this.lastResultKey = target.key;
    }
    const cacheMs = this.lastResult?.ok ? this.intervalMs : Math.min(this.intervalMs, DEFAULT_FAIL_CACHE_TTL_MS);
    if (
      !force &&
      this.lastResult &&
      Date.now() - Date.parse(this.lastResult.checkedAt) < cacheMs
    ) {
      return this.lastResult;
    }
    if (this.inflight?.key === target.key) {
      return this.inflight.promise;
    }
    const promise = this.doCheck(target).finally(() => {
      if (this.inflight?.promise === promise) {
        this.inflight = null;
      }
    });
    this.inflight = { key: target.key, promise };
    return promise;
  }

  private target(): { url: string; proxy: string; key: string } {
    const url = (process.env.VPN_PROBE_URL ?? '').trim() || 'https://times.gzbdgc.com.cn:8099/';
    const proxy = (process.env.VPN_PROBE_PROXY ?? '').trim() || (getTimesProxyUrl() ?? '');
    return { url, proxy, key: `${url}\n${proxy}` };
  }

  private getAgent(proxy: string): Agent {
    if (this.cachedAgent && this.cachedAgent.key === proxy) {
      return this.cachedAgent.agent;
    }
    const agent: Agent = proxy
      ? new HttpsProxyAgent(proxy, { rejectUnauthorized: false })
      : new Agent({ rejectUnauthorized: false });
    this.cachedAgent = { key: proxy, agent };
    return agent;
  }

  private async doCheck(target: { url: string; proxy: string; key: string }): Promise<VpnProbeResult> {
    const { url, proxy } = target;
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();

    try {
      const response = await axios.get(url, {
        timeout: this.timeoutMs,
        proxy: false,
        // 不跟随 302 跳转：未登录跳登录页不应被误判为隧道 200 正常
        maxRedirects: 0,
        validateStatus: () => true,
        httpsAgent: this.getAgent(proxy),
      });
      const ok = response.status >= 200 && response.status < 300;
      const result: VpnProbeResult = {
        ok,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        statusCode: response.status,
        error: ok ? undefined : `HTTP ${response.status}`,
      };
      if (this.lastResultKey === target.key) {
        this.lastResult = result;
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const errorCode =
        typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined;
      const result: VpnProbeResult = {
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        statusCode: null,
        error: message,
        errorCode,
      };
      if (this.lastResultKey !== target.key) {
        return result;
      }
      this.lastResult = result;
      this.logger.debug(`VPN 探针失败：${message}`);
      return result;
    }
  }
}
