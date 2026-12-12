# 本地服务 HTTP 接口约定

[增量验收](INCREMENTAL_ACCEPTANCE.md)沿用原有节点与路由。详细规格的逐行输入仅用于模型和控制器之间，冻结后的 `design-TASK-*.json` 和接口契约保持原结构。局部纠正会在 `draft_correction` 日志中注明修正范围。标准增量流程过滤已保留的重复内容或附注时可记录 `draft_projection` 事件，详情仅含对应字段名、编号或下标。该事件不代表验收通过。设计用例可含 `checks`。运行结果可含 `actualCodingMode`，尝试记录可含 `frozenChecks` 和 `suiteRounds`，失败项可含 `observations`。历史记录缺失这些字段时按未提供处理。

标准增量流程的内部 QA 输入 `savedFixtures` 列出准备操作的编号、动作和可调整的参数。模型用 `use` 引用，`params` 只提供当次用例的数据。独立执行前，控制器把引用展开成完整的 `checks`。冻结后的执行脚本不需要另行查询目录。

增量用例可含 `operations` 和 `waitFor`，分别记录受检操作和所需的业务编号。切片验证记录可含 `diagnosis` 和 `repair`。前者是失败归因及允许修复的路径，后者在复验时记录首次失败的版本、脚本摘要和证据。进度事件增加 `slice_design_repair`、`slice_diagnosis`、`slice_repair`，仍在当前编码节点中执行。

新建标准增量流程默认写入 `spec.sliceOutline.acceptanceScope = "basic"`。原有概要缺少该字段时仍按原计划执行。评测的 `run-evidence.json` 记录 `acceptanceScope`。基础模式下，`slice_acceptance` 进度事件可能带有 `skipped: true` 和 `ok: null`，表示没有新增接口用例，不能记为通过。对应切片报告包含 `staticCheck`、累计脚本摘要 `frozen` 和留待最终执行的 `pendingBrowser`。

标准增量流程先在 `spec.sliceOutline` 保存概要。`spec.nonFunctionalRequirements[*].owner` 可指向首次验证该要求的功能编号。已有对应测试时，`testCases[*].reqIds` 保留被测的功能或非功能编号，`owner` 用于路由，测试层仍由 `layer` 决定。第 2 版含 `outcomes` 业务分组与 `sourceNotes` 原文补充约束。控制器生成的 `taskPlan.source` 为 `compiled`。自动登记原文时 `meeting.mode` 为 `source`，`sourceHash` 对应原文，`prdHash` 对应结构化基线，`seats` 为空。显式人工确认保留原会议和审批契约。`codingMode` 可表示选定的增量策略，只有实际进入编码时才记录 `actualCodingMode`。全部切片通过后，返回的 `spec` 含 `sliceDesigns` 与已合并的接口契约，`outlineHash` 标识原始概要，`specHash` 标识完整规格。执行套件中的 `batches` 给出每批的 `taskId`、`ids`、`sourceHash`、`scriptHash` 和通过数。

## 1. Agentic SE 10 节点白盒交付与工作流引擎（默认引擎）

路由定义位于 [routes-agentic.mjs](../lib/server/routes-agentic.mjs)，编排与一等节点位于 [delivery.mjs](../lib/agentic/delivery.mjs) 与 `lib/agentic/nodes/*.mjs`，可编辑工作流与存量引擎位于 [workflow-engine.mjs](../lib/agentic/workflow-engine.mjs)。`GET /api/health` 返回 `agenticDelivery:{engine:"agentic",ready,default:true,modelConfigured,sandboxConfigured,budget,workflowTemplates}`。

`POST /api/projects/:projectId/runs` 提交 `{mode:"model",automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean,projectProfile?:"small-zero-dep"|"medium-modular",complexityTrack?:"auto"|"simple"|"complex"}}` 启动运行。默认 `complexityTrack` 取 `auto`。简单档用 `single_dev_direct`，复杂档使用 `medium-modular`。标准复杂流程采用 `vertical_slices`。复杂度评估中的 `codingMode` 表示初始分流结果，执行方式以实际进入编码后记录的 `actualCodingMode` 为准。

- **`standard`（默认 · 10 节点完整 SE 工作流）**：
  1. `intake`（需求解析、项目冻结快照与零 LLM 确定性复杂度评估 [complexity-router.mjs](../lib/agentic/complexity-router.mjs)，输出 `complexityAssessment` 分数、信号与 `simple`/`complex` 轨道路由）
  2. `meeting` 在[需求节点](../lib/agentic/nodes/meeting.mjs)登记原文，或执行多角色讨论和可选的 `awaiting_prd_approval` 审批。
  3. `spec`（[planning.mjs](../lib/agentic/planning.mjs)：基于 PRD 生成结构化设计规格 `spec.md` / `spec.json`）
  4. `planning` 由[控制器](../lib/agentic/slices/plan.mjs)按业务结果生成任务，执行依赖、归属和覆盖检查及[排期](../lib/agentic/schedule.mjs)。旧策略保留 PM 拆分。
  5. `design_review`（[design-review.mjs](../lib/agentic/design-review.mjs)：前置设计评审 Checklist、测试左移冻结结构化 `test-cases.json` / `test-plan.md` 与 RMMM `risk-register.md`，并回填 `TC-xxx` / `RSK-xxx` 至 `task.md`）
  6. `change_impact`（迭代模式激活：变更影响分析与上一版回归基线锁定）
  7. `coding` 由[编码执行器](../lib/agentic/coder.mjs)按计划工作。默认每片依次经过详细规格、独立设计评审、实现与自检、新增接口验证和静态检查。
  8. `api_test` 在[接口测试节点](../lib/agentic/nodes/api-test.mjs)按片重放冻结脚本。
  9. `e2e_test` 在[端到端测试节点](../lib/agentic/nodes/e2e-test.mjs)按场景验证双视口。两个节点均核对版本和实际覆盖。
  10. `review` 默认独立核对一次候选版本、静态审计和测试证据。完整增量模式保留[逐项复核](../lib/agentic/slices/review.mjs)。其他流程可使用原有四席评审。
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
