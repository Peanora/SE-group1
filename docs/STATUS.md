# Taskflow 状态与交接

## 当前基线

当前分支 `codex/se-evidence-integrity` 从 `feat/se-audit-remediation` 的 `8e82747` 开始整改。此前 `main` 基线为 `fc344a6`，下节保留历史验证记录。本轮覆盖会议证据核验、审批与版本绑定、工作流执行、存量项目回滚重测、测试矩阵与断言保护、预算恢复与并发预留、审查分片和历史包复验。

可在无模型凭据的干净检出中运行 `npm run check`、`npm run lint` 和 `npm test`，按提交号记录构建、测试和跳过项。离线回放只能验证流程和证据处理。纠正首次生成的静态控件文案要求需求原文与页面快照一致，已保存用例和操作后结果保持原断言。历史包复验不代表本版本已完成新的真实模型交付。

| 当前入口 | 实现位置 |
| --- | --- |
| 本机服务和路由装配 | [服务入口](../server.mjs)、[交付路由](../lib/server/routes-agentic.mjs) |
| 需求证据语义与审批绑定 | [证据核验](../lib/agentic/evidence-grounding.mjs)、[语义提取](../lib/agentic/evidence-semantics.mjs)、[需求上下文](../lib/agentic/requirements-context.mjs)、[审批绑定](../lib/agentic/delivery/approval-guard.mjs)、[PRD 与门禁审批](../lib/agentic/delivery/prd-approval.mjs) |
| 可执行工作流、节点注册表与自定义门禁 | [节点注册表](../lib/agentic/workflow/node-registry.mjs)、[绿地编译器](../lib/agentic/workflow/greenfield-compiler.mjs)、[自定义门禁节点](../lib/agentic/nodes/human-gate.mjs)、[编排](../lib/agentic/delivery.mjs)、[工作流引擎](../lib/agentic/workflow-engine.mjs) |
| 存量回滚与验证证据绑定 | [存量验证绑定](../lib/agentic/workflow/brownfield-verification.mjs)、[运行控制与回滚](../lib/agentic/workflow/controls.mjs) |
| 预算恢复、并发预留与审查分片 | [上下文预算](../lib/agentic/context-budget.mjs)、[用量日志恢复](../lib/agentic/delivery/usage-journal.mjs)、[审查分片](../lib/agentic/review/sharding.mjs)、[仓库接口映射](../lib/agentic/coder/interface-index.mjs) |
| 1+3 交付汇总、矩阵核验与过程报告 | [报告门面](../lib/agentic/reports.mjs)、[总览与诊断](../lib/agentic/reports/summary.mjs)、[RTM](../lib/agentic/reports/rtm.mjs)、[矩阵核验](../lib/agentic/reports/matrix-verification.mjs)、[PSP](../lib/agentic/reports/psp.mjs) |
| 项目存储、SQLite 台账与角色凭据 | [项目存储](../lib/core/store.mjs)、[SQLite 台账](../lib/core/sqlite-store.mjs)、[角色设置](../lib/core/agent-settings.mjs) |
| 沙盒、语义冻结护栏与历史包复验 | [平台选择](../lib/runtime/sandbox-platform.mjs)、[HTTP AST 护栏](../lib/agentic/acceptance/http-ast-guard.mjs)、[HTTP 语义冻结](../lib/agentic/acceptance/http-semantic-freeze.mjs)、[Playwright 语义冻结](../lib/agentic/acceptance/playwright-semantic-freeze.mjs)、[归档复验](../lib/agentic/delivery/archive.mjs)、[外壳变体](../lib/runtime/web-shell-variants.mjs) |
| 前端实际入口（[Vite 配置](../vite.config.mjs)） | 主工作台 [studio/index.tsx](../frontend/studio/index.tsx)（[index.html](../public/index.html) → [App.tsx](../frontend/studio/App.tsx)）、设置页 [settings/index.tsx](../frontend/settings/index.tsx)（`/api-settings.html`、`/agent-settings.html`）、工具页 [tools/index.tsx](../frontend/tools/index.tsx)（`/factory.html`、`/team.html`） |

## 历史阶段整改验证记录（`feat/se-audit-remediation`，基于 `fc344a6`）

- **静态检查与门禁**：`npm run check`（前后端 TypeScript 类型检查、223 个脚本语法检查、141 份 Markdown 248 处本地路径 0 断链）通过；`npm run lint` 对本分支所有改动文件达到 **0 warning**（全仓基线警告由 47 降至 45）。
- **分层测试套件**：新增 `npm run test:unit`（33 文件）、`npm run test:integration`（25 文件）、`npm run test:e2e`（2 文件）。全量 `npm test` 60/60 文件通过；本机启用真实 Windows MXC 沙盒（`TASKFLOW_TEST_REAL_SANDBOX=1`）补跑全部环境相关用例通过；macOS Seatbelt 用例在 Windows 环境下按平台条件跳过（未测）。
- **历史审计反例复验**：针对 `fc344a6` 审计包中的 4 项复现脚本（`engineering-check`、`logic-check`、`report-check`、`assertion-check`）在当前分支全部复跑验证：
  - 缺席会议席位、无关需求来源、PRD P0 遗漏、设计评审 0 词元命中、阶段顺序错位与核心节点禁用、同失败记录误标完成、持久化 ENOSPC 吞错、常真/无真实 HTTP 请求断言，均已转为 **fail-closed 拦截**。
  - 上下文规模：`coder` 初始输入压至约 16K 字符，16×128 KiB 大仓库单次审查请求压至约 27K 字符，按分片拆分待审内容并在分片不全时标为 `incomplete` 与 `unreviewedScope`（不代表模型审查无遗漏）。
  - 报告汇总：收敛为 `1+3` 交付金字塔（`DELIVERY-SUMMARY.md` + 3 份领域附录 `appendix-*.md` + 折叠的原始过程证据层），任何失败/中断路径均生成终端 `DELIVERY-SUMMARY.md`。
