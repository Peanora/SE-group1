# Taskflow 状态与交接

## 当前基线

- **工作分支**：`feat/remediation-all`（基于已合入全部 6 模块 F/A/B/C/D/E 的 `main` + 架构演进 Step 1–4 `b7d935c`，完成全量整改 Wave 0 ～ Wave 4A）。
- **核心入口对照**：

| 模块域 | 实现位置 |
| --- | --- |
| 本机服务、SSE 与分域路由 | [server.mjs](../server.mjs)、`lib/server/routes-*.mjs` |
| 绿地交付编排、共享拓扑调度与一等节点 | [delivery.mjs](../lib/agentic/delivery.mjs)、[scheduler.mjs](../lib/agentic/workflow/scheduler.mjs)、`lib/agentic/nodes/*.mjs` |
| 单 Dev 子工作流与绿地多 Worktree 并发编码 | [coder.mjs](../lib/agentic/coder.mjs)、[parallel-subworkflow.mjs](../lib/agentic/coder/parallel-subworkflow.mjs)、[write-scope.mjs](../lib/agentic/coder/write-scope.mjs) |
| 独立测试、AST 校验、截图、JUnit 与四席审查 | [acceptance.mjs](../lib/agentic/acceptance.mjs)、[validation.mjs](../lib/agentic/acceptance/validation.mjs)、[junit.mjs](../lib/agentic/acceptance/junit.mjs)、[review.mjs](../lib/agentic/acceptance/review.mjs) |
| Acorn AST 静态安全审计与零 LLM 报告聚合 | [static-audit.mjs](../lib/agentic/static-audit.mjs)、[reports.mjs](../lib/agentic/reports.mjs) |
| 存储、SQLite 台账、规模档位与沙盒隔离 | [store.mjs](../lib/core/store.mjs)、[sqlite-store.mjs](../lib/core/sqlite-store.mjs)、[project-profile.mjs](../lib/runtime/project-profile.mjs)、[web-runtime.mjs](../lib/runtime/web-runtime.mjs) |

## 当前验证证据（离线全量门禁 · 零付费模型调用）

- **静态检查与文档守卫（`npm run check`）**：前端 `tsc --noEmit` 0 错、后端 `tsconfig.server.json` 0 错、全部 `.mjs`/`.cjs` 脚本语法检查通过、Markdown 断链及禁止 `file://` 绝对路径检查 0 错。
- **代码规范门禁（`npm run lint`）**：ESLint 基线警告已由冲刺初期 `186` 收紧至 `55`，所有改动与新增文件 **0 警告**（无 `eslint-disable`）。
- **自动化测试（`npm test`）**：**300 项（288 通过 / 0 失败 / 0 取消 / 12 环境跳过）**，新增覆盖：
  - Wave 0 诚实性与安全门禁（[w0-honesty-gates.test.mjs](../tests/w0-honesty-gates.test.mjs)、[w0-security-and-switches.test.mjs](../tests/w0-security-and-switches.test.mjs)）；
  - Wave 1 一等验收节点拆解、三级短路回退、测试左移 `test-cases.json`、Acorn AST 反放宽、轮次日志、E2E 失败截图与 JUnit XML（[split-acceptance-routing.test.mjs](../tests/split-acceptance-routing.test.mjs)、[w1-shift-left-and-artifacts.test.mjs](../tests/w1-shift-left-and-artifacts.test.mjs)）；
  - Wave 2 工程级 `task.md`、紧凑机器交接、检查点引用化、一页 `executive-summary.md`、Acorn AST 静态审计与三阶段取消路径（[w2-quality-and-summary.test.mjs](../tests/w2-quality-and-summary.test.mjs)、[delivery-cancel.test.mjs](../tests/delivery-cancel.test.mjs)）；
  - Wave 3 绿地多 Worktree 单 Dev 子工作流真并行、越界写拒绝、冲突 fail-closed、受控同层并发调度与大仓上下文压缩（[greenfield-parallel-dev.test.mjs](../tests/greenfield-parallel-dev.test.mjs)）。
- **12 项环境跳过明细（如实记录，未伪造通过）**：1 项 macOS Seatbelt 隔离预检（当前验证机为 Windows）；11 项 Windows MXC 真实沙盒与运行时用例（需显式开启 `TASKFLOW_TEST_REAL_SANDBOX=1` 及本机 MXC 执行器）。

## 待完成与发版前检查（Wave 4B）

- **真实模型 3 项目基准与消融实测（待人工授权模型用量）**：运行 `node scripts/eval-pipeline.mjs --live --confirm-model-usage --cases all`，登记真实 `runId`、耗时、各节点模型调用次数、`unknownUsageCalls`、缺陷拦截与返工收敛数据及交付 ZIP SHA-256，随后再打 `v1.0.0` 标签。
- **团队人工调研项**：[product-brief.md](team/product-brief.md) 的 3 份用户访谈记录需由小组成员真实调研填写（严禁 AI 编造）。
- 过往阶段与历史验证档案见 [STATUS-before-sprint.md](archive/STATUS-before-sprint.md) 与 [integration-test-report.md](team/integration-test-report.md)。

## 已知边界与范围外说明

- 绿地交付范围为零依赖原生 Node.js Web 应用（`small-zero-dep` / `medium-modular` 档位）；存量模式支持本地 Git 仓库隔离 Worktree 增量改造，其测试命令采用最小白名单环境剥离密钥变量运行（`envIsolated: true`），在未配置外部沙盒执行器时诚实标注 `sandboxed: false`。
- 未配置 `EXECUTION_SANDBOX_EXE` 时，ZIP 冷启动复验标注为 `skipped`（`passed: null`、`checks_passed_cold_start_skipped`）并使 `releaseGate` 进入 `conditional_passed`，不伪装全绿。
- MCP 服务器当前仅支持配置、探测与手工试调用，未接入自动交付主链路。
