import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';

import type { VpnMailSendResult } from './vpn-admin.types';

const SEND_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class VpnMailerService {
  private readonly logger = new Logger(VpnMailerService.name);

  get recipients(): string[] {
    return (process.env.MAIL_TO ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  get primaryRecipient(): string | null {
    return this.recipients[0] ?? null;
  }

  isConfigured(): boolean {
    return Boolean(
      (process.env.SMTP_HOST ?? '').trim() &&
        (process.env.MAIL_FROM ?? '').trim() &&
        this.recipients.length > 0,
    );
  }

  private createTransport() {
    const port = Number(process.env.SMTP_PORT ?? 465) || 465;
    const secureRaw = (process.env.SMTP_SECURE ?? 'true').trim().toLowerCase();
    const user = (process.env.SMTP_USER ?? '').trim();
    const pass = process.env.SMTP_PASS ?? '';
    return nodemailer.createTransport({
      host: (process.env.SMTP_HOST ?? '').trim(),
      port,
      secure: secureRaw !== 'false' && secureRaw !== '0',
      auth: user ? { user, pass } : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }

  async send(subject: string, text: string): Promise<VpnMailSendResult> {
    if (!this.isConfigured()) {
      return { ok: false, message: '邮件未配置（缺少 SMTP_HOST / MAIL_FROM / MAIL_TO）' };
    }
    const transporter = this.createTransport();
    let lastError = '';
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
      try {
        await transporter.sendMail({
          from: (process.env.MAIL_FROM ?? '').trim(),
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
