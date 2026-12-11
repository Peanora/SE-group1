# Taskflow 当前实现结构与架构设计

本文档描述 `feat/remediation-all`（基于 `main` + 架构演进 Wave 0–4A）的真实实现结构、数据流与安全边界。早期原型设计与演进历史见 [PROTOTYPE-before-sprint.md](archive/PROTOTYPE-before-sprint.md)。

## 1. 系统总体架构

```mermaid
flowchart TD
  UI["Studio 前端 (frontend/studio: React + Vite)"] -->|HTTP JSON / SSE| SRV["单机 HTTP 入口 (server.mjs)"]
  SRV --> RP["项目与变更路由 (lib/server/routes-projects.mjs)"]
  SRV --> RA["交付与工作流路由 (lib/server/routes-agentic.mjs)"]
  SRV --> RS["团队/模型/MCP/Factory 路由 (lib/server/routes-settings-tools.mjs)"]

  RP --> STORE["本地分文件主存储 (lib/core/store.mjs)"]
  RA --> SQLITE["SQLite WAL 索引与台账 (lib/core/sqlite-store.mjs)"]
  RA --> SSE["SSE 事件广播 (lib/server/sse-broker.mjs)"]
  RA --> ENG["工作流编辑与存量引擎 (lib/agentic/workflow-engine.mjs)"]
  RA --> DEL["绿地交付编排器 (lib/agentic/delivery.mjs)"]

  DEL --> SCHED["共享拓扑调度循环 (lib/agentic/workflow/scheduler.mjs)"]
  ENG --> SCHED
  SCHED --> PRE["前置阶段: intake -> meeting -> spec -> planning -> design_review -> change_impact"]
  SCHED --> EXEC["执行阶段: coding -> api_test -> e2e_test -> review -> release"]

  EXEC --> CODER["单 Dev 子工作流 & 多 Worktree 并行编码 (lib/agentic/coder.mjs + parallel-subworkflow.mjs)"]
  EXEC --> VER["独立测试与四席并审 (lib/agentic/nodes/api-test.mjs / e2e-test.mjs / review.mjs)"]
  EXEC --> ARCH["ZIP 封存与冷启动复验 (lib/agentic/delivery/archive.mjs)"]
  CODER --> RT["受控 Web 运行时与沙盒 (lib/runtime/web-runtime.mjs)"]
  VER --> RT
  ARCH --> RT
```

## 2. 核心编排与模块边界

### 2.1 共享拓扑调度、前置复杂度评估与双轨自适应路由
- **前置零 LLM 复杂度评估与双轨自适应路由（[complexity-router.mjs](../lib/agentic/complexity-router.mjs)）**：在启动前（`POST /api/projects/:projectId/assess-complexity`）与 `intake` 节点零 LLM 确定性计算 0–100 复杂度评分（覆盖需求条数/篇幅、核心实体、角色/鉴权、状态机/并发事务与安全边界 5 项可审计信号，阈值 `45` 及强复杂触发条件），自动路由双轨并支持人工覆写与降级告警：
  - **`simple` 轨（单 Dev 精简流）**：保留 3 席需求讨论会 `meeting`、`spec`、`planning`、`design_review` 与完整独立验收，编码阶段走轻量单 Dev 直连（`single_dev_direct`，不做分层与多 Worktree 拆包），采用 `small-zero-dep` 预算（`maxTotalCalls: 80`、`maxCoderTurnsPerAttempt: 26`、`maxCodeAttempts: 3`、`timeoutMs: 30min`）；
  - **`complex` 轨（多 Dev 并行复杂流）**：切换 `medium-modular` 档位并启用 Layer 0 契约冻结 + Layer 1+ 多 Worktree 并行单 Dev 子工作流（`multi_dev_parallel`），大幅拉升模型预算上限（`maxTotalCalls: 260..600`、`maxCoderTurnsPerAttempt: 56..120`、`maxCodeAttempts: 5..8`、`timeoutMs: 60..120min`）。
  - Studio 前端（`frontend/studio/Modals.tsx`、`NodeInspector.tsx`）在启动弹窗、运行态顶栏与 `intake`/`coding` 节点检视器中如实呈现轨道徽章、评分依据、人工覆写/降级告警、编码模式及实时 `已用/上限` 调用计数。
