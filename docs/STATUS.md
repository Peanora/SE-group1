# Taskflow 状态与交接

## 2026-12-12 控制器限定每次修正的范围

基线 `f427a7a`。标准增量流程的[局部修正](INCREMENTAL_ACCEPTANCE.md)按已分配的编号或位置合并草稿。缺陷补证只更新原问题的源码证据。历史设备借用项目 `b0376aac-a588-44ce-8711-9ed096234afb` 的第八片规格在离线回放中通过接口校验，保留了原有七个上游依赖。这里仅验证已保存答复的解析和合并。恢复和交付路径另见[离线流程测试](../tests/slice-lifecycle.test.mjs)。

## 2026-12-12 公共测试步骤与用例数据

本轮以 `0fb3640` 为基线。标准增量流程的[公共准备步骤](../lib/agentic/acceptance/fixtures.mjs)由程序登记和复用。测试可以按用例传入不同的业务数据。旧检查点中的名称仍可被引用，已冻结的脚本、状态码和断言不变。[离线测试](../tests/fixture-catalog.test.mjs)覆盖参数隔离、重复定义、越权改写、循环依赖和错误回读。

## 2026-12-12 由程序组装详细规格

本轮以 `0cd5c46` 为基线，把接口契约的拼装交回程序。模型按行给出各接口的业务条件，普通模式允许只修正无效的接口。概要和测试步骤遇到格式错误时也可以保留能够独立读取的部分。所有结果重新过原校验，评审必须独立完成。参见[增量验收说明](INCREMENTAL_ACCEPTANCE.md)和[草稿测试](../tests/incremental-drafts.test.mjs)。

## 2026-12-12 基础功能验收

新建标准增量项目默认执行[基础功能验收](INCREMENTAL_ACCEPTANCE.md)。从已批准的接口索引中为每条有业务接口的需求选一个主操作，切片只独立验证新增操作。最终按片回归接口，桌面和手机跑同一条业务流程，然后一次独立代码评审、解压复验。保留增量规格、开发者自检、静态检查、断言与版本核对。没有单列异常、边界、并发和非功能专项测试。

旧概要继续按原计划执行。[分配测试](../tests/acceptance-ownership.test.mjs)核查需求与断言归属，[离线全过程](../tests/slice-lifecycle.test.mjs)同时验证基础模式、完整模式和失败停止。离线结果不能证明真实模型已交付。

## 2026-12-12 增量验收完整模式

本轮在 `ef7bc0d` 上调整了[单 Dev 增量流程](INCREMENTAL_ACCEPTANCE.md)。自动模式直接登记原文，控制器编排任务、推导文件归属并编译 API 和浏览器断言。QA 逐批给出目标，独立评审通过后冻结用例。普通模式允许局部修正未批准的草稿，业务驳回和已执行的失败不得当作格式问题改写。最终 API 按片回归，E2E 按场景重放，Review 复核跨片业务及被后续改动的文件。交付包保留完整规格和分批复验计划。评测入口支持 `--stop-on-first-failure`，在此模式下首个错误终止本次评测。

