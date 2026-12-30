import { randomUUID } from 'crypto';

import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';

import { DingtalkStore, type DingtalkUserRecord, type UserAdminAction } from './dingtalk.store';
import { type DingtalkLoginStatus, type UserInfoData } from './dto/user-info.dto';
import { TimesClient } from '../user/times.client';
import { getBrowserProxy } from '../common/times-proxy';

interface DingAuthResponse {
  msg: string;
  code: number;
  isSigned?: string | number;
  userId: string;
  token: string;
}

type DingAuthResult = { userId: string; token: string } | 'error' | 'disabled' | null;

interface LoginSession {
  taskId: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  status: 'waiting' | 'processing' | 'scanned' | 'success' | 'timeout' | 'error' | 'disabled';
  userId: string | null;
  token: string | null;
  createdAt: number;
}

interface QrcodeResponseWaiter {
  promise: Promise<void>;
  dispose: () => void;
}

export class UserSessionValidationError extends Error {}
export class UserDisabledError extends Error {}

@Injectable()
export class DingtalkService {
  private readonly logger = new Logger(DingtalkService.name);
  private readonly sessions = new Map<string, LoginSession>();
  private readonly tokenRefreshPromises = new Map<string, Promise<string | null>>();
  private readonly userInfoCache = new Map<string, { data: UserInfoData; at: number }>();
  private qrcodeInitializations = 0;
  // ponytail: 180s 覆盖移动端"保存二维码→切钉钉→长按识别→确认→切回"全程，实测不够再调
  private readonly TIMEOUT_MS = 180000;
  // ponytail: 60s 内重复的 /user 直接返回缓存，页面刷新场景毫秒级恢复，不再触发上游验证
  private readonly USER_INFO_CACHE_TTL_MS = 60_000;
  // ponytail: 重登 55s + getInfo 8s×2 ≈ 71s，必须压在前端 90s 超时之内
  private readonly REFRESH_DING_AUTH_TIMEOUT_MS = 55_000;
  private readonly LOGIN_BUTTON_SELECTORS = [
    '.app-page-curr div.module-confirm-button.base-comp-button.base-comp-button-type-primary:has-text("立即登录")',
    '.app-page-curr div.module-confirm-button:has-text("立即登录")'
  ];
  private readonly LOGGED_IN_TITLE_SELECTOR = '.app-page.app-page-curr .module-confirm-title';
  private readonly LOGIN_PAGE_STATE_TIMEOUT_MS = 10000;
  private readonly DINGTALK_AUTH_URL =
    'https://login.dingtalk.com/oauth2/challenge.htm?redirect_uri=https://times.gzbdgc.com.cn:8099/ding-talk-login&response_type=code&client_id=dinghuioeftyp2slxrcf&scope=openid&prompt=consent';

  constructor(
    private readonly dingtalkStore: DingtalkStore,
    private readonly timesClient: TimesClient,
  ) {}

  /**
   * 获取钉钉登录二维码
   * @returns 返回任务 ID、二维码 Base64 数据和登录状态
   *
   * 流程说明：
   * 1. 启动浏览器并隐藏自动化特征
   * 2. 创建页面，注册 ding-auth 响应监听（必须在任何导航之前）
   * 3. 导航到钉钉授权页
   * 4. 等待登录确认页或二维码请求，判定当前登录状态
   * 5. 如未登录，等待二维码渲染并截取
   * 6. 如已登录，点击按钮跳转，等待 ding-auth 响应
   * 7. 保存 userId、token 和钉钉 cookie 到本地 JSON
   */
  async getQrcode(userId?: string): Promise<{ taskId: string; qrcodeBase64: string; loginState: 'qrcode' | 'auto_login' }> {
    const taskId = randomUUID();
    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let page: Page | null = null;
    let sessionRegistered = false;
    this.qrcodeInitializations += 1;

    try {
      // ============================================
      // 步骤 1: 启动浏览器
      // ============================================
      this.logger.log('[步骤1] 启动浏览器');
      const browserProxy = getBrowserProxy();
      browser = await chromium.launch({
        headless: true,
        ...(browserProxy ? { proxy: browserProxy } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
        ],
      });

      // ============================================
      // 步骤 2: 创建浏览器上下文
      // ============================================
      this.logger.log('[步骤2] 创建浏览器上下文');
      context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      });

