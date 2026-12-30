export type VpnAdminState =
  | 'qr_waiting'
  | 'qr_expired'
  | 'sms_waiting'
  | 'logged_in'
  | 'session_expired'
  | 'browser_unavailable';

export type VpnAdminEventLevel = 'info' | 'warn' | 'error';
export type VpnAdminFailureKind = 'invalid_sid' | 'connection';
export type VpnAlertKind = 'session_expired' | 'connection_error' | 'qr_expired' | 'sms_timeout' | 'recovered';

export interface VpnAdminEvent {
  at: string;
  level: VpnAdminEventLevel;
  text: string;
}

export interface VpnAdminPersistedState {
  state: VpnAdminState;
  lastCheckAt: string | null;
  lastSuccessAt: string | null;
  probeLatencyMs: number | null;
  consecutiveFailures: number;
  /** 各告警类型最近一次「发送成功」的时间（ISO），用于独立冷却 */
  alertCooldowns: Record<string, string>;
  /** 最近一次告警邮件发送成功时间 */
  lastAlertAt: string | null;
  lastFailureKind?: VpnAdminFailureKind | null;
  lastFailureDetail?: string | null;
  lastAlertError?: string | null;
  smsWaitingSince: string | null;
  events: VpnAdminEvent[];
}

export interface VpnAdminStatus {
  state: VpnAdminState;
  lastCheckAt: string | null;
  probeStale: boolean;
  lastSuccessAt: string | null;
  probeLatencyMs: number | null;
  consecutiveFailures: number;
  lastFailureKind?: VpnAdminFailureKind | null;
  lastFailureDetail?: string | null;
  vpnAdminEnabled: boolean;
  /** VPN 驱动：protocol 纯协议 zju-connect，cdp 旧图形容器 */
  driver: 'protocol' | 'cdp';
}

export interface VpnAdminSnapshot extends VpnAdminStatus {
  mailConfigured: boolean;
  mailTo: string | null;
  /** 脱敏手机号提示（仅纯协议短信阶段提供） */
  smsPhoneHint?: string | null;
  qrImage: string | null;
  qrVersion: string | null;
  qrExpiresAt: string | null;
  /** 短信验证超时截止时刻（ISO），非 sms_waiting 时为 null */
  smsExpiresAt: string | null;
  /** 最近一次会话失效告警邮件发送成功时间（ISO） */
  sessionExpiredAlertAt: string | null;
  smsAttemptsLeft: number | null;
  message: string | null;
  events: VpnAdminEvent[];
}

export interface VpnSmsSubmitResponse {
  state: VpnAdminState;
  smsAttemptsLeft: number | null;
  message: string | null;
}

export interface VpnMailSendResult {
  ok: boolean;
  message: string;
}
