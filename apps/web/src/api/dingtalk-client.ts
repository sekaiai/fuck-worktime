import { ApiError, apiRequest, timeoutSignal } from './request';

export interface QrcodeResult {
  taskId: string;
  qrcode: string;
  loginState: 'qrcode' | 'auto_login';
}

export interface LoginStatusResult {
  status:
    | 'waiting'
    | 'scanned'
    | 'processing'
    | 'success'
    | 'disabled'
    | 'timeout'
    | 'error'
    | 'not_found';
  userId?: string | null;
  token?: string | null;
}

export type UserLoginStatus = 'logged_in' | 'refreshing' | 'expired';

export interface UserByUserIdResult {
  userId: string;
  token: string | null;
  nickname: string;
  phone: string;
  department: string;
  updatedAt: string;
  status: UserLoginStatus;
}

export async function getQrcode(): Promise<QrcodeResult> {
  const response = await apiRequest<{
    taskId: string;
    qrcode?: string;
    qrcodeBase64?: string;
    loginState?: 'qrcode' | 'auto_login';
  }>('/dingtalk/qrcode', { signal: timeoutSignal(LOGIN_FLOW_TIMEOUT_MS) });

  if (response.code !== 200 || !response.data?.taskId) {
    throw new ApiError(response.msg || '获取二维码失败。', response.code);
  }

  return {
    taskId: response.data.taskId,
    qrcode: response.data.qrcode ?? response.data.qrcodeBase64 ?? '',
    loginState: response.data.loginState ?? 'qrcode',
  };
}

export async function pollStatus(taskId: string): Promise<LoginStatusResult> {
  const response = await apiRequest<LoginStatusResult>(
    `/dingtalk/status?taskId=${encodeURIComponent(taskId)}`,
  );
  if (response.code !== 200 || !response.data?.status) {
    throw new ApiError(response.msg || '查询登录状态失败。', response.code);
  }
  return response.data;
}

const LOGIN_FLOW_TIMEOUT_MS = 90_000;
const USER_VALIDATION_TIMEOUT_MS = 15_000;

export async function getUserByUserId(userId: string) {
  return apiRequest<UserByUserIdResult | null>(
    `/dingtalk/user?userId=${encodeURIComponent(userId)}`,
    { signal: timeoutSignal(USER_VALIDATION_TIMEOUT_MS) },
  );
}

// 手机号登录已停用：登录页入口与 auth store 均已注释，恢复时一并还原。
// export async function getUserByPhone(phone: string) {
//   return apiRequest<UserByUserIdResult | null>(
//     `/dingtalk/user-by-phone?phone=${encodeURIComponent(phone)}`,
//     { signal: timeoutSignal(LOGIN_FLOW_TIMEOUT_MS) },
//   );
// }
