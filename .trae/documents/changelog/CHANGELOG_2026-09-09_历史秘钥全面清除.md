# 变更日志：历史秘钥全面清除（保留 commit 历史的历史重写）

## 任务
对全仓库 git 历史执行三轮 `git filter-repo` 重写（路径级删除 + 内容级替换），并将干净历史强推至 GitHub（master：`f6628a9` → `7a50dee`）；随后执行方案 B：删除远端仓库并重建（Private），彻底清除 `refs/pull/*` 残留引用。

## 原因
开源前审计确认 6 类真实秘钥/PII 已进入历史：`apps/api/data/user-config.json`（JWT、钉钉 cookies、姓名、手机号）、`api/.env.example` 历史 VAPID 密钥对、`todo3.md` 的 SiliconFlow key、`api/user.json`、`user.service.ts` 注释态 token、`api/dingtalk-users.json`。用户决定保留全部 commit 并全面清除。

## 影响范围
- 全部 148 个 commit 的 SHA 改变（含三轮重写），提交消息与树内容除删除敏感文件外 100% 保留。
- 历史删除路径（6 个）：`api/data/user-config.json`、`api/dingtalk-users.json`、`api/user.json`、`apps/api/data/user-config.json`、`docker/.env`、`todo3.md`。
- 内容替换：JWT / sk- / VAPID（含残缺前缀片段）/ 手机号 / 内网域名 → 掩码标记或 `example.com`。
- 本地对象库经 `gc --prune=now` 后仅剩 master 可达对象（763 blob / 958 tree / 148 commit）。
- 隐藏可达源一并清除：4 个 `refs/codex/turn-diffs/checkpoints/*` 树 ref（IDE 检查点快照）、2 个遗留 stash、`.git/FETCH_HEAD`、`.git/ORIG_HEAD`。
- 远端仅 `master` 被更新；`refs/pull/1/head`、`refs/pull/2/head` 为 GitHub 只读引用，未处理。

## 注意事项
1. `refs/pull/1/head`、`refs/pull/2/head` 仍指向旧提交：若需彻底清除服务端旧对象，联系 GitHub Support 执行官方"移除敏感数据"流程，或删除仓库重建（会丢失 PR/issues）。
2. force push 后旧对象在 GitHub 服务端缓存中可能短期仍可访问，同样需 Support 触发 GC。
3. 历史已泄露的凭据视为已泄露，必须轮换：VAPID 密钥对、SiliconFlow API key、钉钉登录态（重新登录刷新 cookies）。
4. `/tmp` 下备份含明文秘钥（`fuck-worktime-pre-secrets-rewrite.bundle`、`fw-secrets-backup/`、`fw_replace_text*.txt`），确认历史稳定后应删除。
5. 敏感值原文未写入本文件；替换规则原文仅存在于 `/tmp` 临时文件。
6. 协作者（如有）需重新 clone，旧 SHA 全部失效。
