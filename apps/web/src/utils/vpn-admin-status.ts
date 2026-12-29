import type { VpnAdminState } from '../api/vpn-admin';

export type VpnStateTone = 'info' | 'success' | 'danger' | 'warning' | 'muted';

export interface VpnStateMeta {
  label: string;
  tone: VpnStateTone;
}

const STATE_META: Record<VpnAdminState, VpnStateMeta> = {
  qr_waiting: { label: '待扫码', tone: 'warning' },
  qr_expired: { label: '二维码已过期', tone: 'danger' },
  sms_waiting: { label: '待短信验证', tone: 'info' },
  logged_in: { label: '已登录', tone: 'success' },
  session_expired: { label: '会话已失效', tone: 'danger' },
  browser_unavailable: { label: '浏览器不可用', tone: 'muted' },
};

export function getVpnStateMeta(state: VpnAdminState): VpnStateMeta {
  return STATE_META[state] ?? STATE_META.browser_unavailable;
}

const POLL_DELAY_MS: Record<VpnAdminState, number> = {
  qr_waiting: 3000,
  sms_waiting: 2000,
  qr_expired: 5000,
  logged_in: 60000,
  session_expired: 30000,
  browser_unavailable: 30000,
};

export function getVpnPollDelay(state: VpnAdminState): number {
  return POLL_DELAY_MS[state] ?? 30000;
}

export function formatRelativeTime(value: string | null | undefined, now = Date.now()): string {
  if (!value) {
    return '—';
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return '—';
  }
  const seconds = Math.floor(Math.max(0, now - timestamp) / 1000);
  if (seconds < 5) {
    return '刚刚';
  }
  if (seconds < 60) {
    return `${seconds} 秒前`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} 小时前`;
  }
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) {
    return '—';
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatClock(value: string | null | undefined): string {
  if (!value) {
    return '--:--:--';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '--:--:--';
  }
  const pad = (input: number): string => String(input).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