跨功能的验收用例现在按接口就绪时点执行。普通模式下，修复 Agent 可以根据具体驳回意见修订本片设计。切片独立检查失败时，只有核实到实现文件的代码缺陷才能进入局部修复，复验沿用原测试。首错模式禁止这些修复。详见[修复权限](INCREMENTAL_ACCEPTANCE.md#出错时的修复权限)。

[验收归属](../tests/acceptance-ownership.test.mjs)覆盖逐条派发、非功能要求跟随业务和逐用例核实结果。[故障注入](../tests/reliable-increments.test.mjs)与[离线全过程](../tests/slice-lifecycle.test.mjs)覆盖原文绑定、结构校验、批准、阻断、断点恢复、跨片评审和归档复验。下列历史运行仅证明当时的版本，真实交付以对应版本的运行编号、测试证据和归档哈希为准。

## 历史基线

- **工作分支**：`feat/remediation-all`（基于已合入全部 6 模块 F/A/B/C/D/E 的 `main` + 架构演进 Step 1–4 `b7d935c`，完成全量整改 Wave 0 ～ Wave 4B、前置复杂度评估与双轨自适应路由、L1/L2 重复失败评审甄别及 Gemini 3.x 兼容实测）。
- **核心入口对照**：

| 模块域 | 实现位置 |
| --- | --- |
| 本机服务、SSE 与分域路由 | [server.mjs](../server.mjs)、`lib/server/routes-*.mjs` |
| 绿地交付编排、双轨复杂度路由与一等节点 | [delivery.mjs](../lib/agentic/delivery.mjs)、[complexity-router.mjs](../lib/agentic/complexity-router.mjs)、[scheduler.mjs](../lib/agentic/workflow/scheduler.mjs)、`lib/agentic/nodes/*.mjs` |
| 单 Dev 子工作流与绿地多 Worktree 并发编码 | [coder.mjs](../lib/agentic/coder.mjs)、[parallel-subworkflow.mjs](../lib/agentic/coder/parallel-subworkflow.mjs)、[write-scope.mjs](../lib/agentic/coder/write-scope.mjs) |
| 独立测试、AST 校验、截图、JUnit 与四席审查 | [acceptance.mjs](../lib/agentic/acceptance.mjs)、[validation.mjs](../lib/agentic/acceptance/validation.mjs)、[junit.mjs](../lib/agentic/acceptance/junit.mjs)、[review.mjs](../lib/agentic/acceptance/review.mjs) |
| Acorn AST 静态安全审计与零 LLM 报告聚合 | [static-audit.mjs](../lib/agentic/static-audit.mjs)、[reports.mjs](../lib/agentic/reports.mjs) |
| 存储、SQLite 台账、规模档位与沙盒隔离 | [store.mjs](../lib/core/store.mjs)、[sqlite-store.mjs](../lib/core/sqlite-store.mjs)、[project-profile.mjs](../lib/runtime/project-profile.mjs)、[web-runtime.mjs](../lib/runtime/web-runtime.mjs) |

## 当前验证证据（离线全量门禁 · 零付费模型调用）

- **静态检查与文档守卫（`npm run check`）**：前端 `tsc --noEmit` 0 错、后端 `tsconfig.server.json` 0 错、全部 `.mjs`/`.cjs` 脚本语法检查通过、Markdown 断链及禁止 `file://` 绝对路径检查 0 错。
- **代码规范门禁（`npm run lint`）**：ESLint 基线警告已由冲刺初期 `186` 收紧至 `53`，所有改动与新增文件 **0 警告**（无 `eslint-disable`）。
- **自动化测试（`npm test`）**：**310 项（298 通过 / 0 失败 / 0 取消 / 12 环境跳过）**，新增覆盖：
  - Wave 0 诚实性与安全门禁（[w0-honesty-gates.test.mjs](../tests/w0-honesty-gates.test.mjs)、[w0-security-and-switches.test.mjs](../tests/w0-security-and-switches.test.mjs)）；
  - Wave 1 一等验收节点拆解、三级短路回退、L1/L2 重复失败评审甄别、测试左移 `test-cases.json`、Acorn AST 反放宽、轮次日志、E2E 失败截图与 JUnit XML（[split-acceptance-routing.test.mjs](../tests/split-acceptance-routing.test.mjs)、[w1-shift-left-and-artifacts.test.mjs](../tests/w1-shift-left-and-artifacts.test.mjs)）；
  - Wave 2 工程级 `task.md`、紧凑机器交接、检查点引用化、一页 `executive-summary.md`、Acorn AST 静态审计与三阶段取消路径（[w2-quality-and-summary.test.mjs](../tests/w2-quality-and-summary.test.mjs)、[delivery-cancel.test.mjs](../tests/delivery-cancel.test.mjs)）；
  - Wave 3 绿地多 Worktree 单 Dev 子工作流真并行、越界写拒绝、冲突 fail-closed、受控同层并发调度与大仓上下文压缩（[greenfield-parallel-dev.test.mjs](../tests/greenfield-parallel-dev.test.mjs)）；
  - 双轨自适应复杂度路由（零 LLM 评分、阈值与强复杂触发、人工覆写/降级告警、复杂轨 260–600 调用与 30m/60–120m 宽裕超时，见 [complexity-router.test.mjs](../tests/complexity-router.test.mjs) 与前端双轨差异化 [agentic-workbench-browser.test.mjs](../tests/agentic-workbench-browser.test.mjs)）。
- **12 项环境跳过明细（如实记录，未伪造通过）**：1 项 macOS Seatbelt 隔离预检（当前验证机为 Windows）；11 项 Windows MXC 真实沙盒与运行时用例（需显式开启 `TASKFLOW_TEST_REAL_SANDBOX=1` 及本机 MXC 执行器）。

## 双轨自适应路由实测证据（授权模型：`gemini-3.5-flash`）

- **执行环境与双轨验证**：经用户授权使用 `.env` `gemini-3.5-flash`（经 Google AI Studio OpenAI 兼容端点，补齐多轮 `extra_content.google.thought_signature` 回传与 `LLM_REASONING_EFFORT`），通过 `scripts/eval-pipeline.mjs --live --confirm-model-usage --local-runtime --track auto` 实测双轨（报告位于忽略目录 `output/eval-gemini-dualtrack/`，不提交仓库，`unknownUsageCalls = 0`）：
  - **`01-light-crud`（`--track auto` → `simple` 单 Dev 精简轨，运行 `02c847fe-87c7-4cfc-b652-2ec70d3038ed`）**：评分 `8/100 → simple`（`small-zero-dep`、`single_dev_direct`、预算上限 `80`），保留三席 `meeting` 并单 Dev 首轮一次收敛为 **`succeeded`**，耗时 **327s**，共 **39 / 80** 次调用（`639,631` in / `52,106` out tokens），单测 `1/0`、HTTP `8/0`、Edge 双视口 E2E `2/0`、4 席审查 0 阻塞，交付 ZIP SHA-256 `2261fec6ae4289ae0bd76c51a1107a0697c050890e340600da62fb5b38861a23`（`checks_passed_cold_start_skipped`）。
  - **`02-stateful-workflow`（`--track auto` → `complex` 多 Dev 并行轨，运行 `b9787dda-643d-4d56-b7f5-6bf298335cfa`）**：评分 `69/100 → complex`（`multi_dev_parallel`、动态预算 `260–335`），首趟暴露并修复 Playwright 强等 `networkidle` 导致长连接/轮询应用冒烟 12s 超时缺陷（`e8616e9`）；复测以 `reasoning_effort=medium` 一次通过 `meeting → spec → planning → design_review → coding`（多 Worktree 并行编码 + 单测 + Edge 冒烟，37 调用 / 212s），在 `api_test` 被 Acorn AST 校验诚实拦截模型生成的空洞断言（`Vacuous assertion: assert.ok(...)`）并以 `verification_failed` 停机（跳过 `e2e_test`/`review`，0 假绿，60/260 调用）。

## Wave 4B 真实模型实测与消融证据（授权模型：`deepseek-flash`）

- **执行环境与安全边界说明**：经用户明确授权用量，通过 `scripts/eval-pipeline.mjs --live --confirm-model-usage --local-runtime` 使用 `.env` 真实模型 `deepseek-flash` 执行三项目梯度与四组消融实测（所有运行 `unknownUsageCalls = 0`；报告输出在本地忽略目录 `output/eval-wave4b/`，不提交仓库）。因当前非交互式 Agent 终端嵌套 Windows MXC 返回 `0xC0000142`（与 [VERIFICATION.md](VERIFICATION.md) 一致），本次使用显式 `--local-runtime` 协议校验本地运行时并如实标记 `sandboxMode = local_runtime_unboxed`、`coldStartStatus = skipped`；生产代码 MXC 隔离门禁保持原状未放宽。完整 MXC 冷启复验可在常规桌面会话（`WinSta0\Default`）去掉 `--local-runtime` 复核。
- **实测发现并修复的真实工程缺陷（提交 `cfca917`..`a55801b`）**：`spec`/`design_review`/`meeting`/`httpTestCode` 在长需求下的输出 token 截断；非末层 `run_self_check` 误触发完整 HTTP+Edge 冒烟；并行子工作流轮次分配不足与写域提示不足；提交前清单校验仅报首项导致多轮失败；末层已有文件未先做自检即额外进入循环；返工超长受影响文件整文件跳过导致逐行盲改。
- **实测核验汇总（详见 [VERIFICATION.md](VERIFICATION.md) `2026-12-11` 节）**：
  - `01-light-crud`（`small-zero-dep` · `full`）：实证 Layer 2 双 Git Worktree 真并行（拦截越权写文件并在 42.7s 确定性合并）、`api_test` 实测最高 **49/49 通过**（L1 短路返工收敛）、真实 Microsoft Edge 桌面+移动 `e2e_test` 拦截 UI 缺陷并触发 L2 短路跳过 `review`；优化返工上下文后单次全链路 `ab969734` 降至 **62 次调用**（275s，单测 10/10、API 28/30，剩余 2 项一致失败由 `Stalled` 诚实止损，0 假绿）。
  - `01-light-crud` 四组消融对照：`no_design_review` 真实跳过 `design_review`（0 调用、总调用 59 次较 `full` 80 次降 21 次，单测 43/43、API 37/37，E2E 拦截统计刷新超时并触发 `Stalled`）；`no_review` 验证 `api_test` 生成失败时 L1 `verification_failed` 诚实停机并跳过 `e2e_test`/`review`（34 次调用，0 误返工）；`no_e2e_test` 在 48 次调用止于并行子工作流轮次上限。
  - `02-stateful-workflow`（`small-zero-dep` · `full`）：通过 `meeting`（9 需求/15 AC）→ `spec` → `planning` → `design_review`（40 测试用例/5 RMMM 风险）→ `coding`（17/17 单测、1363 SLOC、10 文件），实测暴露 `httpTestCode` 8192 token 截断并在 `b843e77` 提至 12288。
  - `03-medium-multi-entity`（`medium-modular` · `full`）：通过 `meeting`（15 需求/3 Persona/15 AC）→ `spec`（18 需求/38 接口）→ `planning`（9 任务）→ `design_review`（45 测试用例/5 RMMM 风险）→ `coding` 第 1 轮 → `api_test`（真实生成并执行 51 条 HTTP/SQLite 测试）→ L1 短路 → 第 2 轮返工（92 次调用、623s，止于连续只读停滞，已在 `b843e77` 加入只读 6 轮提醒）。

## 待完成与发版前检查

- **常规桌面 MXC 冷启封包复验（可选，视 `v1.0.0` 发版要求）**：在本地 `WinSta0\Default` 桌面 PowerShell 会话运行 `node scripts/eval-pipeline.mjs --live --confirm-model-usage --case 01-light-crud --ablation full`（不带 `--local-runtime`），获取完整 MXC 冷启 `passed` 与正式交付 ZIP SHA-256，随后打 `v1.0.0` 标签。
- **团队人工调研项**：[product-brief.md](team/product-brief.md) 的 3 份用户访谈记录需由小组成员真实调研填写（严禁 AI 编造）。
- 过往阶段与历史验证档案见 [STATUS-before-sprint.md](archive/STATUS-before-sprint.md) 与 [integration-test-report.md](team/integration-test-report.md)。

## 已知边界与范围外说明

- 绿地交付范围为零依赖原生 Node.js Web 应用（`small-zero-dep` / `medium-modular` 档位）；存量模式支持本地 Git 仓库隔离 Worktree 增量改造，其测试命令采用最小白名单环境剥离密钥变量运行（`envIsolated: true`），在未配置外部沙盒执行器时诚实标注 `sandboxed: false`。
- 未配置 `EXECUTION_SANDBOX_EXE` 时，ZIP 冷启动复验标注为 `skipped`（`passed: null`、`checks_passed_cold_start_skipped`）并使 `releaseGate` 进入 `conditional_passed`，不伪装全绿。
- MCP 服务器当前仅支持配置、探测与手工试调用，未接入自动交付主链路。