- **前端实机视觉验证**：使用本机 Edge Headless 对桌面 `1440×900` 与移动端 `390×844` 共 8 个核心视图（空白引导、失败阻塞诊断、1+3 交付总览、RTM/PSP 与上下文治理、语义缩放 DAG、工作流配置及窄屏视图）完成截图核验：0 `pageerror`、0 `console.error`、0 横向溢出。
- **真实模型试跑与待决项（诚实登记）**：
  - 在 `feat/se-audit-remediation` 整改期间，使用已授权 OpenAI GPT 角色配置（`gpt-5.4-mini` 负责 `spec`/`engineering`，`gpt-5.4` 负责 `coding`/`verification`/`review`）配真实 Windows MXC 沙盒执行了 3 次试跑：
    - Run 1（`6edb7447`，`b469de3`）：会议→PRD 门禁→规格→规划→设计评审→编码 11 轮→HTTP 11/11 全过，于 Playwright E2E 阶段触发初版 600K 累计输入预算熔断（`600,381 > 600,000`），暴露 Playwright 压缩阈值过宽问题，已于 `aab47dc` 修复。
    - Run 2（`ff05b0c9`，`aab47dc`）：首轮完成编码、HTTP 12/12 与真实桌面 Edge E2E 3/3 全过（`compactedCalls=73`、单次峰值 `24,181` tokens、`unknownUsageCalls=0`），独立审查检出 1 处真实浏览器断言缺口并路由 `reverify_same_candidate`；复验时触发 900K 固定累计预算上限（`901,868 > 900,000`），已于 `99b5c29` 改为保留未受影响套件并单场景定点补强。
    - Run 3（`42aacf11`，`99b5c29`）：PM 拆分为 6 项增量任务，前 5 项通过，`TASK-006` 在 `probe_browser` 连续失败未及时止损并触发固定 900K 累计预算上限（`907,319 > 900,000`）。已于 `bf67a79` 收紧 `probe_browser` 连续失败止损阈值至 4 次，并于 `f788f11` 将 `maxTotalInputTokens` 默认基线调整为 `2,000,000` 且在多任务/多 E2E 场景下随预算按比例扩容（上限 `6,000,000`）。
  - **未决项**：按用户要求已停止第 4 次真实 GPT 跑测，**本分支当前尚未登记一次状态为 `completed` 的完整真实模型交付 ZIP SHA-256**；合并至 `main` 发布前需补跑一次完整真实模型交付并回填运行编号、实际调用次数、未知用量数、耗时与交付包哈希。
- 历史阶段基线：`v0.3.0` 标签指向 `5bb2ac3`（见[冲刺发布说明](team/release-notes.md)），更早记录见[历史交接记录](archive/STATUS-before-sprint.md)。

## 已知边界与范围外说明

交付范围为零依赖 Node 小型 Web 应用的自动交付。控制器运行在单机，本地 JSON 为项目主存储（按项目串行写盘并在写失败时回滚内存），SQLite WAL 提供索引和台账镜像。模型凭据使用本机同目录对称加密以避免明文存储，能读取密钥和密文的主体仍可解密。需求会议使用多角色并发调用。新建项目默认由一名独立审查员在 API 和 E2E 之后按分片审查，每轮一次。

沙盒用例受平台、执行器及 `TASKFLOW_TEST_REAL_SANDBOX` 开关约束。任务卡列出的 12 项跳过是环境相关记录，每次回归按 TAP 日志分别登记跳过项和原因；macOS Seatbelt 用例仅在 macOS 宿主执行。已实现的接口与浏览器场景用于功能验收，压力与负载测试另需工作负载和独立环境。排程采用完成到开始（FS）关系，本期不建模其他依赖类型。需求到设计的确认由 PRD 和设计评审承担，本期没有单独的 SDR 角色与签核。团队按模块并行开发，并用带记录的异步 PR 交叉评审覆盖本期协作，无单列的结对编程或走查环节。进度用 WBS、甘特图和计划与实际对比，冲刺没有每日采集剩余故事点用于 Scrum 燃尽图。

静态规则与复验边界：PRD 证据语义分析（[evidence-grounding.mjs](../lib/agentic/evidence-grounding.mjs)）、HTTP/Playwright AST 与语义冻结（[http-ast-guard.mjs](../lib/agentic/acceptance/http-ast-guard.mjs)、[http-semantic-freeze.mjs](../lib/agentic/acceptance/http-semantic-freeze.mjs)、[playwright-semantic-freeze.mjs](../lib/agentic/acceptance/playwright-semantic-freeze.mjs)）及静态安全审计（[static-audit.mjs](../lib/agentic/static-audit.mjs)）均属有界确定性规则（依赖有限正则/词元模式及有限辅助函数内联深度：HTTP 护栏 12 层、HTTP 语义提取 8 层、Playwright 冻结 6 层），用于拦截正常研发与验收路径中的明显冲突、空断言与测试弱化，不构成无遗漏语义证明，未识别改写或动态逻辑仍需人工与实测核验。历史交付 ZIP 复验仅接受受信任外壳的封闭变体集合（`canonical-lf`、`legacy-crlf`、`legacy-windows-sandbox-lf`）及匹配原生 Playwright 夹具（含 `PREVIOUS_POLICY_HASH` 下未修改 v6 夹具），并始终以宿主受信任夹具运行；未配置 `EXECUTION_SANDBOX_EXE` 时冷启动记为跳过，不满足发布与下载门禁。
