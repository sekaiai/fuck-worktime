import { Module } from '@nestjs/common';

import { VpnAdminAuthGuard } from './admin-auth.guard';
import { VpnAdminController } from './vpn-admin.controller';
import { VpnAdminService } from './vpn-admin.service';
import { VpnAdminStore } from './vpn-admin.store';
import { VpnCdpService } from './vpn-cdp.service';
import { VpnMailerService } from './vpn-mailer.service';
import { VpnProbeService } from './vpn-probe.service';
import { VpnProtocolService } from './vpn-protocol.service';
import { VpnRateLimitGuard } from './vpn-rate-limit.guard';
import { DingtalkModule } from '../dingtalk/dingtalk.module';
import { VpnUsersController } from './vpn-users.controller';

@Module({
  imports: [DingtalkModule],
  controllers: [VpnAdminController, VpnUsersController],
  providers: [
    VpnAdminAuthGuard,
    VpnRateLimitGuard,
    VpnAdminService,
    VpnAdminStore,
    VpnCdpService,
    VpnMailerService,
    VpnProbeService,
    VpnProtocolService,
  ],
})
export class VpnAdminModule {}
