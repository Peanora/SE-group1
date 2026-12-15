# 2026-12-15 分支整合记录

整合从远端 `main` 的 `a67e77f` 和本地 `main` 的 `6e6f291` 开始。桌面端改动先落在 `feat/desktop-ui-cli-upgrade` 的 `6278022`。按当时的 32 个本地分支和 74 个远端分支清点，96 个不同的分支头均可从 `9f01ee7` 回溯。此次保留原分支名和其他工作树。

## 当前运行路径

| 分支或提交 | 本次处理 |
| --- | --- |
| `codex/workflow-test-rework`、`feat/desktop-ui-cli-upgrade` | 保留失败项重测、暂停、文件下载、桌面工作流和 [Codex 与 Antigravity](../DESKTOP.md) 的执行选择。 |
| `codex/webtestbench` | 合入[独立评测](../WEBTESTBENCH.md)。保留 Electron 与运行时 ESLint，同时引入解压评测数据用的开发依赖 fflate。 |
| `codex/e-live-usage`、`codex/e8-core-unit-tests` | 合并阶段用量、缓存统计、工作流建议和模型、MCP、Factory 测试，统一缓存用量字段。 |
| `feat/e-benchmark-patrol-bot` | 接入巡检、上下文压缩、暂停检查和剩余预算内的编码恢复。自动巡检仅运行离线样例。历史报告记录的是 `214b1cb`。 |
| `fix/active-runs-delete-order` | 将修复移植到拆分后的 [lifecycle-runner](../../lib/agentic/delivery/lifecycle-runner.mjs)。终态持久化期间仍能查到运行。状态查询和 ZIP 复验等待写入完成，任务退出时统一清理。 |
| `feat/D2-wideband-delphi`、`codex/code-review` | 合入估算参数类型、历史审查文档去名修改，沿用当前的第二轮差异格式。 |

## 冲突与历史版本

- `codex/owned-acceptance` 的第二条开发路线包含 `feat/arch-step-1` 至 `feat/arch-step-4-merged`、`feat/remediation-all` 和增量切片系列。保留多项目样例、复杂度评估、规模配置和消融评测工具。主流程继续按当前任务分层、独立验收和评审。旧版单 Dev 切片、按切片恢复与分流策略仅在 [5923609 的完整实现](https://github.com/Peanora/SE-group1/tree/5923609bc2d4c85ce19d4c72eb3ca6c2a4d1895a) 中运行。无沙箱样例服务只用于固定测试夹具。
- `codex/reliable-workflow-studio` 的 `f34ba90` 与 `f6ebced` 文件树一致。`codex/taskflow-desktop` 的 `bd754ba` 与 `4599a02` 文件树一致。保留后续修改。`fix/a-parent-delivery-commit` 已由 `99c3f09` 覆盖，`docs/a-integration-test-report` 与 `c507934` 的补丁一致。
- `26accda` 已移除旧工作台、计划执行 Worker 和对应的验证服务。旧版需求前端、审核快捷选项、执行页样式、验证清单修复与容量调整、同候选复验保留在各合并父提交。归档包括[架构](../archive/legacy-workbench/architecture.md)、[界面自测](../archive/legacy-workbench/ui-check.md)、[同候选复验](../archive/legacy-workbench/same-candidate.md)、[任务画布](../archive/legacy-workbench/assets/workbench-task-canvas.png)和[交付检查](../archive/legacy-workbench/assets/delivery-gate-console.png)。macOS Seatbelt 已于 `62200b9` 移植到当前运行时。
- `feat/F-lint-proof` 和 `feat/F-test-fail-proof` 故意触发失败，原样保存在 `9807e6b` 和 `c3cd250`。常规测试和 lint 沿用正常门禁，证据见 [F 组归档](evidence/README.md)。

## 离线复验

在仓库根目录运行下列命令。巡检演练写入临时目录，避免改写历史报告。

```powershell
node scripts/eval-pipeline.mjs --list
node --test tests/eval-pipeline.test.mjs tests/delivery-terminal-persist.test.mjs tests/desktop-antigravity.test.mjs
npm run benchmark:dry-run -- --output-dir (Join-Path $env:TEMP 'taskflow-patrol-preview')
git branch -a --no-merged main
```

GitHub Actions 的推送和定时巡检不调用模型、不创建告警 Issue、不发送 Webhook。手动执行时，只有明确将 `dry_run` 设为 `false` 才会读取巡检专用模型密钥并启用真实评测和告警。
