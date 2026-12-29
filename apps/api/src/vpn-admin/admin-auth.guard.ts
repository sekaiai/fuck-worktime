import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'crypto';

import { IS_PUBLIC_KEY } from './public.decorator';

export const DEFAULT_PLACEHOLDER_ADMIN_TOKEN = 'change-me-admin-token';

export function isAdminTokenConfigured(): boolean {
  const token = (process.env.VPN_ADMIN_TOKEN ?? '').trim();
  return Boolean(token && token !== DEFAULT_PLACEHOLDER_ADMIN_TOKEN);
}

const AUTH_FAIL_WINDOW_MS = 10 * 60_000;
const AUTH_FAIL_MAX = 20;

@Injectable()
export class VpnAdminAuthGuard implements CanActivate {
  private readonly failuresByIp = new Map<string, number[]>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    if (!isAdminTokenConfigured()) {
      throw new ServiceUnavailableException(
        '管理台未启用：请配置非默认占位值的 VPN_ADMIN_TOKEN',
      );
    }

    const request = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
      ip?: string;
      socket?: { remoteAddress?: string };
    }>();
    const ip = request.ip ?? request.socket?.remoteAddress ?? 'unknown';
    this.pruneFailures(ip);

    const expected = (process.env.VPN_ADMIN_TOKEN ?? '').trim();
    const rawHeader = request.headers?.['x-vpn-admin-token'];
    const provided = (Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? '')).trim();
    const expectedBuffer = Buffer.from(expected, 'utf-8');
    const providedBuffer = Buffer.from(provided, 'utf-8');
    if (
      expectedBuffer.length !== providedBuffer.length ||
      !timingSafeEqual(expectedBuffer, providedBuffer)
    ) {
      const list = this.failuresByIp.get(ip) ?? [];
      list.push(Date.now());
      this.failuresByIp.set(ip, list);
      if (list.length > AUTH_FAIL_MAX) {
        throw new HttpException('口令错误次数过多，请 10 分钟后再试', HttpStatus.TOO_MANY_REQUESTS);
      }
      throw new UnauthorizedException('管理员口令错误或已失效');
    }

    this.failuresByIp.delete(ip);
    return true;
  }

  private pruneFailures(ip: string): void {
    const now = Date.now();
    const list = (this.failuresByIp.get(ip) ?? []).filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
    if (list.length) {
      this.failuresByIp.set(ip, list);
    } else {
      this.failuresByIp.delete(ip);
    }
    if (this.failuresByIp.size > 5000) {
      this.failuresByIp.clear();
    }
  }
}
