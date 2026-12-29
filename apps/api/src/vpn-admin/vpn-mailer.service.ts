import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

import type { VpnMailSendResult } from './vpn-admin.types';

/** 初次失败后最多再重试 2 次，退避分别为 2s、5s */
const RETRY_DELAYS_MS = [2000, 5000];

// QQ 邮箱 SMTP 默认配置：仅发信账号（MAIL_USER）与授权码（MAIL_PASS）需要配置
const SMTP_HOST = 'smtp.qq.com';
const SMTP_PORT = 587;
const SMTP_SECURE = false;
const DEFAULT_MAIL_USER = 'am@logacg.com';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class VpnMailerService implements OnModuleDestroy {
  private readonly logger = new Logger(VpnMailerService.name);
  private transporter: { key: string; instance: Transporter } | null = null;

  /** 发信账号，默认 am@logacg.com；收件人默认同为发信账号 */
  get user(): string {
    return (process.env.MAIL_USER ?? '').trim() || DEFAULT_MAIL_USER;
  }

  /** QQ 邮箱授权码（不是登录密码） */
  get pass(): string {
    return (process.env.MAIL_PASS ?? '').trim();
  }

  get recipients(): string[] {
    return [this.user];
  }

  get primaryRecipient(): string | null {
    return this.user || null;
  }

  isConfigured(): boolean {
    return Boolean(this.user && this.pass);
  }

  onModuleDestroy(): void {
    try {
      this.transporter?.instance.close();
    } catch {
      // ignore
    }
    this.transporter = null;
  }

  private getTransporter(): Transporter {
    const key = `${this.user}:${this.pass}`;
    if (this.transporter?.key === key) {
      return this.transporter.instance;
    }
    this.transporter?.instance.close();
    const instance = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: { user: this.user, pass: this.pass },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000,
    });
    this.transporter = { key, instance };
    return instance;
  }

  async send(subject: string, text: string): Promise<VpnMailSendResult> {
    if (!this.isConfigured()) {
      return { ok: false, message: '邮件未配置（请设置 MAIL_PASS 授权码）' };
    }
    const transporter = this.getTransporter();
    let lastError = '';
    for (let attempt = 0; ; attempt += 1) {
      try {
        await transporter.sendMail({
          from: this.user,
          to: this.recipients,
          subject,
          text,
        });
        return { ok: true, message: `邮件已发送至 ${this.recipients.join(', ')}` };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.logger.warn(`发送邮件失败（第 ${attempt + 1} 次）：${lastError}`);
        if (attempt >= RETRY_DELAYS_MS.length) {
          break;
        }
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    return { ok: false, message: `发送邮件失败：${lastError}` };
  }
}
