# SE 课程最终大作业：6 人按模块升级与分工规划（FROZEN v1.0 · Agent 直发开工版）

> **契约状态**：**FROZEN v1.0（已锁死）** — 无需再开会讨论字段名，6 个成员的 Coding Agent 直接按本文件与代码契约源开工。  
> **唯一代码契约源（Single Source of Truth）**：
> - 后端共享契约：[lib/core/contracts.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/core/contracts.mjs)（所有后端模块直接 `import`，严禁手拼枚举/路径字符串）
> - 前端共享类型：[frontend/studio/contracts.ts](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/contracts.ts)（前端直接 `import type`，由 `tsc --noEmit` 强校验）
> - 统一 HTTP 错误格式：沿用 [server.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/server.mjs) 既有规范 `throw new HttpError(status, message)` → 返回 `{ "error": "..." }`；校验失败用 `400`/`422`，越界用 `403`，不存在用 `404`，版本/提交冲突用 `409`。
>
> **目标定位**：保留现有「0→1 全栈 Web 生成 + 独立 HTTP/SQLite & 真实 Edge E2E + 三席并行 Review + PERT/CPM/RTM/PSP 全套软工量化度量」核心优势，并行补齐 4 块最影响终期答辩评分的工程能力：
> 1. **`node:sqlite`（WAL 事务）+ SSE 实时事件推流底座**；
> 2. **需求工程深化**（多角色跨席交叉质疑 Critique + 证据引用强校验 + 不可变基线）；
> 3. **可编辑工作流与可控状态机**（改流程 → 三层校验与影响分析 → 锁版执行 → 暂停/人工门禁/单节点重试/安全回滚）；
> 4. **Git Worktree 隔离 + 本地已有 Git 仓库增量研发模式**（`1→N` 存量代码演进与安全回滚）。

---

## 一、6 人按模块分工总览（严禁越界修改）

| 成员 | 负责模块 | 独立分支名 | 独占修改文件/目录 | 禁止擅动（防合并冲突） |
| --- | --- | --- | --- | --- |
| **成员 1** | 存储底座与 SSE 实时事件流 | `feat/sqlite-sse` | `lib/core/sqlite-store.mjs`（新）、`lib/server/sse-broker.mjs`（新）、`lib/core/store.mjs`、`tests/sqlite-store-and-sse.test.mjs`（新） | `lib/agentic/*`、`frontend/*` |
| **成员 2** | 需求交叉质疑与防幻觉基线 | `feat/hama-meeting` | `lib/agentic/meeting.mjs`、`lib/agentic/prompts/meeting.mjs`、`lib/agentic/design-review.mjs`、`lib/agentic/prompts/design-review.mjs`、`lib/core/source-change-service.mjs`、`tests/agentic-meeting.test.mjs`、`tests/agentic-design-review.test.mjs` | `lib/core/store.mjs`、`frontend/*`、`lib/runtime/*` |
| **成员 3** | 可编辑工作流引擎与可控状态机（主程） | `feat/workflow-engine` | `lib/agentic/workflow-validator.mjs`（新）、`lib/agentic/workflow-engine.mjs`（新）、`lib/agentic/delivery.mjs`、`lib/agentic/delivery/service.mjs`、`lib/agentic/context.mjs`、`lib/server/routes-agentic.mjs`、`tests/workflow-engine.test.mjs`（新） | `frontend/*`、`lib/runtime/git-worktree.mjs` |
| **成员 4** | Git Worktree 隔离与存量仓库增量开发 | `feat/git-worktree` | `lib/runtime/git-worktree.mjs`（新）、`lib/agentic/brownfield.mjs`（新）、`lib/agentic/coder.mjs`、`lib/agentic/coder/workspace.mjs`、`lib/agentic/prompts/coder.mjs`、`tests/git-worktree-brownfield.test.mjs`（新） | `lib/core/store.mjs`、`frontend/*`、`lib/server/*` |
| **成员 5** | Studio 前端工作台升级 | `feat/studio-editor` | `frontend/studio/TaskDagView.tsx`、`ExecutionFlowChart.tsx`、`NodeInspector.tsx`、`Modals.tsx`、`Views.tsx`、`App.tsx`、`api.ts`、`types.ts`、`studio.css` | `lib/*`、`server.mjs` |
| **成员 6** | 独立验收、软工度量、集成测试与答辩交付 | `feat/qa-integration` | `lib/agentic/acceptance.mjs`、`lib/agentic/acceptance/review.mjs`、`lib/agentic/reports.mjs`、`lib/agentic/static-audit.mjs`、`tests/final-integration-e2e.test.mjs`（新）、`docs/STATUS.md`、`docs/API.md`、`README.md` | 不改 1~5 号核心引擎实现 |

