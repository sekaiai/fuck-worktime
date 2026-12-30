import { Injectable, Logger } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as path from 'path';

import type { VpnAdminPersistedState } from './vpn-admin.types';

export const DEFAULT_VPN_ADMIN_STATE: VpnAdminPersistedState = {
  state: 'session_expired',
  lastCheckAt: null,
  lastSuccessAt: null,
  probeLatencyMs: null,
  consecutiveFailures: 0,
  alertCooldowns: {},
  lastAlertAt: null,
  lastFailureKind: null,
  lastFailureDetail: null,
  lastAlertError: null,
  smsWaitingSince: null,
  events: [],
};

@Injectable()
export class VpnAdminStore {
  private readonly logger = new Logger(VpnAdminStore.name);
  private writeChain: Promise<void> = Promise.resolve();

  private get dataDir(): string {
    return path.resolve(__dirname, '..', '..', 'data', 'vpn-admin');
  }

  private get filePath(): string {
    return path.join(this.dataDir, 'status.json');
  }

  async load(): Promise<{ state: VpnAdminPersistedState; existed: boolean }> {
    try {
      const content = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(content) as Partial<VpnAdminPersistedState> & {
        lastAlertKind?: string | null;
      };
      const alertCooldowns: Record<string, string> = {};
      if (parsed.alertCooldowns && typeof parsed.alertCooldowns === 'object') {
        for (const [kind, at] of Object.entries(parsed.alertCooldowns)) {
          if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) {
            alertCooldowns[kind] = at;
          }
        }
      }
      // 兼容旧版单槽位持久化字段
      if (parsed.lastAlertKind && parsed.lastAlertAt && !alertCooldowns[parsed.lastAlertKind]) {
        alertCooldowns[parsed.lastAlertKind] = parsed.lastAlertAt;
      }
      const merged: VpnAdminPersistedState = {
        ...DEFAULT_VPN_ADMIN_STATE,
        ...parsed,
        alertCooldowns,
        events: Array.isArray(parsed.events) ? parsed.events.slice(-30) : [],
      };
      delete (merged as Partial<VpnAdminPersistedState> & { lastAlertKind?: string | null }).lastAlertKind;
      return { state: merged, existed: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.logger.warn(`读取 VPN 管理台状态失败，使用默认状态：${String(error)}`);
      }
      return { state: { ...DEFAULT_VPN_ADMIN_STATE, alertCooldowns: {}, events: [] }, existed: false };
    }
  }

  save(state: VpnAdminPersistedState): Promise<void> {
    const payload = JSON.stringify(state, null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        await fs.mkdir(this.dataDir, { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        await fs.writeFile(tmpPath, payload, 'utf-8');
        await fs.rename(tmpPath, this.filePath);
      })
      .catch((error) => {
        this.logger.warn(`保存 VPN 管理台状态失败：${String(error)}`);
      });
    return this.writeChain;
  }
}