      // 尝试恢复该用户在钉钉侧的登录态，减少重复扫码。
      await this.applyStoredCookies(context, userId);

      // 注入反检测脚本：移除 navigator.webdriver 属性
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });

      // ============================================
      // 步骤 3: 创建页面，并立即注册 ding-auth 响应监听
      // ============================================
      // ⚠️ 关键：必须在任何导航之前注册监听，否则会错过 ding-auth 响应
      this.logger.log('[步骤3] 创建页面并注册 ding-auth 监听');
      page = await context.newPage();

      // 创建 Promise 用于捕获 ding-auth 响应
      const dingAuthPromise = this.createDingAuthPromise(page, context, taskId);
      // 必须在导航前注册，否则二维码请求可能在页面加载期间已完成。
      const qrcodeResponseWaiter = this.createQrcodeResponseWaiter(page);

      // ============================================
      // 步骤 4: 导航到钉钉授权页
      // ============================================
      this.logger.log('[步骤4] 导航到钉钉授权页');
      await page.goto(this.DINGTALK_AUTH_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 10000,
      });

      // ============================================
      // 步骤 5: 并行等待登录确认页或二维码请求
      // ============================================
      this.logger.log('[步骤5] 等待登录确认页或二维码请求');
      const loginConfirmationPromise = page
        .locator(this.LOGGED_IN_TITLE_SELECTOR)
        .waitFor({ state: 'visible', timeout: 0 })
        .then(() => 'auto_login' as const);
      let loginPageStateTimeout: NodeJS.Timeout | undefined;

      try {
        const loginState = await Promise.race([
          loginConfirmationPromise,
          qrcodeResponseWaiter.promise.then(() => 'qrcode' as const),
          new Promise<never>((_resolve, reject) => {
            loginPageStateTimeout = setTimeout(() => {
              reject(new Error('未在 10 秒内检测到登录确认页或二维码请求'));
            }, this.LOGIN_PAGE_STATE_TIMEOUT_MS);
          }),
        ]);
        const isLoggedIn = loginState === 'auto_login';

        if (isLoggedIn) {
          this.logger.log('[步骤5] 检测到登录确认标题，用户已登录');
        } else {
          this.logger.log('[步骤5] 检测到二维码生成请求，等待二维码渲染');
        }

        // ============================================
        // 步骤 6: 截取二维码（如果未登录）
        // ============================================
        let qrcodeBase64 = '';

        if (!isLoggedIn) {
          await page.waitForTimeout(1000);

          const canvasLocator = page.locator('canvas');
          const hasCanvas = await canvasLocator.count() > 0;

          if (hasCanvas) {
            const screenshot = await canvasLocator.first().screenshot({ type: 'png' });
            qrcodeBase64 = screenshot.toString('base64');
            this.logger.log('[步骤6] 二维码截取成功（Canvas）');
          } else {
            const screenshot = await page.screenshot({ type: 'png' });
            qrcodeBase64 = screenshot.toString('base64');
            this.logger.log('[步骤6] 二维码截取成功（整页截图兜底）');
          }
        }

        // ============================================
        // 步骤 7: 创建登录会话
        // ============================================
        this.logger.log('[步骤7] 创建登录会话');
        const session: LoginSession = {
          taskId,
          browser,
          context,
          page,
          status: 'waiting',
          userId: null,
          token: null,
          createdAt: Date.now(),
        };
        this.sessions.set(taskId, session);
        sessionRegistered = true;

        // ============================================
        // 步骤 8: 如果已登录，点击按钮并启动登录监听
        // ============================================
        if (isLoggedIn) {
          this.logger.log('[步骤8] 已登录，点击登录按钮');
          let loginButtonClicked = false;
          for (const selector of this.LOGIN_BUTTON_SELECTORS) {
            const button = page.locator(selector).first();
            try {
              await button.click({ timeout: this.LOGIN_PAGE_STATE_TIMEOUT_MS });
              this.logger.log('[步骤8] 已点击登录按钮，等待 ding-auth 响应...');
              loginButtonClicked = true;
              break;
            } catch {
              // 尝试下一个兼容选择器。
            }
          }
          if (!loginButtonClicked) {
            throw new Error('检测到登录确认页，但未找到可点击的登录按钮');
          }
          this.monitorLogin(taskId, dingAuthPromise);
        } else {
          this.logger.log('[步骤8] 未登录，启动扫码登录监听');
          this.monitorLogin(taskId, dingAuthPromise);
        }

        return { taskId, qrcodeBase64, loginState };
      } finally {
        if (loginPageStateTimeout) {
          clearTimeout(loginPageStateTimeout);
        }
        qrcodeResponseWaiter.dispose();
      }
    } catch (error) {
      this.logger.error(`获取二维码失败：${error}`);

      try {
        if (page) await page.close().catch(() => {});
        if (context) await context.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      } catch {}

      // 若 session 已注册到 Map，必须同步清理，避免 Map 内存泄漏
      if (sessionRegistered) {
        this.sessions.delete(taskId);
      }

      throw error;
    } finally {
      this.qrcodeInitializations = Math.max(0, this.qrcodeInitializations - 1);
    }
  }

  hasActiveInteractiveLogin(): boolean {
    return this.qrcodeInitializations > 0 || [...this.sessions.values()].some((session) =>
      session.status === 'waiting' || session.status === 'scanned' || session.status === 'processing',
    );
  }

  /**
   * 在导航前监听二维码生成响应，避免页面加载期间的请求被遗漏。
   */
  private createQrcodeResponseWaiter(page: Page): QrcodeResponseWaiter {
    let responseHandler: (response: import('playwright').Response) => void;
    const dispose = () => page.off('response', responseHandler);
    const promise = new Promise<void>((resolve) => {
      responseHandler = (response) => {
        if (!response.url().includes('login.dingtalk.com/oauth2/generate_qrcode')) {
          return;
        }

        dispose();
        resolve();
      };
      page.on('response', responseHandler);
    });

    return { promise, dispose };
  }

  /**
   * 创建 ding-auth 响应监听 Promise
   * @param page - Playwright 页面对象
   * @param context - Playwright 浏览器上下文
   * @returns 授权结果，失败返回 'error'，超时返回 null
   *
   * ⚠️ 必须在任何导航之前调用此方法，否则会错过响应
   *
   * 工作原理：
   * 钉钉扫码登录后，页面会跳转到 gzdata 的 ding-talk-login 页面，
   * 该页面会请求 /prod-api/ding-auth?authCode=xxx 接口，
   * 接口返回 { code: 200, userId: "xxx", token: "xxx" }。
   */
  private createDingAuthPromise(
    page: Page,
    context: BrowserContext,
    taskId?: string,
    refreshRecord?: DingtalkUserRecord,
  ): Promise<DingAuthResult> {
    const startedAt = Date.now();
    return new Promise<DingAuthResult>((resolve) => {
      const timeout = setTimeout(() => {
        this.logger.warn('[ding-auth] 等待超时，未捕获到响应');
        cleanup();
        resolve(null);
      }, this.TIMEOUT_MS);

      const responseHandler = async (response: import('playwright').Response) => {
        const url = response.url();
        if (!url.includes('/prod-api/ding-auth')) {
          return;
        }

        this.logger.log(`[ding-auth] 捕获到响应：${url}`);

        try {
          if (response.status() !== 200) {
            this.logger.warn(`[ding-auth] 状态码非 200：${response.status()}`);
            cleanup();
            resolve('error');
            return;
          }

          const body = await response.json() as DingAuthResponse;
          this.logger.log(`[ding-auth] 响应体：code=${body.code}, userId=${body.userId}`);

          if (body.code !== 200 || !body.userId || !body.token) {
            // 仅记录 code 与 userId，避免将 token 写入日志
            this.logger.warn(`[ding-auth] 响应数据异常：code=${body.code}, userId=${body.userId ?? '(empty)'}`);
            const failed = taskId ? this.sessions.get(taskId) : undefined;
            if (failed?.status === 'waiting') failed.status = 'error';
            cleanup();
            resolve('error');
            return;
          }

          if (refreshRecord && refreshRecord.userId !== body.userId) {
            cleanup();
            resolve('error');
            return;
          }
          const processingSession = taskId ? this.sessions.get(taskId) : undefined;
          if (processingSession?.status === 'waiting') processingSession.status = 'processing';
          const dingtalkCookies = await context.cookies(['https://login.dingtalk.com']);

          const cookieMap: Record<string, string> = {};
          for (const cookie of dingtalkCookies) {
            cookieMap[cookie.name] = cookie.value;
          }
          this.logger.log(`[ding-auth] 获取到 ${Object.keys(cookieMap).length} 个钉钉 Cookie`);

          const userProfile = await this.fetchUserProfile(body.token);

          const userRecord: DingtalkUserRecord = {
            userId: body.userId,
            token: body.token,
            isSigned: body.isSigned == null ? undefined : String(body.isSigned),
            dingtalkCookies: cookieMap,
            nickname: userProfile.nickname,
            phone: userProfile.phone,
            department: userProfile.department,
            updatedAt: new Date().toISOString(),
            status: 'logged_in',
          };
          const outcome = await this.dingtalkStore.saveAuthenticatedUser(userRecord, startedAt, refreshRecord?.token);
          if (outcome !== 'saved') {
            const failed = taskId ? this.sessions.get(taskId) : undefined;
            if (failed && failed.status !== 'success') failed.status = outcome === 'disabled' ? 'disabled' : 'error';
            cleanup();
            resolve(outcome === 'disabled' ? 'disabled' : 'error');
            return;
          }
          this.writeUserInfoCache(this.toUserInfo(userRecord));

          this.logger.log(`[ding-auth] 用户 ${body.userId} 数据已保存`);

          cleanup();
          resolve({ userId: body.userId, token: body.token });
        } catch (error) {
          // catch 必须终结 Promise，否则会一直挂起到 setTimeout 超时
          this.logger.error(`[ding-auth] 处理响应失败：${error instanceof Error ? error.message : error}`);
          cleanup();
          resolve('error');
        }
      };

      const cleanup = () => {
        clearTimeout(timeout);
        page.off('response', responseHandler);
      };

      // 注册监听器
      page.on('response', responseHandler);
      this.logger.log('[ding-auth] 监听器已注册');
    });
  }

  /**
   * 监听扫码登录状态
   * @param taskId - 任务 ID
   * @param dingAuthPromise - 已注册的 ding-auth 响应 Promise
   *
   * 监听机制：
   * 1. 设置扫码等待超时定时器（TIMEOUT_MS）
   * 2. 等待 dingAuthPromise 获取 userId 和 token
   * 3. 检测到登录成功后保存数据并清理资源
   */
  private async monitorLogin(taskId: string, dingAuthPromise: Promise<DingAuthResult>): Promise<void> {
    const session = this.sessions.get(taskId);
    if (!session) return;

    this.logger.log(`[monitorLogin] 开始监听扫码登录，taskId=${taskId}`);

    // 设置超时定时器
    const timeout = setTimeout(async () => {
      if (session.status === 'waiting' || session.status === 'scanned' || session.status === 'processing') {
        session.status = 'timeout';
        this.logger.warn(`[monitorLogin] 超时（${this.TIMEOUT_MS / 1000}秒），taskId=${taskId}`);
        await this.cleanup(taskId);
      }
    }, this.TIMEOUT_MS);

    try {
      // 等待 ding-auth 响应
      const authResult = await dingAuthPromise;

      if (session.status === 'timeout') {
        return;
      }
      if (authResult === 'error') {
        session.status = 'error';
      } else if (authResult === 'disabled') {
        session.status = 'disabled';
        session.userId = null;
        session.token = null;
      } else if (authResult) {
        session.status = 'success';
        session.userId = authResult.userId;
        session.token = authResult.token;
        this.logger.log(`[monitorLogin] 扫码登录成功：userId=${authResult.userId}`);
      } else {
        this.logger.warn(`[monitorLogin] ding-auth 未返回有效数据`);
        session.status = 'timeout';
      }

      clearTimeout(timeout);
      await this.cleanup(taskId);
    } catch (error) {
      this.logger.error(`[monitorLogin] 监听登录失败：${error}`);
      session.status = 'error';
      clearTimeout(timeout);
      await this.cleanup(taskId);
    }
  }

  /**
   * 获取登录会话状态
   * @param taskId - 任务 ID
   * @returns 返回会话状态、userId 和 token
   *
   * 状态说明：
   * - 'not_found': 会话不存在
   * - 'waiting': 等待用户扫码
   * - 'success': 登录成功
   * - 'timeout': 超时
   * - 'error': 错误
   */
  getStatus(taskId: string): { status: string; userId: string | null; token: string | null } {
    const session = this.sessions.get(taskId);
    if (!session) {
      return { status: 'not_found', userId: null, token: null };
    }
    return { status: session.status, userId: session.userId, token: session.token };
  }

  async getUserByUserId(userId: string): Promise<UserInfoData | null> {
    const record = await this.dingtalkStore.getUser(userId);
    if (!record || record.deleted) {
      return null;
    }
    if (record.disabled) throw new UserDisabledError('账号已停用，请联系管理员。');
    const cached = this.readUserInfoCache(userId);
    if (cached && cached.status === record.status && cached.token === record.token) return cached;

    const info = await this.resolveUserInfo(record);
    this.writeUserInfoCache(info);
    return info;
  }

  // 手机号登录已停用：controller 的 user-by-phone 接口已注释，恢复时取消本方法注释。
  // async getUserByPhone(phone: string): Promise<UserInfoData | null> {
  //   const normalizedPhone = this.normalizePhone(phone);
  //   if (!normalizedPhone) {
  //     return null;
  //   }
  //
  //   const records = Object.values(await this.dingtalkStore.readAll());
  //   const matchedRecord = records.find(
  //     (record) => this.normalizePhone(record.phone) === normalizedPhone,
  //   );
  //
  //   if (!matchedRecord) {
  //     return null;
  //   }
  //
  //   const cached = this.readUserInfoCache(matchedRecord.userId);
  //   if (cached) {
  //     return cached;
  //   }
  //
  //   const info = await this.resolveUserInfo(matchedRecord);
  //   this.writeUserInfoCache(info);
  //   return info;
  // }

  private readUserInfoCache(userId: string): UserInfoData | null {
    const entry = this.userInfoCache.get(userId);
    if (!entry) {
      return null;
    }
    if (Date.now() - entry.at > this.USER_INFO_CACHE_TTL_MS) {
      this.userInfoCache.delete(userId);
      return null;
    }
    return entry.data;
  }

  private writeUserInfoCache(info: UserInfoData): void {
    if (info.status === 'logged_in') this.userInfoCache.set(info.userId, { data: info, at: Date.now() });
    else this.userInfoCache.delete(info.userId);
  }

  invalidateUser(userId: string): void {
    this.userInfoCache.delete(userId);
    for (const session of this.sessions.values()) {
      if (session.userId === userId) {
        session.status = 'error';
        session.userId = null;
        session.token = null;
      }
    }
  }

  async manageUser(userId: string, action: UserAdminAction): Promise<void> {
    const outcome = await this.dingtalkStore.manageUser(userId, action);
    if (outcome === 'not_found') throw new ConflictException('用户不存在或已删除');
    if (outcome === 'disabled') throw new ConflictException('请先恢复账号再删除');
    this.invalidateUser(userId);
  }

  private async fetchUserProfile(token: string): Promise<{ nickname: string; phone: string; department: string }> {
    const authorization = `Bearer ${token}`;
    const remoteResponse = await this.timesClient.getUserInfo(authorization);
    return this.extractUserInfo(remoteResponse);
  }

  private normalizePhone(phone?: string): string {
    return (phone ?? '').replace(/[^\d]/g, '');
  }

  private async resolveUserInfo(record: DingtalkUserRecord): Promise<UserInfoData> {
    if (record.disabled) throw new UserDisabledError('账号已停用，请联系管理员。');
    // Web 恢复只验证已有 token。Cookie 重登由定时任务/显式恢复流程负责，避免本接口长时间阻塞。
    const latestUserInfo = await this.tryFetchLatestUserInfo(record);
    if (latestUserInfo) {
      return latestUserInfo;
    }

    if (!record.token.trim()) {
      return this.expireUserInfo(record);
    }
    throw new UserSessionValidationError('工时系统暂时无法验证用户登录状态。');
  }

  private async tryFetchLatestUserInfo(record: DingtalkUserRecord): Promise<UserInfoData | null> {
    if (!record.token.trim()) {
      return null;
    }

    try {
      const userProfile = await this.fetchUserProfile(record.token);
      const saved = await this.dingtalkStore.saveValidatedProfile(record, userProfile);
      if (!saved || saved.deleted || (saved.disabled && !record.disabled)) {
        if (saved?.disabled) throw new UserDisabledError('账号已停用，请联系管理员。');
        return this.expireUserInfo(record);
      }
      return this.toUserInfo(saved);
    } catch (error) {
      if (error instanceof UserDisabledError) throw error;
      if (this.isSessionAuthFailure(error)) {
        return this.expireUserInfo(record);
      }
      this.logger.warn(
        `用户信息校验暂时失败：userId=${record.userId}，错误=${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
  }

  private isSessionAuthFailure(error: unknown): boolean {
    if (error && typeof error === 'object') {
      const status = Reflect.get(error, 'statusCode');
      if (status === 401 || status === 403) {
        return true;
      }
      const data = Reflect.get(error, 'responseData');
      if (data && typeof data === 'object') {
        const code = Reflect.get(data, 'code');
        if (code === 401 || code === 403) {
          return true;
        }
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    return /认证失败|登录.*(失效|过期)|会话.*(失效|过期)|令牌.*(失效|过期)|\b401\b/.test(message);
  }

  private async expireUserInfo(record: DingtalkUserRecord): Promise<UserInfoData> {
    const currentRecord = await this.dingtalkStore.updateUserStatusIfTokenMatches(
      record.userId,
      record.token,
      'expired',
    );
    const result = currentRecord ??
        (await this.dingtalkStore.getUser(record.userId)) ?? {
          ...record,
          status: 'expired' satisfies DingtalkLoginStatus,
        };
    if (result.disabled) throw new UserDisabledError('账号已停用，请联系管理员。');
    return this.toUserInfo(result);
  }

  private toUserInfo(record: DingtalkUserRecord): UserInfoData {
    return {
      userId: record.userId,
      token: record.status === 'logged_in' ? record.token : null,
      nickname: record.nickname ?? '',
      phone: record.phone ?? '',
      department: record.department ?? '',
      updatedAt: record.updatedAt,
      status: record.status,
    };
  }

  async refreshUserToken(userId: string): Promise<string | null> {
    const inFlight = this.tokenRefreshPromises.get(userId);
    if (inFlight) {
      return inFlight;
    }

    const refreshPromise = this.doRefreshUserToken(userId).finally(() => {
      this.tokenRefreshPromises.delete(userId);
    });
    this.tokenRefreshPromises.set(userId, refreshPromise);
    return refreshPromise;
  }

  private async doRefreshUserToken(userId: string): Promise<string | null> {
    const record = await this.dingtalkStore.getUser(userId);
    if (!record || record.disabled || record.deleted || !Object.keys(record.dingtalkCookies).length) {
      return null;
    }

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let page: Page | null = null;

    try {
      const browserProxy = getBrowserProxy();
      browser = await chromium.launch({
        headless: true,
        ...(browserProxy ? { proxy: browserProxy } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
        ],
      });

      context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      });

      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });

      await this.applyStoredCookies(context, userId);

      page = await context.newPage();
      const dingAuthPromise = this.createDingAuthPromise(page, context, undefined, record);

      await page.goto(this.DINGTALK_AUTH_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });

      for (const selector of this.LOGIN_BUTTON_SELECTORS) {
        const button = page.locator(selector);
        if (await button.count() > 0) {
          await button.first().click();
          break;
        }
      }

      let refreshDingAuthTimeout: NodeJS.Timeout | undefined;
      const authResult = await Promise.race([
        dingAuthPromise,
        new Promise<null>((resolve) => {
          refreshDingAuthTimeout = setTimeout(() => resolve(null), this.REFRESH_DING_AUTH_TIMEOUT_MS);
        }),
      ]);
      if (refreshDingAuthTimeout) {
        clearTimeout(refreshDingAuthTimeout);
      }
      if (!authResult || authResult === 'error' || authResult === 'disabled') return null;
      const current = await this.dingtalkStore.getUser(userId);
      if (!current || current.disabled || current.deleted || current.token !== authResult.token) return null;
      return authResult.token;
    } catch (error) {
      this.logger.warn(
        `刷新用户令牌失败：userId=${userId}，错误=${error instanceof Error ? error.message : error}`,
      );
      return null;
    } finally {
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
    }
  }

  private extractUserInfo(response: unknown): { nickname: string; phone: string; department: string } {
    const envelope = this.asRecord(response);

    if (!envelope || ![0, 200].includes(Number(envelope.code))) {
      return { nickname: '', phone: '', department: '' };
    }

    const user = this.asRecord(envelope.user);
    if (!user) {
      return { nickname: '', phone: '', department: '' };
    }

    const nickname = this.pickString(user, ['nickName', 'nickname', 'userName']) ?? '';
    const phone = this.pickString(user, ['phonenumber', 'userName', 'phone']) ?? '';
    const department = this.pickString(user, ['deptName', 'department', 'deptId']) ?? '';

    return { nickname, phone, department };
  }

  private pickString(record: Record<string, unknown>, fields: string[]): string | null {
    for (const field of fields) {
      const value = record[field];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return null;
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  }

  private async applyStoredCookies(context: BrowserContext, userId?: string): Promise<void> {
    if (!userId) {
      return;
    }

    const record = await this.dingtalkStore.getUser(userId);
    const cookieEntries = Object.entries(record?.dingtalkCookies ?? {});
    if (cookieEntries.length === 0) {
      this.logger.log(`[cookies] 未找到用户的钉钉 Cookie：userId=${userId}`);
      return;
    }

    await context.addCookies(
      cookieEntries.map(([name, value]) => ({
        name,
        value,
        domain: '.dingtalk.com',
        path: '/',
        httpOnly: false,
        secure: true,
        sameSite: 'Lax' as const,
      })),
    );
    this.logger.log(`[cookies] 已应用 ${cookieEntries.length} 个钉钉 Cookie：userId=${userId}`);
  }

  /**
   * 清理浏览器资源
   * @param taskId - 任务 ID
   */
  private async cleanup(taskId: string): Promise<void> {
    const session = this.sessions.get(taskId);
    if (!session) return;

    this.logger.log(`[cleanup] 清理会话：taskId=${taskId}, status=${session.status}`);

    try {
      // 关闭并释放浏览器三件套资源
      await session.page.close().catch(() => {});
      await session.context.close().catch(() => {});
      await session.browser.close().catch(() => {});
    } catch (error) {
      this.logger.error(`清理浏览器资源失败：${error}`);
    }

    // 30 秒后从内存中删除会话，便于后续状态查询
    setTimeout(() => {
      this.sessions.delete(taskId);
      this.logger.log(`[cleanup] 会话已删除：taskId=${taskId}`);
    }, 30000);
  }
}
