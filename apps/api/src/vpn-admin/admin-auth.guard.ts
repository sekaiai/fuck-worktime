import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'crypto';

import { IS_PUBLIC_KEY } from './public.decorator';

@Injectable()
export class VpnAdminAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const expected = (process.env.VPN_ADMIN_TOKEN ?? '').trim();
    if (!expected) {
      throw new ServiceUnavailableException('管理台未启用：未配置 VPN_ADMIN_TOKEN');
    }

    const request = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
    }>();
    const rawHeader = request.headers?.['x-vpn-admin-token'];
    const provided = (Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? '')).trim();
    const expectedBuffer = Buffer.from(expected, 'utf-8');
    const providedBuffer = Buffer.from(provided, 'utf-8');
    if (
      expectedBuffer.length !== providedBuffer.length ||
      !timingSafeEqual(expectedBuffer, providedBuffer)
    ) {
      throw new UnauthorizedException('管理员口令错误或已失效');
    }
    return true;
  }
}
