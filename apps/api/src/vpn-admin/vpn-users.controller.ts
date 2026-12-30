import { BadRequestException, Body, Controller, Delete, Get, Header, NotFoundException, Param, Patch, UseGuards } from '@nestjs/common';

import { DingtalkService } from '../dingtalk/dingtalk.service';
import { DingtalkStore, type UserAdminAction } from '../dingtalk/dingtalk.store';
import { VpnAdminAuthGuard } from './admin-auth.guard';
import { VpnRateLimitGuard } from './vpn-rate-limit.guard';

const ACTIONS: UserAdminAction[] = ['force_relogin', 'disable', 'enable'];

@Controller('vpn-admin/users')
@UseGuards(VpnAdminAuthGuard, VpnRateLimitGuard)
export class VpnUsersController {
  constructor(
    private readonly store: DingtalkStore,
    private readonly service: DingtalkService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.store.listAdminUsers();
  }

  @Patch(':userId')
  async update(@Param('userId') userId: string, @Body() body: { action?: string }) {
    const action = body?.action as UserAdminAction;
    if (!ACTIONS.includes(action)) throw new BadRequestException('不支持的操作');
    try {
      await this.service.manageUser(userId, action);
      return { ok: true };
    } catch (error) {
      if (error instanceof Error && error.message.includes('不存在')) throw new NotFoundException(error.message);
      throw error;
    }
  }

  @Delete(':userId')
  async remove(@Param('userId') userId: string) {
    try {
      await this.service.manageUser(userId, 'delete');
      return { ok: true };
    } catch (error) {
      if (error instanceof Error && error.message.includes('不存在')) throw new NotFoundException(error.message);
      throw error;
    }
  }
}
