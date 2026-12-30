import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TimesheetController } from './timesheet.controller';
import { TimesheetAuthGuard } from './timesheet-auth.guard';
import { TimesheetService } from './timesheet.service';
import { AiService } from './ai/ai.service';
import { AutoFillStore } from './scheduler/auto-fill.store';
import { AutoFillRuntimeScheduler } from './scheduler/auto-fill.runtime.scheduler';
import { DingtalkModule } from '../dingtalk/dingtalk.module';
import { PushModule } from '../push/push.module';

@Module({
  imports: [
    ScheduleModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ cronJobs: config.get('SCHEDULE_ENABLED') !== 'false' }),
    }),
    DingtalkModule,
    PushModule,
  ],
  controllers: [TimesheetController],
  providers: [TimesheetService, TimesheetAuthGuard, AiService, AutoFillStore, AutoFillRuntimeScheduler],
})
export class TimesheetModule {}
