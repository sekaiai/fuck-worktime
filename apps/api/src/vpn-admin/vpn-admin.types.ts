export type VpnAdminState =
  | 'qr_waiting'
  | 'qr_expired'
  | 'sms_waiting'
  | 'logged_in'
  | 'session_expired'
  | 'browser_unavailable';

export type VpnAdminEventLevel = 'info' | 'warn' | 'error';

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
  lastAlertKind: string | null;
  lastAlertAt: string | null;
  smsWaitingSince: string | null;
  events: VpnAdminEvent[];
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

export interface VpnSmsSubmitResponse {
  state: VpnAdminState;
  smsAttemptsLeft: number | null;
  message: string | null;
}

export interface VpnMailSendResult {
  ok: boolean;
  message: string;
}
