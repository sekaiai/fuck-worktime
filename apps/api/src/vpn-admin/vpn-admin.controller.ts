import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { SubmitSmsDto } from './dto/submit-sms.dto';
import { Public } from './public.decorator';
import { VpnAdminAuthGuard } from './admin-auth.guard';
import { VpnRateLimitGuard } from './vpn-rate-limit.guard';
import { VpnAdminService } from './vpn-admin.service';
import type {
  VpnAdminSnapshot,
  VpnAdminState,
  VpnAdminStatus,
  VpnMailSendResult,
  VpnSmsSubmitResponse,
} from './vpn-admin.types';

@Controller('vpn-admin')
@UseGuards(VpnAdminAuthGuard, VpnRateLimitGuard)
export class VpnAdminController {
  constructor(private readonly vpnAdminService: VpnAdminService) {}

  @Public()
  @Get('status')
  @Header('Cache-Control', 'no-store')
  getStatus(): VpnAdminStatus {
    return this.vpnAdminService.getStatus();
  }

  @Get('state')
  @Header('Cache-Control', 'no-store')
  getSnapshot(): Promise<VpnAdminSnapshot> {
    return this.vpnAdminService.getSnapshot();
  }

  @Post('qr/refresh')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async refreshQr(): Promise<{ state: VpnAdminState }> {
    const state = await this.vpnAdminService.refreshQr();
    return { state };
  }

  @Post('sms')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async submitSms(@Body() dto: SubmitSmsDto): Promise<VpnSmsSubmitResponse> {
    return this.vpnAdminService.submitSms(dto.code);
  }

  @Post('sms/resend')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  resendSms(): Promise<{ ok: boolean; message: string | null }> {
    return this.vpnAdminService.resendSms();
  }

  @Post('test-mail')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  testMail(): Promise<VpnMailSendResult> {
    return this.vpnAdminService.testMail();
  }
}
