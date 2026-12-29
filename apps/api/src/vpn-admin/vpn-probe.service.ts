import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { Agent } from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';

export interface VpnProbeResult {
  ok: boolean;
  checkedAt: string;
  latencyMs: number;
  statusCode: number | null;
  error?: string;
}

const PROBE_CACHE_TTL_MS = 4000;
const PROBE_TIMEOUT_MS = 10000;

@Injectable()
export class VpnProbeService {
  private readonly logger = new Logger(VpnProbeService.name);
  private lastResult: VpnProbeResult | null = null;
  private inflight: Promise<VpnProbeResult> | null = null;

  async check(force = false): Promise<VpnProbeResult> {
    if (
      !force &&
      this.lastResult &&
      Date.now() - Date.parse(this.lastResult.checkedAt) < PROBE_CACHE_TTL_MS
    ) {
      return this.lastResult;
    }
    if (this.inflight) {
      return this.inflight;
    }
    this.inflight = this.doCheck().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doCheck(): Promise<VpnProbeResult> {
    const url = (process.env.VPN_PROBE_URL ?? '').trim() || 'https://times.gzbdgc.com.cn:8099/';
    const proxy = (process.env.VPN_PROBE_PROXY ?? process.env.TIMES_PROXY_URL ?? '')
      .trim();
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();

    try {
      const response = await axios.get(url, {
        timeout: PROBE_TIMEOUT_MS,
        proxy: false,
        validateStatus: () => true,
        httpsAgent: proxy
          ? new HttpsProxyAgent(proxy, { rejectUnauthorized: false })
          : new Agent({ rejectUnauthorized: false }),
      });
      const ok = response.status >= 200 && response.status < 400;
      const result: VpnProbeResult = {
        ok,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        statusCode: response.status,
        error: ok ? undefined : `HTTP ${response.status}`,
      };
      this.lastResult = result;
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: VpnProbeResult = {
        ok: false,
        checkedAt,
        latencyMs: Date.now() - startedAt,
        statusCode: null,
        error: message,
      };
      this.lastResult = result;
      this.logger.debug(`VPN 探针失败：${message}`);
      return result;
    }
  }
}