> **共享基线文件保护**：[lib/core/contracts.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/core/contracts.mjs) 与 [frontend/studio/contracts.ts](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/contracts.ts) 已冻结为 `v1.0.0`，**所有分支禁止私自改名或删字段**；确需新增可选字段须统一同步这两个文件。

---

## 二、已锁死的 3 份接口契约（FROZEN v1.0）

### 契约 A：SQLite 存储与 SSE 实时事件总线（成员 1 实现）

1. **SQLite 数据库位置与参数**：
   - 文件路径：`path.join(store.directory, 'taskflow.sqlite')`
   - 必须开启：`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`
   - 必须建表：`projects`、`workflow_versions`、`runs`、`node_attempts`、`checkpoints`、`audit_events`（见 `docs/tasks/final-team-plan.md` 字段约定，外键级联删除）。
2. **Store 对外导出与方法签名（向后 100% 兼容现有 `ProjectStore`）**：
   - 导出类：`export class SqliteProjectStore`（`lib/core/sqlite-store.mjs`），并在 `lib/core/store.mjs` 中保持 `ProjectStore` 兼容导出（默认或通过配置使用 SQLite）。
   - 必选方法：
     - `await store.init()`（若目录存在旧 JSON 项目且 SQLite 为空，自动一次性迁移导入；将上次残留 `running` 标记为 `interrupted_recoverable`）
     - `store.list()` / `store.get(projectId)` / `store.getRun(projectId, runId)` / `await store.create(input)` / `await store.updateProject(projectId, updater)` / `await store.delete(projectId)`（与原签名完全一致）
     - `store.saveWorkflowVersion(projectId, versionRecord)` → 返回 `WorkflowVersionRecord`
     - `store.listWorkflowVersions(projectId)` → 返回按 `versionNumber DESC` 排序的 `WorkflowVersionRecord[]`
     - `store.getWorkflowVersion(projectId, versionId)` → 找不到抛 `HttpError(404, ...)`
     - `store.recordNodeAttempt(runId, attemptRecord)` → `void`
     - `store.listNodeAttempts(runId)` → `attemptRecord[]`
     - `store.recordCheckpoint(runId, checkpointRecord)` → `CheckpointRecord`
     - `store.listCheckpoints(runId)` → 按 `createdAt DESC` 排序的 `CheckpointRecord[]`
     - `store.appendAuditEvent({ projectId, runId = null, nodeId = null, eventType, actor = 'system', payload = {} })` → `{ seq, projectId, runId, nodeId, eventType, actor, payload, createdAt }`
     - `store.queryAuditEvents({ projectId = null, runId = null, eventType = null, sinceSeq = 0, limit = 200 })` → `AuditEventRecord[]`
3. **SSE Broker（`lib/server/sse-broker.mjs`）**：
   - 导出工厂：`export function createSseBroker({ store })`
   - 方法：
     - `broker.subscribe({ request, response, projectId, runId })`：写 `200 text/event-stream`，读取 `Last-Event-ID`（或 `?sinceSeq=`）从 `store.queryAuditEvents` 补发历史事件，每 `SSE_HEARTBEAT_MS`（15s）发 `event: heartbeat`，连接关闭时清理句柄；
     - `broker.publish({ projectId, runId, nodeId = null, eventType, data = {}, actor = 'engine' })`：先落库 `store.appendAuditEvent`，再用 `createSsePayload` 组帧向所有订阅该 `runId` 的客户端推送。
   - HTTP 路由：`GET /api/projects/:projectId/runs/:runId/events`（走 `WORKFLOW_API_ROUTES.runEvents`）。

---

### 契约 B：可编辑工作流图 & 运行控制 API（成员 3 实现后端，成员 5 实现前端）

所有数据结构严格对应 [frontend/studio/contracts.ts](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/contracts.ts) 与 [lib/core/contracts.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/core/contracts.mjs)：

