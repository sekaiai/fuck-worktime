import { apiRequest, createTimeoutSignal, unwrapApiData } from './request';

export type VpnAdminState =
  | 'qr_waiting'
  | 'qr_expired'
  | 'sms_waiting'
  | 'logged_in'
  | 'session_expired'
  | 'browser_unavailable';

export interface VpnAdminEvent {
  at: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface VpnAdminStatus {
  state: VpnAdminState;
  lastCheckAt: string | null;
  lastSuccessAt: string | null;
  probeLatencyMs: number | null;
  consecutiveFailures: number;
  vpnAdminEnabled: boolean;
}

export interface VpnAdminSnapshot extends VpnAdminStatus {
  mailConfigured: boolean;
  mailTo: string | null;
  qrImage: string | null;
  qrVersion: string | null;
  qrExpiresAt: string | null;
  smsAttemptsLeft: number | null;
  message: string | null;
  events: VpnAdminEvent[];
}

export interface VpnSmsSubmitResult {
  state: VpnAdminState;
  smsAttemptsLeft: number | null;
  message: string | null;
}

export interface VpnTestMailResult {
  ok: boolean;
  message: string;
}

const TOKEN_KEY = 'vpnAdminToken';

export function getVpnAdminToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function setVpnAdminToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token.trim());
  } catch {
    // ignore storage errors
  }
}

export function clearVpnAdminToken(): void {
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

async function adminRequest<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 8000,
): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getVpnAdminToken();
  if (token) {
    headers.set('X-VPN-Admin-Token', token);
  }
  const { signal, cleanup } = createTimeoutSignal(init, timeoutMs);
  try {
    const response = await apiRequest<T>(`/vpn-admin${path}`, {
      ...init,
      headers,
      signal,
    });
    return unwrapApiData<T>(response);
  } finally {
    cleanup();
  }
}

export function getVpnAdminSnapshot(): Promise<VpnAdminSnapshot> {
  return adminRequest<VpnAdminSnapshot>('/state', {}, 8000);
}

export function refreshVpnAdminQr(): Promise<{ state: VpnAdminState }> {
  return adminRequest<{ state: VpnAdminState }>('/qr/refresh', { method: 'POST' }, 15000);
}

export function submitVpnAdminSms(code: string): Promise<VpnSmsSubmitResult> {
  return adminRequest<VpnSmsSubmitResult>(
    '/sms',
    { method: 'POST', body: JSON.stringify({ code }) },
    20000,
  );
}

export function sendVpnAdminTestMail(): Promise<VpnTestMailResult> {
  return adminRequest<VpnTestMailResult>('/test-mail', { method: 'POST' }, 15000);
}