- **调度引擎（[scheduler.mjs](../lib/agentic/workflow/scheduler.mjs)）**：绿地与存量模式共用同一拓扑分层调度循环；支持对显式声明 `parallelSafe: true` 且写槽位无冲突的同层节点执行 `Promise.all` 真并发，否则保持确定性串行。
- **共享前置阶段（[shared-stages.mjs](../lib/agentic/workflow/shared-stages.mjs)）**：抽取 `meeting` / `spec` / `planning` / `design_review` 公共执行与产物登记逻辑，同时服务绿地节点（`lib/agentic/nodes/*.mjs`）与存量节点（[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs)）。
- **节点开关诚实生效（[delivery.mjs](../lib/agentic/delivery.mjs)、[nodes/context.mjs](../lib/agentic/nodes/context.mjs)）**：工作流草稿中显式关闭的可选节点（`meeting`、`planning`、`design_review`、`api_test`、`e2e_test`、`review`）真跳过（0 模型调用、状态记 `skipped`），并在 `releaseGate` 中标为 `conditional_passed`，不再伪装全绿。

### 2.2 规划门禁、测试左移与单 Dev 子工作流并发
- **真实 DAG 门禁（[planning.mjs](../lib/agentic/planning.mjs)、[nodes/planning.mjs](../lib/agentic/nodes/planning.mjs)）**：禁止静默向任务硬塞漏测需求；`validateTaskDagStructure` 基于模型原始输出检测环、未覆盖需求与超范围任务，不通过时触发 1 轮结构化修订，仍不通过则终止流水线。`task.md` 完整输出 PERT/CPM、输入/输出、接口契约、DoD 及 `design_review` 回填的 `TC-xxx` / `RSK-xxx` 关联。
- **测试左移（[design-review.mjs](../lib/agentic/design-review.mjs)）**：在编码之前冻结结构化 `test-cases.json`（含 `TC-xxx`、关联 `REQ-xxx`、前置条件、步骤、预期结果与层级）。
- **单 Dev 子工作流封装与多 Worktree 并发（[coder.mjs](../lib/agentic/coder.mjs)、[parallel-subworkflow.mjs](../lib/agentic/coder/parallel-subworkflow.mjs)、[write-scope.mjs](../lib/agentic/coder/write-scope.mjs)）**：
  - Layer 0 先由单 Dev 子工作流落地并冻结公共目录骨架、SQLite Schema 与共享接口契约；
  - Layer 1+ 同层内存在 ≥2 个 `writePaths` 互不重叠的任务时，按任务分配独立 Git Worktree，复用完整 `runAgenticCoder` 子工作流（含 Repo Map、按行 `read_file`、`grep_search`、写白名单强校验与 B 模块自检清单）并发编码；
  - 完成后先复核各路 diff 写边界，再按任务 ID 确定顺序 `--no-ff` 串行合并（冲突立即 `git merge --abort` fail-closed），最后执行集成层单测回归；每路任务记录精确的独立实测 `modelCalls`、`durationMs`、`commitSha` 与 `changedLoc`。
- **规模与预算配置化（[project-profile.mjs](../lib/runtime/project-profile.mjs)）**：支持 `small-zero-dep`（默认）与 `medium-modular` 受控档位，超时与调用预算贯通编码与验收全链路。