| 接口 | 方法 | 请求体 | 成功响应 | 错误码约定 |
| --- | --- | --- | --- | --- |
| `/api/projects/:projectId/workflow-draft` | `GET` | 无 | `200 { draft, versions, validation }` | `404` 项目不存在 |
| `/api/projects/:projectId/workflow-draft` | `PUT` | `{ draft, changedNodeIds?: string[] }` | `200 { draft, versions, validation, impact }` | `400` 格式无效 |
| `/api/projects/:projectId/workflow-versions/lock` | `POST` | `{ label?: string }` | `201 { version }` | `422 { error, validation }` 存在 Error 校验项 |
| `/api/git-repos/inspect` | `POST` | `{ repoPath: string, expectedCommit?: string \| null }` | `200 { repo }`（`GitRepoInspection`） | `400`/`403`/`404`/`409` |
| `/api/projects/:projectId/runs` | `POST` | 兼容旧参数 + 可选 `{ workflowVersionId?, executionMode?, targetRepoPath?, sourceCommit? }` | `201 { run }` | `400`/`409`/`422` |
| `/api/projects/:projectId/runs/:runId/control/pause` | `POST` | `{}` | `200 { run }` | `409` 非运行态 |
| `/api/projects/:projectId/runs/:runId/control/resume` | `POST` | `{}` | `200 { run }` | `409` 不可恢复态 |
| `/api/projects/:projectId/runs/:runId/control/human-decision` | `POST` | `{ nodeId, action: 'approve'\|'revise'\|'reject', feedback? }` | `200 { run }` | `400` 驳回无反馈；`409` 非等待人工态 |
| `/api/projects/:projectId/runs/:runId/control/retry-node` | `POST` | `{ nodeId, feedback? }` | `200 { run }` | `404` 节点不存在；`409` 运行中 |
| `/api/projects/:projectId/runs/:runId/control/rollback` | `POST` | `{ checkpointId }` | `200 { run, rescueRef, restoredCommitSha }` | `404` 检查点不存在 |

> **关键约束**：`workflow-validator.mjs` 必须导出纯函数：
> - `export function validateWorkflowGraph(draft)` → `WorkflowValidationReport`
> - `export function analyzeChangeImpact(previousDraft, nextDraft, changedNodeIds = [])` → `{ changedNodeIds, affectedDownstreamIds }`

---

### 契约 C：需求证据、交叉质疑与 Git Worktree（成员 2 & 成员 4 实现）

#### C.1 需求证据与交叉质疑（成员 2）
- 必须复用 `buildSourceEvidenceSegments(rawText)`（来自 `lib/core/contracts.mjs`）生成 `SRC-01`, `SRC-02`, ...；
- `runRequirementsMeeting(...)` 返回对象在保持现有字段 100% 兼容的基础上，新增：
  - `sourceSegments`: `SourceEvidenceSegment[]`
  - `critiques`: `MeetingCritiqueItem[]`（包含 `fromRole / targetRole / severity / issue / sourceIds / resolution`）
  - `evidenceAudit`: `{ validCitations: number, invalidCitationsRemoved: number, warnings: string[] }`
  - `baseline`: `BaselineRef`（`{ baselineId, parentBaselineId, sha256, createdAt }`）

#### C.2 Git Worktree 与存量仓库引擎（成员 4）
- `lib/runtime/git-worktree.mjs` 必须命名导出以下 7 个函数（全部异步 `async` 或同步返回 Promise，参数一律解构对象，字段名一字不差）：
  1. `inspectLocalGitRepo({ repoPath, expectedCommit })` → `Promise<GitRepoInspection>`（`expectedCommit` 不匹配当前 `HEAD` 抛 `HttpError(409, ...)`）
  2. `provisionWorktree({ repoPath, worktreesRoot, runId, baseCommit })` → `Promise<{ worktreePath, branchName, baseCommitSha }>`
  3. `resolveInsideWorktree(worktreePath, candidatePath)` → `string`（越界或空字节抛 `HttpError(403, ...)`）
  4. `createCheckpoint({ worktreePath, runId, nodeId, message })` → `Promise<{ commitSha, gitTag, changedFiles }>`
  5. `rewindToCheckpoint({ worktreePath, runId, targetCommitSha })` → `Promise<{ rescueRef, restoredCommitSha }>`（`rescueRef` 必须以 `RESCUE_REF_PREFIX` 即 `refs/taskflow-rescue/` 开头）
  6. `diffSinceCommit({ worktreePath, baseCommitSha })` → `Promise<WorktreeDiffSummary>`
  7. `removeWorktree({ repoPath, worktreePath, keepBranch = true })` → `Promise<{ removed: boolean }>`
