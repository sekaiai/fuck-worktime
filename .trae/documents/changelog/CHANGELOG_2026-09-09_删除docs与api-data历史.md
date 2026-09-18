# 2026-09-09 彻底删除 docs 与 api/data 的历史记录

## 任务背景

用户要求从 git 全部历史中彻底删除：

1. **docs/ 相关的 commit 和 log**：`docs/superpowers/`（2 份计划 + 2 份设计稿）、`week-timesheet-workbench-redesign/`（15 个设计稿/验证报告文件）、`todo.md`/`todo2.md`/`todo5.md`（任务清单）
2. **api/data 下的内容和记录**：旧版根目录布局 `api/data/`（`auto-fill.json`、`auto-fill/1878629775106904242.json`，含钉钉用户 ID 与 token 相关记录）

另按用户指示将 `/api/data` 写入 `.gitignore`。

## 执行内容

| 步骤 | 操作 | 结果 |
| --- | --- | --- |
| 证据基线 | 固定 62 个目标对象（39 blob + 23 tree）、150 commits、HEAD 树 121 文件快照（/tmp/fw-*） | 完成 |
| 第一轮 filter-repo | `--invert-paths --path docs --path week-timesheet-workbench-redesign --path api/data --path todo2.md --path todo5.md` + f8d48dd 消息重写 | 150 → 141 commits |
| 第二轮 filter-repo | 补删第一轮漏网的 `todo.md`（无数字后缀逃过匹配）+ f3ca074 消息重写 | 141 commits（混合提交仅剥离） |
| 清理 | `reflog expire --expire=now --all` + `gc --prune=now --quiet`（每轮后） | 对象库仅剩可达对象 |
| 强推 | `git push --force -u origin master`（两轮） | `80214ea → f4041f9 → 197a9ee` |

### 消息重写（避免 log 中残留 docs/todo 字样）

| 原提交 | 新提交 | 新消息 | 保留的实质改动 |
| --- | --- | --- | --- |
| f8d48dd `docs: add timesheet refactor specs and task plans` | 4b56557 | `chore: update pnpm-workspace.yaml with ignoredBuiltDependencies` | pnpm-workspace.yaml 的 ignoredBuiltDependencies 配置 |
| f3ca074 `chore(web): remove obsolete todo and unused code` | 3cc1494 | `chore(web): remove unused code` | web 代码清理改动 |

### 被自动剪除的提交（9 个，过滤后变空）

7 个纯 docs 提交（e69917b、392b7cf、9a3a11b、860f804、1ea4bfe、1dfeab3、44f2a69）+ ba96c2f（仅动 api/data）+ ce95184（空提交）。

## 验证结果

- `git log --all --pretty=format: --name-only` 中无 docs/、todo*、week-timesheet-workbench-redesign/、api/data 路径
- `git rev-list --objects --all` 中无上述路径的对象
- 62 个原始目标 blob + todo.md blob 共 63 个，`git cat-file -e` 全部确认物理不存在
- `git log --all --oneline` 中无任何含 docs/todo 字样的提交消息
- HEAD 树与清理前快照逐字节一致（121 文件，diff 为空，零内容损失）
- 远端 `ls-remote` 仅 `HEAD` + `refs/heads/master` = `197a9ee`

## .gitignore 变更

新增 `/api/data`（旧版根目录布局路径，与既有的 `/apps/api/data` 并列）。**此改动尚未提交**，待用户随下次提交入库。

## 注意事项

1. 当前 HEAD 为 `197a9ee`，与远端一致；历史哈希已全部变化，协作者需重新 clone 或 `git fetch + git reset --hard origin/master`
2. `apps/api/data/user-config.json` 为本地运行时配置（含凭据），从未入库且被 `/apps/api/data` 忽略，本次未触碰磁盘文件
3. README.md、docker/DEPLOY.md 为现行文档，保留未动
4. GitHub 服务端旧对象为边缘缓存异步清除；如需绝对确认可联系 GitHub Support 执行 GC
5. 过程证据文件在 /tmp（fw-log-before-docs-scrub.txt、fw-target-objects.txt、fw-tree-before/after*.txt），确认无误后可删除
