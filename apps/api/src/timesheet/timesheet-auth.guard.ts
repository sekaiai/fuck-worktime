import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { DingtalkStore } from '../dingtalk/dingtalk.store';

@Injectable()
export class TimesheetAuthGuard implements CanActivate {
  constructor(private readonly dingtalkStore: DingtalkStore) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
      query?: { userId?: unknown };
      body?: { userId?: unknown };
    }>();
    const raw = request.headers?.['x-gzdata-token'];
    const token = (Array.isArray(raw) ? raw[0] : raw ?? '').trim();
    if (!token) throw new UnauthorizedException('登录已失效，请重新登录');
    const record = await this.dingtalkStore.getUserByToken(token);
    if (record?.disabled) throw new ForbiddenException('账号已停用，请联系管理员。');
    if (!record || record.status !== 'logged_in') throw new UnauthorizedException('登录已失效，请重新登录');
    for (const target of [request.query?.userId, request.body?.userId]) {
      if (target !== undefined && target !== record.userId) {
        throw new ForbiddenException('无法访问其他用户的工时配置');
      }
    }
    return true;
  }
}