### 2.3 一等验收节点、三级精准回退与 AST 校验
- **拆解验收黑盒**：`api_test`（[api-test.mjs](../lib/agentic/nodes/api-test.mjs)）、`e2e_test`（[e2e-test.mjs](../lib/agentic/nodes/e2e-test.mjs)）、`review`（[review.mjs](../lib/agentic/nodes/review.mjs)）为三个独立一等 `DeliveryNodeHandler`：
  - **L1（API 短路与重复失败评审甄别）**：HTTP/SQLite 行为失败时直接携带失败用例与目标任务映射（[rework-targets.mjs](../lib/agentic/nodes/rework-targets.mjs)）打回 `coding`，本轮跳过 `e2e_test` 与 4 席 `review`；若连续两轮出现完全一致的失败签名且剩余测试重修轮次，在判定 `stalled` 前允许 1 次有界升级至 `review`（仍跳过 `e2e_test`），由评审甄别是否为测试脚本偏差（`verification_gap`）并在同候选按反放宽门禁修复，若确认为 `code_defect` 仍如实 `stalled`；
  - **L2（E2E 短路 / 验证缺口隔离）**：E2E 行为失败时跳过 `review` 直接定向打回前端任务（连续两轮一致失败同样允许 1 次有界升级至 `review` 甄别）；若为测试脚本语法或 `verification_gap`，仅在同候选快照（`sourceHash` 不变）上执行有界测试脚本重修，耗尽时停止为 `verification_failed` / `stalled`，绝不误转 `rework_code`；
  - **L3（四席并行审查定向返工）**：结合 Acorn AST 静态安全审计（[static-audit.mjs](../lib/agentic/static-audit.mjs)）与 ESLint 规则执行 4 席并发审查，阻塞缺陷按文件路径映射受影响任务定向返工，并跨轮追踪 Bug 生命周期。
- **反放宽与完整证据**：[validation.mjs](../lib/agentic/acceptance/validation.mjs) 使用 `acorn` AST 拦截空测试与永真断言（如 `assert.ok(true)`）、强制 `[REQ-xxx]` / `[TC-xxx]` 标签与覆盖基线保护；日志/报告按 `a{attempt}-r{round}` 防覆盖留存；E2E 失败自动抓图保存 PNG；零 LLM 生成标准 JUnit XML（[junit.mjs](../lib/agentic/acceptance/junit.mjs)）。

### 2.4 机器交接契约、报告治理与发布准出
- **紧凑交接与一页决策摘要（[context.mjs](../lib/agentic/context.mjs)、[checkpoint-artifacts.mjs](../lib/agentic/delivery/checkpoint-artifacts.mjs)、[reports.mjs](../lib/agentic/reports.mjs)）**：节点间通过字节有界的 `machinePayload` JSON 交接，长篇 Markdown 旁路渲染并在检查点仅存制品引用；任何终态（通过、有条件通过、失败或取消）均生成 ≤120 行的一页式 `executive-summary.md`。
- **诚实复验与准出（[archive.mjs](../lib/agentic/delivery/archive.mjs)、[nodes/release.mjs](../lib/agentic/nodes/release.mjs)）**：未配置沙盒跳过 `npm start` 冷启动时如实记录 `coldStart.passed: null`、`status: 'checks_passed_cold_start_skipped'`；RTM 存在未测需求、集成报告未通过或任一校验门禁被跳过时，`releaseGate.status` 明确记为 `conditional_passed` 并列出全部告警。

## 3. 存储、运行时与安全边界
- **持久化**：[store.mjs](../lib/core/store.mjs) 以本地分文件 JSON 为主存储，[sqlite-store.mjs](../lib/core/sqlite-store.mjs) 以 SQLite WAL 提供运行/检查点/审计台账镜像。
- **隔离执行**：绿地候选应用经 [web-runtime.mjs](../lib/runtime/web-runtime.mjs) 与平台受保护外壳运行（支持 Windows MXC / macOS Seatbelt 沙盒）；存量仓库测试命令在 [brownfield.mjs](../lib/agentic/brownfield.mjs) 中使用严格白名单环境（剥离 `LLM_API_KEY` 等全部凭据变量）执行并显式记录 `sandboxed` / `envIsolated` 标志。
- **前后端契约**：[lib/core/contracts.mjs](../lib/core/contracts.mjs) 与 [frontend/studio/contracts.ts](../frontend/studio/contracts.ts) 保持 1:1 一致，由 [a7-contracts-consistency.test.mjs](../tests/a7-contracts-consistency.test.mjs) 回归守护。
