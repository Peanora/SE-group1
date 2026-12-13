# Taskflow 状态与交接

## 当前基线

`main` 阶段审计基线为 `fc344a6`，当前全面整改分支为 `feat/se-audit-remediation`（基于 `fc344a6`，覆盖 Wave 1–4 防误绿守卫、上下文预算引擎、1+3 交付金字塔、前端 4 工作区重构、测试分层与文档对齐）。

| 当前入口 | 实现位置 |
| --- | --- |
| 本机服务和路由装配 | [服务入口](../server.mjs) |
| 交付运行生命周期、节点注册表与编排 | [交付服务](../lib/agentic/delivery/service.mjs)、[节点注册表](../lib/agentic/workflow/node-registry.mjs)、[编排](../lib/agentic/delivery.mjs)、[工作流](../lib/agentic/workflow-engine.mjs) |
| 上下文预算引擎与接口映射 | [上下文预算](../lib/agentic/context-budget.mjs)、[仓库接口映射](../lib/agentic/coder/interface-index.mjs) |
| 1+3 交付汇总与过程报告 | [报告门面](../lib/agentic/reports.mjs)、[总览与诊断](../lib/agentic/reports/summary.mjs)、[RTM](../lib/agentic/reports/rtm.mjs)、[PSP](../lib/agentic/reports/psp.mjs) |
| 项目存储与 SQLite 台账 | [项目存储](../lib/core/store.mjs)、[SQLite 台账](../lib/core/sqlite-store.mjs) |
| 模型角色配置和凭据保存 | [角色设置](../lib/core/agent-settings.mjs) |
| 沙盒适配、静态断言护栏与验收执行 | [平台选择](../lib/runtime/sandbox-platform.mjs)、[AST 断言护栏](../lib/agentic/acceptance/http-ast-guard.mjs)、[验收执行](../lib/agentic/acceptance/runner.mjs) |
| 前端 4 工作区与诊断界面 | [工作台入口](../frontend/studio/App.tsx)、[SSE 状态源](../frontend/studio/RunContext.tsx)、[交付总览](../frontend/studio/DeliverySummaryPanel.tsx)、[诊断卡片](../frontend/studio/DiagnosticActionCard.tsx) |

## 本轮整改验证证据（`feat/se-audit-remediation`）

- **静态检查与门禁**：`npm run check`（前后端 TypeScript 类型检查、223 个脚本语法检查、141 份 Markdown 248 处本地路径 0 断链）通过；`npm run lint` 对本分支所有改动文件达到 **0 warning**（全仓基线警告由 47 降至 45）。
- **分层测试套件**：新增 `npm run test:unit`（33 文件）、`npm run test:integration`（25 文件）、`npm run test:e2e`（2 文件）。全量 `npm test` 60/60 文件通过；本机启用真实 Windows MXC 沙盒（`TASKFLOW_TEST_REAL_SANDBOX=1`）补跑全部环境相关用例通过；macOS Seatbelt 用例在 Windows 环境下按平台条件跳过（未测）。
- **历史审计反例复验**：针对 `fc344a6` 审计包中的 4 项复现脚本（`engineering-check`、`logic-check`、`report-check`、`assertion-check`）在当前分支全部复跑验证：
  - 缺席会议席位、无关需求来源、PRD P0 遗漏、设计评审 0 词元命中、阶段顺序错位与核心节点禁用、同失败记录误标完成、持久化 ENOSPC 吞错、常真/无真实 HTTP 请求断言，均已转为 **fail-closed 拦截**。
  - 上下文规模：`coder` 初始输入压至约 16K 字符，16×128 KiB 大仓库单次审查请求压至约 27K 字符并按分片无遗漏审查。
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
