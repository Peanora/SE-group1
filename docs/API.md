# 本地服务 HTTP 接口约定

## 1. Agentic SE 10 节点白盒交付与工作流引擎（默认引擎）

路由定义位于 [routes-agentic.mjs](../lib/server/routes-agentic.mjs)，编排与一等节点位于 [delivery.mjs](../lib/agentic/delivery.mjs) 与 `lib/agentic/nodes/*.mjs`，可编辑工作流与存量引擎位于 [workflow-engine.mjs](../lib/agentic/workflow-engine.mjs)。`GET /api/health` 返回 `agenticDelivery:{engine:"agentic",ready,default:true,modelConfigured,sandboxConfigured,budget,workflowTemplates}`。

`POST /api/projects/:projectId/runs` 提交 `{mode:"model",automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean,projectProfile?:"small-zero-dep"|"medium-modular",complexityTrack?:"auto"|"simple"|"complex"}}` 启动运行（默认 `complexityTrack: "auto"`，在 `intake` 阶段零 LLM 确定性评估复杂度并分流双轨；`simple` 轨保留三席 `meeting` + 单 Dev 直连编码 `single_dev_direct` 与 `small-zero-dep` 预算上限 80 次 / 30 分钟，`complex` 轨启用 `medium-modular` 与多 Worktree 并行编码 `multi_dev_parallel`，预算上限动态扩容至 260–600 次 / 60–120 分钟）：

- **`standard`（默认 · 10 节点完整 SE 工作流）**：
  1. `intake`（需求解析、项目冻结快照与零 LLM 确定性复杂度评估 [complexity-router.mjs](../lib/agentic/complexity-router.mjs)，输出 `complexityAssessment` 分数、信号与 `simple`/`complex` 轨道路由）
  2. `meeting`（[meeting.mjs](../lib/agentic/meeting.mjs)：产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD 基线；可选人工确认门禁 `awaiting_prd_approval`）
  3. `spec`（[planning.mjs](../lib/agentic/planning.mjs)：基于 PRD 生成结构化设计规格 `spec.md` / `spec.json`）
  4. `planning`（[planning.mjs](../lib/agentic/planning.mjs) + [schedule.mjs](../lib/agentic/schedule.mjs)：PM 任务 DAG 拆解、零 LLM PERT/CPM、真实环与覆盖门禁（违规触发 1 轮修订，仍失败则阻断），生成工程级 `task.md`、`tasks.json`、`schedule-plan.md`）
  5. `design_review`（[design-review.mjs](../lib/agentic/design-review.mjs)：前置设计评审 Checklist、测试左移冻结结构化 `test-cases.json` / `test-plan.md` 与 RMMM `risk-register.md`，并回填 `TC-xxx` / `RSK-xxx` 至 `task.md`）
  6. `change_impact`（迭代模式激活：变更影响分析与上一版回归基线锁定）
  7. `coding`（[coder.mjs](../lib/agentic/coder.mjs) + [parallel-subworkflow.mjs](../lib/agentic/coder/parallel-subworkflow.mjs)：`simple` 轨执行轻量单 Dev 直连编码 `single_dev_direct`；`complex` 轨执行 Layer 0 契约冻结 + Layer 1+ 互不重叠任务独立 Git Worktree 并行单 Dev 子工作流 `multi_dev_parallel` + 写白名单强校验 + 确定性合并与自检）
  8. `api_test`（[api-test.mjs](../lib/agentic/nodes/api-test.mjs)：基于 Repo Map 分片生成与 `acorn` AST 校验的 `node:test` HTTP/SQLite 验收与 JUnit XML；行为失败 L1 短路直接打回 `coding`，连续两轮相同失败时允许 1 次有界升级至 `review` 甄别 `verification_gap` 与 `code_defect`）
  9. `e2e_test`（[e2e-test.mjs](../lib/agentic/nodes/e2e-test.mjs)：真实 Microsoft Edge 桌面 `1280×800` / 窄屏 `390×844` 验收 + 失败自动截图 PNG + JUnit XML；失败 L2 短路打回 `coding`，连续两轮相同失败允许 1 次有界升级至 `review` 甄别脚本偏差）
  10. `review`（[review.mjs](../lib/agentic/nodes/review.mjs) + [static-audit.mjs](../lib/agentic/static-audit.mjs)：Acorn AST 静态安全审计 + ESLint + **四席**并行证据代码审查、缺陷密度/KLOC、Bug 生命周期 + L3 定向返工；验证缺口仅在同候选快照重修测试，耗尽时停止为 `verification_failed` / `stalled`）
  11. `release`（[release.mjs](../lib/agentic/nodes/release.mjs) + [reports.mjs](../lib/agentic/reports.mjs) + [archive.mjs](../lib/agentic/delivery/archive.mjs)：零 LLM 生成一页决策摘要 `executive-summary.md`、`rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md` → 封存 SHA-256 ZIP → 干净目录冷启与冻结脚本复验 → 输出诚实 `releaseGate`）
