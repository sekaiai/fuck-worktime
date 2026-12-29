import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import { DingtalkStore } from '../dingtalk/dingtalk.store';
import { SubmitTimesheetDto } from './dto/submit-timesheet.dto';
import { ReportBatchDto } from './dto/report-batch.dto';
import type { ReportBatchResponse } from './dto/report-batch.dto';
import { ReportDto } from './dto/report.dto';
import { UpdateReportDto } from './dto/update-report.dto';
import { ProjectDto } from './dto/project.dto';
import { WorkTypeDto } from './dto/work-type.dto';
import { AiService } from './ai/ai.service';
import { createTimesHttpsAgent } from '../common/times-proxy';
import type { PreviousWeekContentDto } from './dto/generate-content.dto';

@Injectable()
export class TimesheetService {
  private readonly logger = new Logger(TimesheetService.name);
  private readonly timesApiBaseUrl = 'https://times.gzbdgc.com.cn:8099/prod-api';
  private readonly client: AxiosInstance = axios.create({
    timeout: 15000,
    httpsAgent: createTimesHttpsAgent(),
    // 显式禁用 axios 自带的 env 代理探测，统一由 httpsAgent 决定是否走 TIMES_PROXY_URL
    proxy: false,
    insecureHTTPParser: true,
  });
  constructor(
    private readonly dingtalkStore: DingtalkStore,
    private readonly aiService: AiService,
  ) {}

  private getAuthHeaders(token: string): { Authorization: string; Referer: string } {
    const normalized = this.normalizeToken(token);
    return {
      Authorization: `Bearer ${normalized}`,
      Referer: 'https://times.gzbdgc.com.cn:8099/hours/filling',
    };
  }

  private normalizeToken(token: string): string {
    const trimmed = token.trim().replace(/[\r\n]/g, '');
    return trimmed.startsWith('Bearer ') ? trimmed.slice(7).trim() : trimmed;
  }

