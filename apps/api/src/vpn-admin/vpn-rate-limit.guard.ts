import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';

interface LimitRule {
  windowMs: number;
  max: number;
  label: string;
}

const RULES: Record<string, LimitRule> = {
  '/sms': { windowMs: 60_000, max: 5, label: '验证码提交' },
  '/sms/resend': { windowMs: 60_000, max: 3, label: '验证码重发' },
  '/qr/refresh': { windowMs: 60_000, max: 6, label: '二维码刷新' },
  '/test-mail': { windowMs: 300_000, max: 3, label: '测试邮件' },
};

/** 在鉴权守卫之后执行：按 客户端 IP + 接口 维度限流。 */
@Injectable()
export class VpnRateLimitGuard implements CanActivate {
  private readonly hits = new Map<string, number[]>();

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<{
      method?: string;
      path?: string;
      originalUrl?: string;
      ip?: string;
      socket?: { remoteAddress?: string };
    }>();
    if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
      return true;
    }
    const fullPath = (request.originalUrl ?? request.path ?? '').split('?')[0];
    const ruleKey = Object.keys(RULES).find((suffix) => fullPath.endsWith(suffix));
    if (!ruleKey) {
      return true;
    }
    const rule = RULES[ruleKey];
    const ip = request.ip ?? request.socket?.remoteAddress ?? 'unknown';
    const key = `${ruleKey}:${ip}`;
    const now = Date.now();

    const list = (this.hits.get(key) ?? []).filter((t) => now - t < rule.windowMs);
    if (list.length >= rule.max) {
      throw new HttpException(
        `${rule.label}过于频繁，请稍后再试`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    list.push(now);
    this.hits.set(key, list);

    if (this.hits.size > 5000) {
      for (const [k, timestamps] of this.hits) {
        if (timestamps.every((t) => now - t >= 300_000)) {
          this.hits.delete(k);
        }
      }
    }
    return true;
  }
}