- `lib/agentic/brownfield.mjs` 必须命名导出：
  - `runBrownfieldDeliveryStep({ llm, repoPath, sourceCommit, requirements, spec, taskPlan, worktreesRoot, runId, verifyCommand, maxTurns, tracer, signal })` → `Promise<{ ok, worktreePath, branchName, baseCommitSha, headCommitSha, diff, testResult, filesModified, receipts }>`

---

## 三、分批合并顺序与集成门禁

1. **先决条件**：主分支（当前基线）必须先完成一次干净的 `git commit`（含 `lib/core/contracts.mjs`、`frontend/studio/contracts.ts` 和本文件），然后 6 人全部从该提交切出各自独立分支。
2. **合并顺序**：
   - **批次 1（可同时合）**：`feat/sqlite-sse`（成员 1）+ `feat/hama-meeting`（成员 2）+ `feat/git-worktree`（成员 4）
   - **批次 2**：`feat/workflow-engine`（成员 3，拉取批次 1 后串联真 SQLite、真交叉质疑与真 Worktree）
   - **批次 3**：`feat/studio-editor`（成员 5，对接真接口联调）→ `feat/qa-integration`（成员 6，全链路集成测试 + 真实模型双案例实测 + 文档同步）
3. **每次合并硬门禁**：必须通过 `npm run check`（`tsc --noEmit` + 全脚本语法检查）与 `npm test`（0 失败），不带红灯合入主分支。

---

## 四、直接复制发给 6 个队友 Agent 的开工 Prompt（开箱即用）

> 每个队友开一个干净的 Coding Agent 会话，先切到自己对应分支，再把下面自己那一段原封不动发给 Agent 即可。

### 给【成员 1】的 Agent Prompt（分支：`feat/sqlite-sse`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md（重点看“契约 A”）和 lib/core/contracts.mjs、lib/core/store.mjs。
你负责【成员 1：SQLite 存储底座 + SSE 实时事件总线】。

严格文件边界（只允许新建/修改以下文件）：
- 新建 lib/core/sqlite-store.mjs
- 新建 lib/server/sse-broker.mjs
- 修改 lib/core/store.mjs（保持原有 ProjectStore 接口 100% 向后兼容，接入 SQLite）
- 新建 tests/sqlite-store-and-sse.test.mjs

