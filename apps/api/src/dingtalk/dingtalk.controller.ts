import { Controller, Get, Query, ServiceUnavailableException } from '@nestjs/common';

import { GetUserQueryDto } from './dto/user-info.dto';
import { DingtalkService, UserDisabledError, UserSessionValidationError } from './dingtalk.service';
import { getChineseErrorMessage } from '../common/response-message';

@Controller('dingtalk')
export class DingtalkController {
  constructor(private readonly dingtalkService: DingtalkService) {}

  @Get('qrcode')
  async getQrcode(@Query('userId') userId?: string) {
    try {
      const result = await this.dingtalkService.getQrcode(userId);
      return { code: 200, msg: '操作成功', data: result };
    } catch (error) {
      return {
        code: 500,
        msg: getChineseErrorMessage(error, '获取二维码失败'),
        data: null,
      };
    }
  }

  @Get('status')
  getStatus(@Query('taskId') taskId: string) {
    if (!taskId) {
      return { code: 400, msg: '任务标识不能为空', data: null };
    }
    const result = this.dingtalkService.getStatus(taskId);
    // 状态轮询接口不向客户端下发 token，登录成功后由 /user 接口提供
    return {
      code: 200,
      msg: '操作成功',
      data: {
        status: result.status,
        userId: result.userId,
      },
    };
  }

  @Get('user')
  async getUser(@Query() dto: GetUserQueryDto) {
    try {
      const result = await this.dingtalkService.getUserByUserId(dto.userId);
      if (!result) {
        return { code: 404, msg: '用户不存在', data: null };
      }
      return { code: 200, msg: '操作成功', data: result };
    } catch (error) {
      if (error instanceof UserSessionValidationError) {
        throw new ServiceUnavailableException(error.message);
      }
      if (error instanceof UserDisabledError) {
        return { code: 403, msg: error.message, data: null };
      }
      return {
        code: 500,
        msg: getChineseErrorMessage(error, '获取用户信息失败'),
        data: null,
      };
    }
  }

  // 手机号登录接口已停用：前端登录页的手机号入口同步注释，防止继续暴露手机号查询能力。
  // 恢复时取消本段注释，并还原 import 中的 GetUserByPhoneQueryDto。
  // @Get('user-by-phone')
  // async getUserByPhone(@Query() dto: GetUserByPhoneQueryDto) {
  //   try {
  //     const result = await this.dingtalkService.getUserByPhone(dto.phone);
  //     if (!result) {
  //       return { code: 404, msg: '未找到对应手机号的登录数据', data: null };
  //     }
  //     return { code: 200, msg: '操作成功', data: result };
  //   } catch (error) {
  //     return {
  //       code: 500,
  //       msg: getChineseErrorMessage(error, '根据手机号获取用户信息失败'),
  //       data: null,
  //     };
  //   }
  // }
}
