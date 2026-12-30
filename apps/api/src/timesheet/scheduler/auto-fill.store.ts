import { Injectable, Logger } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as path from 'path';

import { DingtalkStore } from '../../dingtalk/dingtalk.store';
import type { AutoFillConfig } from './auto-fill.types';

@Injectable()
export class AutoFillStore {
  private readonly logger = new Logger(AutoFillStore.name);
  private migrationComplete = false;

  constructor(private readonly dingtalkStore: DingtalkStore) {}

  private get legacyDir(): string {
    const cwd = process.cwd();
    const apiRoot = path.basename(cwd) === 'api' ? cwd : path.resolve(cwd, 'api');
    return path.join(apiRoot, 'data', 'auto-fill');
  }

  async get(userId: string): Promise<AutoFillConfig | null> {
    await this.ensureLegacyMigration();
    return this.dingtalkStore.getAutoFill(userId);
  }

  async getAll(): Promise<AutoFillConfig[]> {
    await this.ensureLegacyMigration();
    return this.dingtalkStore.getAllAutoFill();
  }

  async set(config: AutoFillConfig): Promise<void> {
    await this.ensureLegacyMigration();
    await this.dingtalkStore.setAutoFill(config);
  }

  private async ensureLegacyMigration(): Promise<void> {
    if (this.migrationComplete) {
      return;
    }

    this.migrationComplete = true;

    try {
      const entries = await fs.readdir(this.legacyDir, { withFileTypes: true });
      const legacyFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
      if (legacyFiles.length === 0) {
        return;
      }

      for (const entry of legacyFiles) {
        try {
          const userId = entry.name.replace(/\.json$/i, '');
          const content = await fs.readFile(path.join(this.legacyDir, entry.name), 'utf-8');
          const config = JSON.parse(content) as AutoFillConfig;
          await this.dingtalkStore.setAutoFill({ ...config, userId }, true);
        } catch (error) {
          this.logger.error(`迁移旧版自动填报文件 ${entry.name} 失败`, error);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.error('迁移旧版自动填报配置失败', error);
      }
    }
  }
}
