import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { SubmitSmsDto } from './dto/submit-sms.dto';
import { Public } from './public.decorator';
import { VpnAdminAuthGuard } from './admin-auth.guard';
import { VpnAdminService } from './vpn-admin.service';
import type {
  VpnAdminSnapshot,
  VpnAdminState,
  VpnAdminStatus,
  VpnMailSendResult,
  VpnSmsSubmitResponse,
} from './vpn-admin.types';

const SMS_RATE_LIMIT_WINDOW_MS = 60_000;
const SMS_RATE_LIMIT_MAX_ATTEMPTS = 5;

@Controller('vpn-admin')
@UseGuards(VpnAdminAuthGuard)
export class VpnAdminController {
  private readonly smsAttemptTimestamps: number[] = [];

  constructor(private readonly vpnAdminService: VpnAdminService) {}

  @Public()
  @Get('status')
  getStatus(): VpnAdminStatus {
    return this.vpnAdminService.getStatus();
  }

  @Get('state')
  getSnapshot(): Promise<VpnAdminSnapshot> {
    return this.vpnAdminService.getSnapshot();
  }

  @Post('qr/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshQr(): Promise<{ state: VpnAdminState }> {
    const state = await this.vpnAdminService.refreshQr();
    return { state };
  }

  @Post('sms')
  @HttpCode(HttpStatus.OK)
  async submitSms(@Body() dto: SubmitSmsDto): Promise<VpnSmsSubmitResponse> {
    this.assertSmsRateLimit();
    return this.vpnAdminService.submitSms(dto.code);
  }

  @Post('test-mail')
  @HttpCode(HttpStatus.OK)
  testMail(): Promise<VpnMailSendResult> {
    return this.vpnAdminService.testMail();
  }

  private assertSmsRateLimit(): void {
    const now = Date.now();
    while (
      this.smsAttemptTimestamps.length > 0 &&
      now - this.smsAttemptTimestamps[0] > SMS_RATE_LIMIT_WINDOW_MS
    ) {
      this.smsAttemptTimestamps.shift();
    }
    if (this.smsAttemptTimestamps.length >= SMS_RATE_LIMIT_MAX_ATTEMPTS) {
      throw new HttpException('验证码提交过于频繁，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.smsAttemptTimestamps.push(now);
  }
}
