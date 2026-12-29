import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';

import type { VpnMailSendResult } from './vpn-admin.types';

const SEND_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1500;

// QQ 邮箱 SMTP 默认配置：仅发信账号（MAIL_USER）与授权码（MAIL_PASS）需要配置
const SMTP_HOST = 'smtp.qq.com';
const SMTP_PORT = 587;
const SMTP_SECURE = false;
const DEFAULT_MAIL_USER = 'am@logacg.com';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class VpnMailerService {
  private readonly logger = new Logger(VpnMailerService.name);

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
    return this.user;
  }

  isConfigured(): boolean {
    return Boolean(this.user && this.pass);
  }

  private createTransport() {
    return nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: { user: this.user, pass: this.pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }

  async send(subject: string, text: string): Promise<VpnMailSendResult> {
    if (!this.isConfigured()) {
      return { ok: false, message: '邮件未配置（请设置 MAIL_PASS 授权码）' };
    }
    const transporter = this.createTransport();
    let lastError = '';
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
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
        this.logger.warn(`发送邮件失败（第 ${attempt} 次）：${lastError}`);
        if (attempt < SEND_ATTEMPTS) {
          await sleep(RETRY_DELAY_MS);
        }
      }
    }
    return { ok: false, message: `发送邮件失败：${lastError}` };
  }
}