  private async requestTimes<T>(
    request: () => Promise<{ data: T }>,
    fallbackMessage: string,
  ): Promise<T> {
    try {
      return (await request()).data;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`${fallbackMessage}：${message}`);
      if (!axios.isAxiosError(error)) {
        throw error;
      }
      if (error.response) {
        const payload: unknown = error.response.data;
        const upstreamMessage = this.isRecord(payload)
          ? this.getResponseMessage(payload.msg, payload.message, payload.currentMessage)
          : this.getResponseMessage(payload);
        throw new HttpException(upstreamMessage || fallbackMessage, error.response.status);
      }
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        throw new HttpException(`${fallbackMessage}：请求超时，请稍后重试。`, 504);
      }
      throw new HttpException(`${fallbackMessage}：无法连接工时服务。`, 502);
    }
  }

  private async getFlowWriteHeaders(token: string) {
    const normalized = this.normalizeToken(token);
    const users = await this.dingtalkStore.getUsersByStatus('logged_in');
    const isSigned = users.find((user) => user.token === normalized)?.isSigned;
    const headers = this.getAuthHeaders(token);
    return isSigned ? { ...headers, Cookie: `isSigned=${encodeURIComponent(isSigned)}` } : headers;
  }

  async submitTimesheet(data: SubmitTimesheetDto, token: string): Promise<unknown> {
    try {
      const response = await this.client.post(
        `${this.timesApiBaseUrl}/working/timing/report`,
        data,
        { headers: this.getAuthHeaders(token) },
      );
      return response.data;
    } catch (error) {
      this.logger.error('提交工时失败', error);
      throw error;
    }
  }

  async generateContent(
    work: string,
    days: number,
    lastWeekContents?: PreviousWeekContentDto[],
    targetWeekdays?: string[],
    minLength?: number,
    maxLength?: number,
  ): Promise<string[]> {
    if (lastWeekContents || targetWeekdays) {
      if (!lastWeekContents || !targetWeekdays || targetWeekdays.length !== days) {
        throw new BadRequestException('上周参考内容与目标星期必须完整且数量一致');
      }

      return this.aiService.generateWorkContentsFromLastWeek(
        lastWeekContents,
        targetWeekdays,
        minLength,
        maxLength,
      );
    }

    return this.aiService.generateWorkContents(work, days, minLength, maxLength);
  }

  async getProjects(token: string): Promise<ProjectDto[]> {
    const url = `${this.timesApiBaseUrl}/working/project/own-list`;
    const headers = this.getAuthHeaders(token);
    return this.requestTimes(
      () => this.client.get<ProjectDto[]>(url, { headers }),
      '获取项目列表失败',
    );
  }

  async getWorkTypes(projectId: string, token: string): Promise<WorkTypeDto[]> {
    const url = `${this.timesApiBaseUrl}/admin/working-config/v2/tree`;
    const headers = this.getAuthHeaders(token);
    return this.requestTimes(
      () => this.client.get<WorkTypeDto[]>(url, { headers, params: { projectId } }),
      '获取工时类型失败',
    );
  }

  async getWeekBoard(date: string, token: string): Promise<unknown> {
    return this.requestTimes(
      () => this.client.get(
        `${this.timesApiBaseUrl}/working/timing/week-board`,
        { headers: this.getAuthHeaders(token), params: { date } },
      ),
      '获取周工时看板失败',
    );
  }

  async getTimingList(
    query: Record<string, string | undefined>,
    token: string,
  ): Promise<unknown> {
    const { reportStartTime, reportEndTime } = query;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    const params = { ...query };
    if (typeof reportStartTime === 'string' && dateOnly.test(reportStartTime)) {
      params.reportStartTime = `${reportStartTime} 00:00:00`;
    }
    if (typeof reportEndTime === 'string' && dateOnly.test(reportEndTime)) {
      params.reportEndTime = `${reportEndTime} 23:59:59`;
    }

    return this.requestTimes(
      () => this.client.get(
        `${this.timesApiBaseUrl}/working/timing/list`,
        { headers: this.getAuthHeaders(token), params },
      ),
      '获取工时记录失败',
    );
  }

  async revokeReport(token: string, id: string): Promise<unknown> {
    return this.requestTimes(
      () => this.client.post(
        `${this.timesApiBaseUrl}/working/timing/revoke`,
        null,
        { headers: this.getAuthHeaders(token), params: { id } },
      ),
      '撤回工时失败',
    );
  }

  async getReportFlowTask(token: string, id: string): Promise<unknown> {
    return this.requestTimes(
      () => this.client.get(
        `${this.timesApiBaseUrl}/working-timing/flow/${encodeURIComponent(id)}`,
        { headers: this.getAuthHeaders(token) },
      ),
      '获取提交流程失败',
    );
  }

  async getReportFlowButtons(token: string, taskId: string): Promise<unknown> {
    return this.requestTimes(
      () => this.client.get(
        `${this.timesApiBaseUrl}/working-timing/flow/buttons`,
        { headers: this.getAuthHeaders(token), params: { taskId } },
      ),
      '获取提交按钮失败',
    );
  }

  async handleReportFlow(
    token: string,
    body: unknown,
  ): Promise<unknown> {
    const headers = await this.getFlowWriteHeaders(token);
    return this.requestTimes(
      () => this.client.post(
        `${this.timesApiBaseUrl}/working-timing/flow/handle`,
        body,
        { headers },
      ),
      '重新提交工时失败',
    );
  }

  async deleteReport(
    token: string,
    id: string,
  ): Promise<unknown> {
    const headers = await this.getFlowWriteHeaders(token);
    return this.requestTimes(
      () => this.client.post(
        `${this.timesApiBaseUrl}/working/timing/delete/${encodeURIComponent(id)}`,
        null,
        { headers },
      ),
      '删除工时失败',
    );
  }

  async reportBatch(data: ReportBatchDto, token: string): Promise<ReportBatchResponse> {
    const url = `${this.timesApiBaseUrl}/working/timing/reportBatch`;
    const headers = this.getAuthHeaders(token);

    try {
      const response = await this.client.post<unknown>(url, data, { headers });
      return this.normalizeReportBatchResponse(response.data, response.status);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`批量提交工时失败：${message}`);
      return this.normalizeReportBatchError(error);
    }
  }

  private async postReport(
    data: unknown,
    token: string,
  ): Promise<{ payload: unknown; status: number }> {
    const url = `${this.timesApiBaseUrl}/working/timing/report`;
    const headers = this.getAuthHeaders(token);
    const response = await this.client.post<unknown>(url, data, { headers });
    return { payload: response.data, status: response.status };
  }

  private normalizeReportBatchResponse(payload: unknown, status: number): ReportBatchResponse {
    const record = this.isRecord(payload) ? payload : null;
    const isHttpError = status < 200 || status >= 300;
    const code = isHttpError
      ? status
      : typeof record?.code === 'number'
        ? record.code
        : 200;
    const msg = this.getResponseMessage(record?.msg, record?.message, record?.currentMessage) ||
      (this.isReportSuccessCode(code) ? '提交成功' : `批量提交失败（${code}）`);
    const data = record && 'data' in record ? record.data ?? null : payload ?? null;

    return { code, msg, data };
  }

  private normalizeReportBatchError(error: unknown): ReportBatchResponse {
    if (axios.isAxiosError(error)) {
      const isTimeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
      if (isTimeout) {
        return {
          code: 504,
          msg: '批量提交工时请求超时，请稍后重试。',
          data: null,
        };
      }

      if (!error.response) {
        return {
          code: 502,
          msg: '无法连接 gzbdgc 上游，请稍后重试。',
          data: null,
        };
      }

      const status = error.response?.status ?? 502;
      return this.normalizeReportBatchResponse(
        error.response?.data ?? null,
        status,
      );
    }

    return {
      code: 502,
      msg: '提交工时失败，请稍后重试。',
      data: null,
    };
  }

  private isReportSuccessCode(code: number): boolean {
    return code === 200 || code === 0;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  private getResponseMessage(...values: unknown[]): string {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) {
        return value;
      }
    }

    return '';
  }

  async report(data: ReportDto, token: string): Promise<unknown> {
    try {
      const response = await this.postReport(data, token);
      return response.payload;
    } catch (error) {
      this.logger.error('提交单条工时失败', error);
      throw error;
    }
  }

  async updateReport(token: string, id: string, dto: UpdateReportDto): Promise<unknown> {
    const url = `${this.timesApiBaseUrl}/working/timing/report/${encodeURIComponent(id)}`;
    const response = await this.client.put(url, { ...dto, id }, { headers: this.getAuthHeaders(token) });
    return response.data;
  }

}
