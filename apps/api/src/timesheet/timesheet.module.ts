import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TimesheetController } from './timesheet.controller';
import { TimesheetService } from './timesheet.service';
import { AiService } from './ai/ai.service';
import { AutoFillStore } from './scheduler/auto-fill.store';
import { AutoFillRuntimeScheduler } from './scheduler/auto-fill.runtime.scheduler';
import { DingtalkModule } from '../dingtalk/dingtalk.module';
import { PushModule } from '../push/push.module';

@Module({
  imports: [ScheduleModule.forRoot(), DingtalkModule, PushModule],
  controllers: [TimesheetController],
  providers: [TimesheetService, AiService, AutoFillStore, AutoFillRuntimeScheduler],
})
export class TimesheetModule {}