硬性要求：
1. 使用 Node.js 22 原生 `node:sqlite`（零新增 npm 依赖），开启 WAL 模式与外键约束，所有多步写入用事务包裹。
2. 完整实现契约 A 的 6 张表与全部方法签名，并支持从旧 JSON 项目目录自动一次性迁移导入；init() 时将上次异常残留的 `running` 标记为 `interrupted_recoverable`。
3. sse-broker.mjs 必须复用 `lib/core/contracts.mjs` 的 `SSE_EVENT_TYPES`、`SSE_HEARTBEAT_MS`、`createSsePayload`，支持 `Last-Event-ID` 断线补发与心跳保活，连接关闭无内存泄漏。
4. 严禁修改 lib/agentic/*、frontend/*、lib/core/contracts.mjs。
5. 完成后运行 `npm run check` 和 `npm test` 确认全部通过并报告结果。
```

### 给【成员 2】的 Agent Prompt（分支：`feat/hama-meeting`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md（重点看“契约 C.1”）和 lib/core/contracts.mjs、lib/agentic/meeting.mjs、lib/agentic/prompts/meeting.mjs、lib/agentic/design-review.mjs。
你负责【成员 2：需求工程交叉质疑 + 防幻觉证据强校验 + 不可变基线】。

严格文件边界（只允许修改以下文件）：
- lib/agentic/meeting.mjs
- lib/agentic/prompts/meeting.mjs
- lib/agentic/design-review.mjs
- lib/agentic/prompts/design-review.mjs
- lib/core/source-change-service.mjs
- tests/agentic-meeting.test.mjs
- tests/agentic-design-review.test.mjs

硬性要求：
1. 直接 import `lib/core/contracts.mjs` 的 `buildSourceEvidenceSegments` 和 `SOURCE_SEGMENT_ID_RE`，在 meeting 入口为原始需求切段编号（SRC-01, SRC-02...）。
2. 在第 1 轮三席并发提案后，增加第 2 轮跨角色并发交叉质疑（Critique），主持人基于「提案 + 交叉质疑」逐条裁决并完整渲染进 `meeting-minutes.md`（保留对旧 mock 响应的保守兼容，不破坏现有测试）。
3. 实现代码级 Fail-Closed 证据校验：剔除模型编造的不存在 `SRC-xx` 编号，记录 `evidenceAudit`，并生成不可变 `baseline`（baselineId / parentBaselineId / sha256）。
4. 为 design-review 输出同样绑定 `baseline` 哈希并支持后续人工审批门禁元数据。
5. 严禁修改 lib/core/store.mjs、lib/core/contracts.mjs、frontend/*、lib/runtime/*。
6. 完成后运行 `npm run check` 和 `npm test` 确认全部通过。
```

### 给【成员 3】的 Agent Prompt（分支：`feat/workflow-engine`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md（重点看“契约 B”）和 lib/core/contracts.mjs、lib/agentic/delivery.mjs、lib/agentic/delivery/service.mjs、lib/agentic/context.mjs、lib/server/routes-agentic.mjs。
你负责【成员 3：可编辑工作流校验器 + 状态机执行引擎 + 控制 API】。

严格文件边界（只允许新建/修改以下文件）：
- 新建 lib/agentic/workflow-validator.mjs
- 新建 lib/agentic/workflow-engine.mjs
- 修改 lib/agentic/delivery.mjs、lib/agentic/delivery/service.mjs、lib/agentic/context.mjs
- 修改 lib/server/routes-agentic.mjs
- 新建 tests/workflow-engine.test.mjs

硬性要求：
1. 直接 import `lib/core/contracts.mjs` 的枚举、默认图工厂 `createDefaultWorkflowGraphDraft` 与 `WORKFLOW_API_ROUTES`。
2. `workflow-validator.mjs` 导出 `validateWorkflowGraph(draft)`（三层校验：结构无环与连通 / 契约完整 / 并行 writePaths 冲突）和 `analyzeChangeImpact(prev, next, changedNodeIds)`。
3. `workflow-engine.mjs` 真正按用户编辑并锁定的 `WorkflowVersion` 驱动执行：`enabled === false` 自动标 `skipped`；任意勾选 `requireHumanApproval` 的节点暂停为 `awaiting_human` 等待 `control/human-decision`；支持 `pause`、`resume`、`retry-node`、`rollback`（对外通过可注入的 worktree/store 适配器调用，契约 A/C 合并前先用内存/stub 跑通全套单测）。
4. 在 `routes-agentic.mjs` 完整实现契约 B 表格中的所有 HTTP 接口，保持所有旧路由和 `approve-prd` 100% 兼容。
5. 严禁修改 frontend/*、lib/core/contracts.mjs、lib/runtime/git-worktree.mjs。
6. 完成后运行 `npm run check` 和 `npm test` 确认全部通过。
```

### 给【成员 4】的 Agent Prompt（分支：`feat/git-worktree`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md（重点看“契约 C.2”）和 lib/core/contracts.mjs、lib/agentic/coder.mjs、lib/agentic/coder/workspace.mjs。
你负责【成员 4：Git Worktree 隔离管理器 + 存量本地 Git 仓库增量开发引擎】。

严格文件边界（只允许新建/修改以下文件）：
- 新建 lib/runtime/git-worktree.mjs
- 新建 lib/agentic/brownfield.mjs
- 修改 lib/agentic/coder.mjs、lib/agentic/coder/workspace.mjs、lib/agentic/prompts/coder.mjs
- 新建 tests/git-worktree-brownfield.test.mjs

硬性要求：
1. 直接 import `lib/core/contracts.mjs` 的 `GIT_COMMIT_SHA_RE`、`RESCUE_REF_PREFIX` 和 `lib/core/documents.mjs` 的 `HttpError`。
2. `lib/runtime/git-worktree.mjs` 严格按契约 C.2 命名导出全部 7 个函数：`inspectLocalGitRepo`、`provisionWorktree`、`resolveInsideWorktree`、`createCheckpoint`、`rewindToCheckpoint`、`diffSinceCommit`、`removeWorktree`。全部使用 `execFile` 参数数组调用 git（严禁 shell 拼接），适配 Windows 路径与符号链接防逃逸；`rewindToCheckpoint` 必须先将失败现场保存到 `refs/taskflow-rescue/...` 再回退。
3. `lib/agentic/brownfield.mjs` 导出 `runBrownfieldDeliveryStep(...)`，在隔离 Worktree 中盘点并局部修改已有 Node/TS 仓库，运行仓库自带测试命令，返回真实测试日志与 `diffSinceCommit` 补丁，确保原仓库主分支零污染。
4. 保留现有绿地全栈编码链路 100% 兼容。
5. 严禁修改 lib/core/store.mjs、lib/core/contracts.mjs、lib/server/*、frontend/*。
6. 完成后运行 `npm run check` 和 `npm test` 确认全部通过。
```

### 给【成员 5】的 Agent Prompt（分支：`feat/studio-editor`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md（重点看“契约 B”）和 frontend/studio/contracts.ts、frontend/studio/TaskDagView.tsx、frontend/studio/ExecutionFlowChart.tsx、frontend/studio/NodeInspector.tsx、frontend/studio/Modals.tsx、frontend/studio/api.ts。
你负责【成员 5：Studio 前端工作台升级（可编辑流程图 + SSE 实时流 + 存量模式入口 + Diff 视图）】。

严格文件边界（只允许修改 frontend/studio/* 下的文件，禁止修改 contracts.ts 字段定义）：
- frontend/studio/TaskDagView.tsx
- frontend/studio/ExecutionFlowChart.tsx
- frontend/studio/NodeInspector.tsx
- frontend/studio/Modals.tsx
- frontend/studio/Views.tsx
- frontend/studio/App.tsx
- frontend/studio/api.ts
- frontend/studio/types.ts
- frontend/studio/studio.css

硬性要求：
1. 所有新类型直接从 `./contracts`（`frontend/studio/contracts.ts`）import，严禁自己重定义不一致的字段名。
2. `TaskDagView.tsx` 升级为「设计态（可编辑流程）」+「运行态（监控 + CPM 甘特图）」双模式：支持编辑节点启停、人工门禁开关、依赖前置、角色、writePaths、PERT 估算；点击校验高亮 Error/Warning 与影响下游；支持锁定版本启动。
3. `ExecutionFlowChart.tsx` 与 `NodeInspector.tsx` 通过 `EventSource` 接入契约 A 的 SSE 接口（失败自动降级短轮询）；增加顶部暂停/继续/回滚控制条、节点内联人工批复与单节点重试按钮；展示 `meeting` 交叉质疑表与 `coding/review` 的 `git diff` 视图。
4. `Modals.tsx` 启动弹窗支持切换「绿地全栈」与「已有本地 Git 仓库增量改造（调用 `/api/git-repos/inspect` 预览仓库提交与测试命令）」。
5. 严禁修改 lib/*、server.mjs。
6. 完成后运行 `npm run check`、`npm run ui:build` 和浏览器测试，验证桌面 1440×900 与窄屏 390×844 零报错、零横向溢出。
```

### 给【成员 6】的 Agent Prompt（分支：`feat/qa-integration`）
```text
请先阅读仓库根目录 AGENTS.md、docs/tasks/final-team-plan.md、lib/core/contracts.mjs、lib/agentic/acceptance.mjs、lib/agentic/acceptance/review.mjs、lib/agentic/reports.mjs、lib/agentic/static-audit.mjs。
你负责【成员 6：独立验收与软工度量双模式适配 + 端到端集成测试 + 正式文档与答辩交付】。

严格文件边界（只允许修改以下文件）：
- lib/agentic/acceptance.mjs
- lib/agentic/acceptance/review.mjs
- lib/agentic/reports.mjs
- lib/agentic/static-audit.mjs
- tests/final-integration-e2e.test.mjs（新）
- docs/STATUS.md、docs/API.md、README.md

硬性要求：
1. 适配三席并发 Review、静态审计与 RTM/PSP 报告，使其同时支持 `greenfield`（绿地全栈）与 `brownfield`（存量 Git 仓库 `WorktreeDiffSummary` + 仓库自有测试日志）两种模式。
2. 在 PSP 过程度量报告中新增统计：人工门禁介入次数、暂停/恢复次数、检查点回滚次数与工作流版本演进摘要。
3. 编写 `tests/final-integration-e2e.test.mjs` 串联验证 SQLite + SSE + 交叉质疑 + 流程编辑锁版 + Worktree 增量改造 + 前端 Edge 交互闭环。
4. 待批次 1~3 合并后，用真实模型跑通绿地与存量两套演示案例并把实测证据、6 人答辩源码定位表同步到 `docs/STATUS.md` 和 `docs/API.md`。
5. 完成后运行 `npm run check` 和全量 `npm test` 确认 0 失败。
```
