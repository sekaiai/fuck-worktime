# 变更日志：从全部历史中删除 AGENTS.md

## 任务
使用 `git filter-repo --path AGENTS.md --invert-paths` 从全部 150 个 commit 的历史中移除 `AGENTS.md`（含其 2 个历史 blob），`gc --prune=now` 清理后强推 GitHub（master：`4234743` → `80214ea`，forced update）。

## 原因
用户决定不公开 AI 编码代理的仓库级工作规则。该文件内容无敏感信息（纯编码规范，7.9KB），删除纯属偏好选择，非安全修复。

## 影响范围
- 全部 150 个 commit 的 SHA 改变；commit 消息与树内容除删除 `AGENTS.md` 外 100% 保留。
- 历史涉及该文件的提交仅 2 个：`73ad87c`（initial commit 引入）、`8db841c`（修改，该提交另改 6 个文件，未变空，故 commit 数不变）。
- 验证：`git log --all -- AGENTS.md` = 0；`git rev-list --objects --all | grep AGENTS` = 空；7915B blob 已物理清除；对象库 763 blob / 960 tree / 150 commit，refs 仅 `refs/heads/master`。
- 远端无 `refs/pull/*` 残留（沿用此前删库重建后的干净状态）。

## 注意事项
1. AI 编码代理（TRAE 等）此后在本仓库不再自动加载仓库级工作规则，新会话起生效。
2. 协作者（如有）需重新 clone，旧 SHA 全部失效。
3. `.trae/`（`ARCHITECTURE.md` 与 changelog）仍为 untracked，未纳入版本库。
4. filter-repo 前对 `README.md` 的未提交修改已备份至 `/tmp/fw-readme-rewrite-backup.md` 并恢复，经确认与用户已提交版本一致，无内容丢失。