- **`fast`（轻量快速工作流）**：跳过重型前置会议与设计评审，保留编码、独立验收、正式报告与 ZIP 复验，并显式标注 `degradedFallback`。

| 接口 | 说明 |
| --- | --- |
| `POST /api/projects/:projectId/assess-complexity` | 零 LLM 确定性复杂度预评估（支持可选 `{requirements?,projectProfile?,complexityTrack?}` 覆盖），返回 `score`（0–100）、`tier`（`simple`/`complex`）、`signals`、`codingMode`、`budget`、`manualOverride` 与 `downgradedWarning`。 |
| `POST /api/projects/:projectId/runs` | 创建并启动一次交付运行，返回 `201 {run}`。 |
| `GET /api/projects/:projectId/runs/:runId` | 获取持久化运行记录（含 `spec`、`tasks`、`schedule`、`rtm`、`integrationReport`、`psp`、`taskStatuses`、`layerCommits`、`prdApproval`、`nodeTraces`、`artifacts`、`events`、`decisions`）。 |
| `GET /api/projects/:projectId/runs/:runId/artifacts/:name` | 读取单份运行产物（如 `executive-summary.md`、`test-cases.json`、`junit-api.xml`、`e2e-failure-a1-r1-1.png`、`http-test-log-a1-r1.txt`、`review-report-a1-r1.md`、`rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md`），带 `?download=1` 下载。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery` | 返回完整实时交付状态，含 `releaseVerification`（`checks_passed` / `checks_passed_cold_start_skipped` / `checks_failed`）与 `releaseGate`（`passed` / `conditional_passed` 及 `warnings`）、`usage`（未知用量标 `null` 并统计 `unknownUsageCalls`）、`nodeTraces`、`attempts`、`delivery`、`preview` 等。 |
| `POST /api/projects/:projectId/runs/:runId/automatic/approve-prd`（别名 `/automatic-delivery/approve-prd`） | PRD 人工门禁决策：`{action:"approve",note?,expectedPrdHash?}` 或 `{action:"revise",feedback}`（空反馈返回 `400`，超 3 轮返回 `409`）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop` | 请求中止当前运行或等待审批的交付任务。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/download` | 仅当 `status === "completed"` 且归档验签通过（`checks_passed` 或 `checks_passed_cold_start_skipped`）时返回交付 ZIP（含源码、受保护外壳、`delivery/manifest.json`、`delivery/executive-summary.md`、`delivery/test-cases.json`、`delivery/acceptance/junit-api.xml`、`delivery/acceptance/junit-e2e.xml`、失败截图及全部 SE 正式报告）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/verify-archive` | 在干净临时目录重新解包复验已封存 ZIP（零 LLM 调用）；未配置沙盒跳过冷启动时如实返回 `coldStart:{skipped:true,passed:null,status:"skipped"}` 与 `status:"checks_passed_cold_start_skipped"`。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/manifest` | 核验 ZIP SHA-256 并返回包内文件分类清单与哈希。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/file?path=...` | 核验 ZIP 后只读返回包内指定相对路径文件内容（拒绝路径穿越）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/preview` | 解包已验签 ZIP 并在受控隔离运行时中启动在线预览（10 分钟自动回收）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop-preview` | 停止受控在线预览并清理临时目录。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/iterate` | 基于上一版已验收 ZIP 源码发起定向增量迭代，自动激活 `change_impact` 并锁定旧测试回归基线。 |
| `GET /api/projects/:projectId/workflow-draft` | 获取可编辑工作流草稿、已锁版本列表及三层静态校验 `{draft,versions,validation}`。 |
| `PUT /api/projects/:projectId/workflow-draft` | 保存节点依赖/开关/门禁/写入范围与模式（`greenfield`/`brownfield`），返回校验与影响面 `{draft,versions,validation,impact}`。 |
| `POST /api/projects/:projectId/workflow-versions/lock` | 校验通过后锁定不可变工作流版本并持久化至 SQLite，失败返回 `422`。 |
| `POST /api/git-repos/inspect` | 盘点本地存量 Git 仓库路径与提交（识别 `node`/`python`/`go`/`rust`/`java-maven` 及测试命令），提交漂移返回 `409`。 |
| `GET /api/projects/:projectId/runs/:runId/events` | 实时 SSE 事件流，支持 `Last-Event-ID` 或 `?sinceSeq=` 断线补发。 |
| `GET /api/projects/:projectId/audit-events` | 查询 SQLite 审计事件日志与存储状态。 |
| `GET /api/projects/:projectId/runs/:runId/checkpoints` | 查询该运行的物理 Git 检查点及 Rescue Ref 列表。 |
| `POST /api/projects/:projectId/runs/:runId/control/pause` | 在安全检查点暂停运行。 |
| `POST /api/projects/:projectId/runs/:runId/control/resume` | 从暂停或可恢复中断检查点继续执行。 |
| `POST /api/projects/:projectId/runs/:runId/control/human-decision` | 通用节点人工审批门禁决策（`approve`/`revise`/`reject`）。 |
| `POST /api/projects/:projectId/runs/:runId/control/retry-node` | 重置指定节点及其下游并携带反馈局部重试。 |
| `POST /api/projects/:projectId/runs/:runId/control/rollback` | 非破坏性 Git Worktree 回滚至指定检查点，现场保存至 `refs/taskflow-rescue/...`。 |
| `POST /api/projects/:projectId/runs/:runId/control/merge-branch` | 将存量候选分支以 `--no-ff` 安全合回本地宿主仓库，冲突自动 `git merge --abort` 返回 `409`。 |

## 2. 项目与需求变更接口（`lib/server/routes-projects.mjs`）

| 接口 | 说明 |
| --- | --- |
| `GET /api/projects` | 列出所有本地项目摘要（按更新时间排序）。 |
| `POST /api/projects` | 创建新项目（支持 `.md` / `.txt` / `.docx` 需求正文解析），返回 `201 {project}`。 |
| `GET /api/projects/:projectId` | 获取项目详情、历史运行列表与当前状态。 |
| `DELETE /api/projects/:projectId` | 删除项目及其本地存储记录（运行中的项目拒绝删除）。 |
| `GET /api/projects/:projectId/changes` | 列出项目的需求变更提案与历史记录。 |
| `POST /api/projects/:projectId/changes` | 创建新的需求变更草稿并生成差异摘要。 |
| `POST /api/projects/:projectId/changes/parse` | 解析上传的变更文档草稿正文（不落盘）。 |
| `POST /api/projects/:projectId/changes/:changeId/apply` | 将指定需求变更提案应用到项目当前需求基线。 |

## 3. 团队访问与权限审计接口（`lib/server/routes-settings-tools.mjs`）

| 接口 | 说明 |
| --- | --- |
| `GET /api/health` | 返回服务健康状态、模型/沙盒就绪情况、交付引擎配置与 Factory 可用性。 |
| `GET /api/team/session` | 查询当前登录会话、团队模式启用状态与角色权限。 |
| `POST /api/team/setup` | 首次初始化管理员账号并开启团队鉴权模式，返回 `201 {user}` 并下发 HttpOnly 会话 Cookie。 |
| `POST /api/team/login` | 校验用户名与 scrypt 密码哈希登录，返回 `200 {user}` 与会话 Cookie。 |
| `POST /api/team/logout` | 注销当前会话并清除 Cookie。 |
| `GET /api/team/members` | 列出团队成员与角色（管理员权限）。 |
| `POST /api/team/members` | 新增团队成员（管理员权限），返回 `201 {member}`。 |
| `PATCH /api/team/members/:memberId` | 更新成员角色或禁用/启用状态（管理员权限）。 |
| `GET /api/team/audit` | 查询团队权限变更与访问拒绝审计记录。 |

## 4. 模型角色配置与 MCP 工具接口（`lib/server/routes-settings-tools.mjs`）

| 接口 | 说明 |
| --- | --- |
| `GET /api/agent-settings` | 读取已脱敏的 API 服务商与各 Agent 角色模型绑定配置（不返回明文密钥）。 |
| `PUT /api/agent-settings` | 保存 API 服务商与按角色模型绑定（凭据以本机对称加密落盘至 `DATA_DIR/agent-settings/`）。 |
| `POST /api/agent-settings/test` | 对指定模型配置发送最小连通性探测，验证接口与鉴权是否可用。 |
| `GET /api/mcp-servers` | 读取已配置的本地 MCP 服务器清单。 |
| `PUT /api/mcp-servers` | 保存 MCP 服务器配置清单。 |
| `POST /api/mcp-servers/test` | 启动并探测指定 MCP 服务器，返回其暴露的工具列表（注：当前用于配置与手工调试，未接入自动交付主链路）。 |
| `POST /api/mcp-servers/call` | 手动向指定 MCP 服务器发起一次工具试调用并返回结果。 |

## 5. Factory 本机工作流接口（`lib/server/routes-settings-tools.mjs`）

`GET /api/health` 提供 `factoryWorkbench:{available,version}`；仅允许本机回环请求，团队模式返回 `403`。

| 接口 | 说明 |
| --- | --- |
| `GET /api/projects/:projectId/factory?run=<runId>` | 读取本机 Factory 状态、交接记录与回读结果 `{project,factory,handoff,result?,resultError?}`。 |
| `POST /api/projects/:projectId/factory/start` | 启动本机 Factory 服务（需 `{confirmedLocalExecution:true,repositoryPath?}`）。 |
| `POST /api/projects/:projectId/factory/stop` | 停止本机 Factory 服务。 |
| `POST /api/projects/:projectId/factory/plan` | 将当前已保存规格提交至 Factory Planner（需 `{runId,specRevision,modelUsageConfirmed:true}`）。 |
| `POST /api/projects/:projectId/factory/start-workflow` | 启动已规划的原生 Factory 运行（需 `{runId,specRevision,nativeRunId,confirmedLocalExecution:true}`）。 |

历史旧版接口记录见 [API-before-sprint.md](archive/API-before-sprint.md)。
