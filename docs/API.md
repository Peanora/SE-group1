# 本地原型接口约定

## Agentic SE 10 节点白盒工作流交付引擎（默认引擎）

路由定义位于 `lib/server/routes-agentic.mjs`，核心服务与编排位于 `lib/agentic/delivery/service.mjs` 与 `lib/agentic/delivery.mjs`。`GET /api/health` 返回 `agenticDelivery:{engine:"agentic",ready,default:true,modelConfigured,sandboxConfigured,budget,workflowTemplates}`。通过 `npm start`、`npm run dev` 或 `node server.mjs` 启动时默认使用 10 节点 Agentic SE 白盒引擎。

`POST /api/projects/:projectId/runs` 提交 `{mode:"model",automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean}}` 启动运行：

- **`standard`（默认 · 10 节点完整 SE 白盒流水线）**：
  1. `intake`（需求解析与项目冻结快照）
  2. `meeting`（`lib/agentic/meeting.mjs`：产品 / 架构 / 测试三席并发需求讨论 + 主持人收敛 PRD 基线，含 `nabcd`、`personas`、`scenarios`、`inScope[].priority/personaIds`、`nonFunctionalRequirements`；生成 `meeting-minutes.md`、`prd.md`、`prd.json`）
     - 若启动参数 `requirePrdApproval: true`，运行在此后暂停并持久化检查点，状态为 `awaiting_prd_approval`（跨服务重启保留），需调用 `approve-prd` 接口批准或带意见重开会议（最多 3 轮修订）。
  3. `spec`（`lib/agentic/planning.mjs`：基于 PRD 基线生成结构化设计规格 `spec.md`、`spec.json`）
  4. `planning`（`lib/agentic/planning.mjs` + `lib/agentic/schedule.mjs`：PM Agent 架构与无环任务 DAG 拆解 + 零 LLM 确定性 PERT 三点估算 `E=(O+4M+P)/6` & CPM 关键路径 `ES/EF/LS/LF/TF/FF` 与拓扑分层 `layers`，输出 `architecture.md`、`task.md`、`tasks.json`、`schedule-plan.md`）
  5. `design_review`（`lib/agentic/design-review.mjs`：单次有界评审调用，生成前置设计评审 Checklist `design-review-report.md`、测试计划左移 `test-plan.md`（含 `testMatrix` 注入后续验收测试生成）与按风险曝光度 `RE=P×I` 降序的 RMMM 风险表 `risk-register.md`；若 `verdict === "revise"` 且存在阻塞项，触发有界 1 轮自动规划修订）
  6. `coding`（`lib/agentic/coder.mjs` + `lib/agentic/coder/workspace.mjs`：首次编码按 `schedule.layers` 执行 DAG 拓扑分层增量编码，每层语法与单测回归并产生独立 `feat(layer-L)` Git Commit，实时记录 `taskStatuses` 与 `layerCommits`；返工轮次按全仓上下文定点修复）
  7. `api_test`（`lib/agentic/acceptance.mjs` + `runner.mjs`：独立生成的 `node:test` HTTP 接口、SQLite 重启持久化与用例级响应延迟统计 `latencyStats`）
  8. `e2e_test`（`lib/agentic/acceptance/runner.mjs`：独立生成的真实 Microsoft Edge 桌面 `1280×800` + 窄屏 `390×844` 端到端测试）
  9. `review`（`lib/agentic/static-audit.mjs` + `lib/agentic/acceptance/review.mjs`：零 LLM 静态安全/规范审计 `static-check-report-r{N}.md` + 三席并发独立审查，输出每席 Checklist、缺陷密度 `defectDensity`（缺陷/KLOC）、Bug 三要素（`symptom`/`fault`/`rootCause`）与跨轮次 Bug 生命周期 `open → resolved → closed/reopened` 及 `review-report.md`；存在阻塞时按三分类路由自动返工）
  10. `release`（`lib/agentic/reports.mjs` + `lib/agentic/delivery/archive.mjs`：零 LLM 聚合生成端到端 `rtm-matrix.md`、`integration-test-report.md` 与 `psp-postmortem.md` → 封存 SHA-256 ZIP → 干净目录 `npm start` 冷启与冻结脚本复验）
- **`fast`（轻量快速工作流）**：跳过 PM 规划与前置设计评审等重型步骤，保留核心编码、静态审计、独立验收、三份零 LLM 正式报告与干净目录 ZIP 复验。

| 接口 | 说明 |
| --- | --- |
| `POST /api/projects/:projectId/runs` | 创建并启动一次 Agentic SE 交付运行；接受 `{mode:"model",automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean}}`，返回 `201 {run}`。 |
| `GET /api/projects/:projectId/runs/:runId` | 获取持久化运行记录（含 `spec`、`tasks`、`schedule`、`rtm`、`integrationReport`、`psp`、`taskStatuses`、`layerCommits`、`prdApproval`、`nodeTraces`、`artifacts`、`events`、`decisions`）。 |
| `GET /api/projects/:projectId/runs/:runId/artifacts/:name` | 按文件名读取单份运行产物（如 `prd.md`、`schedule-plan.md`、`design-review-report.md`、`test-plan.md`、`risk-register.md`、`review-report.md`、`rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md`），带 `?download=1` 触发附件下载。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery` | 返回完整实时交付状态：`engine:"agentic"`、`workflowTemplate`、`requirePrdApproval`、`prdApproval`、`meeting`、`status`（含 `awaiting_prd_approval`/`running`/`completed`/`failed`/`stopped`/`interrupted`）、`phase`（含 `meeting`/`awaiting_prd_approval`/`spec`/`planning`/`design_review`/`coding`/`coding_turn`/`self_check`/`acceptance`/`generate_tests`/`execute_tests`/`independent_review`/`sealing`/`verifying_archive`/`completed`）、`progress`、`spec`、`schedule`、`rtm`、`integrationReport`、`psp`、`taskStatuses`、`layerCommits`、`taskCount`、`specRevision`、`planRevision`、`nodeTraces`、`attempts`、`usage`（未知用量标 `null` 且统计 `unknownUsageCalls`）、`delivery`、`releaseVerification`、`previewAvailable`、`preview`、`manifestAvailable`、`canIterate`、`parentRunId`、`iterationFeedback`。 |
| `POST /api/projects/:projectId/runs/:runId/automatic/approve-prd`（别名 `/automatic-delivery/approve-prd`） | PRD 人工确认门禁操作，仅当运行处于 `awaiting_prd_approval` 时允许：`{action:"approve",note?,expectedPrdHash?}` 记录确认人与 PRD 哈希并从检查点恢复执行 `spec → ... → release`；`{action:"revise",feedback}` 校验 `feedback` 非空（空则返回 `400`）且未超出 3 轮修订上限（第 4 轮返回 `409`），将修订意见注入三席与主持人重新召开需求会议并再次暂停等待确认。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop` | 请求中止当前运行中或处于 `awaiting_prd_approval` 的 Agentic 交付；服务重启时由 `agenticDelivery.init()` 将遗留 `running`/`stopping` 状态显式标为 `interrupted`，而 `awaiting_prd_approval` 检查点保留等待人工处理。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/download` | 仅当 `status === "completed"` 且封存复验 `checks_passed`、文件 SHA-256 与记录一致时返回正式交付 ZIP（`format:"taskflow-agentic-delivery-v1"`，含源码、受保护启动外壳、`delivery/manifest.json`、`delivery/meeting-minutes.md`、`delivery/prd.md`、`delivery/spec.md`、`delivery/architecture.md`、`delivery/task.md`、`delivery/tasks.json`、`delivery/schedule-plan.md`、`delivery/design-review-report.md`、`delivery/test-plan.md`、`delivery/risk-register.md`、`delivery/review-report.md`、`delivery/evidence-index.md`、`delivery/acceptance/http.test.mjs`、`delivery/acceptance/browser.test.mjs` 以及 `docs/rtm-matrix.md`、`docs/integration-test-report.md`、`docs/psp-postmortem.md`）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/verify-archive` | 对已封存 ZIP 执行独立的干净目录解包复验：核对所有文件 SHA-256（忽略 `delivery/` 与 `GENERATED_DELIVERY_DOC_PATHS` 以保持纯源码 `sourceHash` 稳定）与受保护外壳一致性、以 `npm start` 冷启动并验证首页 HTTP 与 `STOP_CONFIRMED` / 端口关闭、重跑归档内冻结的独立 HTTP 与桌面（1280×800）/ 窄屏（390×844）Edge 脚本，返回 `checks_passed`/`checks_failed`、`terminationConfirmed` 和 `sourceUnchanged`。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/manifest` | 核验已封存 ZIP 的 SHA-256 并返回 `{manifest:{archiveHash,sourceHash,totalFiles,totalBytes,counts,files,verifyCommand}}`，供工作台展示交付包文件分类与摘要。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/file?path=...` | 核验已封存 ZIP 后只读返回包内指定相对路径文件的 UTF-8 内容（拒绝路径穿越），供工作台在线查看业务源码、规格与独立测试脚本。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/preview` | 将已验收并验签通过的交付 ZIP 解包到独立临时目录，在受控运行时中启动隔离在线预览，返回 `{preview:{active,url,...}}`（10 分钟会话自动回收，服务退出自动停止）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop-preview` | 停止当前运行的受控在线预览并清理临时目录，返回 `{preview:{active:false,url:null}}`。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/iterate` | 提交 `{feedback,modelUsageConfirmed:true,workflowTemplate?}`，从当前已验收 ZIP 提取业务源码作为初始工作区，创建新运行（保留原运行与原 ZIP 只读）执行定向增量修改、独立验收、审查与 ZIP 复验，返回 `201 {run}`。 |
| `GET /api/projects/:projectId/workflow-draft` | 读取项目当前可编辑工作流草稿（`WorkflowGraphDraft`，含 `enableCrossCritique` 开关）、已锁定不可变版本列表及三层静态校验结果 `{draft,versions,validation}`。 |
| `PUT /api/projects/:projectId/workflow-draft` | 保存用户修改后的流程节点/依赖/人工门禁/写入范围、`enableCrossCritique` 与执行模式（`greenfield`/`brownfield`），返回最新三层校验与变更影响面 `{draft,versions,validation,impact}`。 |
| `POST /api/projects/:projectId/workflow-versions/lock` | 校验通过后锁定不可变工作流版本快照（`v1.0`、`v2.0`...）并持久化至 `taskflow.sqlite`，返回 `201 {version}`；存在阻断错误时返回 `422 {error,validation}`。 |
| `POST /api/git-repos/inspect` | 盘点本地已有 Git 仓库根目录（`{repoPath,expectedCommit?}`），自动识别 `techStack`（`node`/`python`/`go`/`rust`/`java-maven`/`unknown`）及对应测试命令，返回 `{repo:{repoPath,sourceCommit,defaultBranch,techStack,existingPaths,entryPoints,packageJson,testCommands,notes}}`；提交漂移返回 `409`。 |
| `GET /api/projects/:projectId/runs/:runId/events` | 实时 SSE 事件流（`text/event-stream`），推送 `run.status`、`node.status`、`node.log`、`node.artifact`、`checkpoint.created` 与心跳帧，支持 `Last-Event-ID` 或 `?sinceSeq=` 断线补发。 |
| `GET /api/projects/:projectId/audit-events` | 查询 `taskflow.sqlite` 中的持久化审计事件与存储状态 `{events,storage}`（支持 `?runId=&eventType=&sinceSeq=&limit=`）。 |
| `GET /api/projects/:projectId/runs/:runId/checkpoints` | 查询该运行在 SQLite 中记录的物理 Git 检查点及 Rescue Ref 列表 `{checkpoints}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/pause` | 请求在安全检查点暂停运行（支持绿地与存量模式），返回 `200 {run}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/resume` | 从 `paused` 或 `interrupted_recoverable` 断点恢复执行（绿地从 `greenfield-gate-checkpoint.json` 恢复），返回 `200 {run}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/human-decision` | 通用人工门禁决策（`{nodeId,action:"approve"\|"revise"\|"reject",feedback?}`），兼容绿地 PRD 门禁与任意节点自定义门禁。 |
| `POST /api/projects/:projectId/runs/:runId/control/retry-node` | 重置指定节点及其受影响下游并局部重试（`{nodeId,feedback?}`，支持绿地阶段快照重试与存量状态机重试）。 |
| `POST /api/projects/:projectId/runs/:runId/control/rollback` | 调用 Git Worktree 非破坏性回滚至指定检查点（`{checkpointId}`），自动把失败现场存至 `refs/taskflow-rescue/...`，返回 `{run,rescueRef,restoredCommitSha}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/merge-branch` | 将已通过验收的存量仓库候选分支（含多 Worktree 集成分支）以 `--no-ff` 安全合并回本地宿主仓库；宿主工作区脏或存在合并冲突时自动 `git merge --abort` 并返回 `409`，成功返回 `{run,merge:{merged,mergeCommitSha,targetBranch,branchName,mergedAt}}`。 |

## Factory 本机工作流

`GET /api/health` 提供 `factoryWorkbench:{available,version}`，`available` 表示当前单人模式开放入口。项目路由提供可执行文件可用性与运行状态。仅允许回环 Host 和本机请求，团队模式返回 403。

`/factory.html?project=<projectId>&run=<runId>&view=mcp` 显示 MCP 入口。运行编号可省略。浏览器启动和读取同一个项目的 Factory 运行时，再直接打开其原生 Settings。

| 接口 | 结果 |
| --- | --- |
| `GET /api/projects/:projectId/factory?run=<runId>` | `{project,factory,handoff,result?,resultError?}`。省略运行编号时取最后一次规划。 |
| `POST /api/projects/:projectId/factory/start` | 接受 `{confirmedLocalExecution:true,repositoryPath?}`。可选绝对路径必须是获授权的 Git 顶层目录，默认创建同项目的专用工作区。成功返回 `{factory}`。 |
| `POST /api/projects/:projectId/factory/stop` | 接受空对象，成功返回 `{factory}`。无法确认停止时保持占用，需要核对进程。 |
| `POST /api/projects/:projectId/factory/plan` | 接受 `{runId,specRevision,modelUsageConfirmed:true}`。通过当前已保存规格版本校验后交给 Factory Planner，返回 202 `{run,handoff}`。 |
| `POST /api/projects/:projectId/factory/start-workflow` | 接受 `{runId,specRevision,nativeRunId,confirmedLocalExecution:true}`。仅启动当前已确认规格在同仓库对应的 `planned` 运行，经原生 Start 返回 202 `{handoff}`。执行进度和结果另行读取。 |

`factory` 提供 `available`、`state`、`url`、`version` 及可选的 `message`。就绪 URL 由健康检查后的原生服务提供。许可边界及依赖见 [Factory 工作流](FACTORY_WORKBENCH.md)。

`result` 包含 `taskflowRunId`、`specRevision`、`submittedAt`、`state`、`nativeRunId`、`nativeStatus`、`available` 和 `integration`。创建时核对原始交接目标，回读时核对仓库内的 Factory 数据库、运行编号和创建时间。核对通过时 `available` 为 `true`，`integration` 可提供 `branch`、`head`、`integratedTaskCount`。运行未启动、仓库不匹配或无法核对时，原生状态及集成数据为空。私有交接记录无法读取时，通过 `resultError` 提示，原生入口和启停状态仍可读取。

## 多 Agent 规格评审

`GET /api/health` 提供 `specificationMeeting:{available:true,version:3,adapter:"offline_fixture",modelReview:{available,maxCalls,modelNames?}}`。健康检查只核对本地角色配置。就绪时 `maxCalls` 为单个规划运行的模型评审请求上限。

手动 `POST /api/projects/:projectId/runs` 可传 `specificationReview:"required"`，工作台创建的手动运行默认传入。运行建立时即保存 `specReview:{required:true,currentRoundId:null,rounds:[]}`。缺少当前版有效评审联合包时，`approve_spec` 返回 409。参数省略时兼容原客户端。工作台启动自动交付时也传入该字段，并在初始授权中包括规格模型评审和返工。创建手动运行不会启动评审席位。仍有规格澄清或未回答的阻塞问题时，评审动作返回 409。

复用 `POST /api/projects/:projectId/runs/:runId/action`，启用、推进和修订使用 v2 `awaiting_spec` 状态。手动运行和已停止的自动运行由负责人操作，活动中的自动运行交控制器推进：

- 启用使用 `{action:"start_spec_meeting",revision:specRevision,scenario:"reservation"}`。另有 `reject_review`、`late_review` 离线场景，以及可能计费的 `model_review`。显式选择模型模式授权后续提交当前项目材料至配置的服务。选择动作本身发出零次请求。同一基线已有会议时应继续原轮次。启用模型模式后，修订和裁决继续使用模型 Review。
- 推进使用 `{action:"advance_spec_meeting",revision:specRevision,roundId}`，一次最多通过一个节点。返回最新运行及 `planningIssue`，结论和版本绑定由后端核验。模型请求先保存额度预留，再派发至配置服务。`round.modelRequests` 保存每轮额度、各次预留及角色回执摘要。用量未知表示为 `null`。中断后未结算的预留计入上限。
- 旧模型轮次在阶段清单上被未定位到清单字段的意见阻塞时，可通过同一推进动作发起一次同版复核。前置节点已通过且本轮额度足以完成阶段清单及联合确认节点时才派发。原阻塞回执保留，原席须逐项提交复核。回执或用量待核对时返回 409。阶段清单的新阻塞回执须提供 `stageId` 和 `definitionField`，分流为 `stage_definition`。
- 自动修订使用 `{action:"repair_spec_meeting",revision:specRevision,roundId}`，要求同版模型轮次已阻塞并可定位到既有条款。账本在派发前保存，次数及返工结果持久化于 `run.specReview.repairAttempts`。修订成功生成新规格，旧意见仍需在新轮复核。每个运行最多 3 次修订请求，计入同一个评审模型额度。
- 自动交付在阶段清单阻塞时使用 `repair_spec_checklist`。清单修订绑定当前冻结产物，支持按已批准检查编号替换冲突判据和补充指定定义。`round.checklistRepairAttempts` 记录本次返工与未解决原因，`round.checklistAmendments` 保留修订及可核对的原判据。成功应用的部分进入同版独立复验，当前规格仍沿用原版本。
- 规格裁决的 `planningIssue.qa` 保留 `id` 和兼容文本 `question`，另提供独立的 `prompt`、`options`、`impact`、`requirementIds` 和 `roles` 供单选界面使用。旧议题 ID 和已保存草稿仍有效。
- 工作台的必审模型运行以首版已承诺需求为范围。人工澄清和业务裁决共用一次提交机会，同一议题的草稿保存不消耗机会。有来源支持的核心问题仍未解决时，可在轮次的 `clarificationLimitReached` 读取停点原因。
- 裁决复用 `answer_planning_issue`。`issueId` 取当前问题，`answers` 为议题 ID 到列出的准确选项的映射，`continue:false` 保存草稿，`true` 要求全部阻塞已答。新答案生成新版规格和会议。
- 联合确认：`{action:"approve_spec",revision:specRevision,meetingRevision:bundleRevision,feedback}`。已启用会议时缺失联合包版本、自测/必审未通过、旧版本、未关阻塞或包变化均返回409。成功才继续原架构/任务及计划确认。

运行包含 `specReview:{required,currentRoundId,rounds}`。新轮次 `reviewProtocol:3` 的 `discussion` 保存阶段、共同议题、独立提案位置、具名质疑、待收集回执和问题分流记录。提案与质疑回执分别绑定版本。分流的 `routes` 包含问题编号、去向、影响条款、阻塞状态、来源或复核条件。可选择的用户问题仍使用 `round.issues` 和现有裁决动作。能定位到用户规格条款的返工项进入现有规格修订，清单定义问题显示对应阶段及字段。旧轮次保留各自协议的版本门禁。

专业提案保留 `requiredReviewers`、`artifactRevision`、`selfTest`、`reviews` 和 `blocking`。角色缺席、超时、无效回执进入持久等待。重试复用已签收的同版提案证据。已经收到的合法质疑和人工议题可以汇总，尚未取得的必审证据继续挡住规格放行。未裁决的阻塞议题在换版时保留原轮次和规格版本引用。裁决记录来自平台保存的答案与回执，草案内自带的 `meetingDecisions` 不构成裁决。项目并发操作继续返回 409。

可通过现有规格修订保存每条需求的可选 `formatAcceptance`（1 至 20 项，每项至多 1200 字）。逐条定义同时记录当前规格版本、行为、格式、主责、独立席、提交证据、返工和后继。采用提案中的格式定义须绑定同版 Reviewer 通过的提案。缺少具体格式时显示待定义。

通过原产物接口读取 `spec-review-minutes.json`、`stage-review-checklist.json` 和新轮次的 `reviewed-design-specification.json`。规格汇编产物记录权威规格、裁决及已放行专业提案的同版证据。随原规划 ZIP 导出。清单标记 `definitionOnly:true`、逐规则 `executed:false`。确认类型按来源为 `human_confirmation_of_offline_review`、`human_confirmation_of_model_review` 或 `authorized_automatic_confirmation_of_model_review`。新自动确认记录绑定启动授权、规格版本与联合包。接口和版本限制见 [详细说明](SPECIFICATION_MEETING.md)。

## 自动交付入口

工作台默认使用下文的规格评审、工程规划与分任务开发流程。以下候选接口适用于历史试验运行或显式启用的候选服务。`GET /api/health` 返回 `automaticDelivery:{engine:"candidate",available,ready,maxCalls,timeoutMs}`，未就绪时附带原因。项目导入后，`POST /api/projects/:projectId/runs` 提交 `{mode:"model",expectedSourceRevision,expectedSourceGeneration,automaticDelivery:{modelUsageConfirmed:true}}` 开始本机运行。版本和代数取自项目响应的 `sourceVersion:{revision,generation}`。团队模式限负责人启动。运行记录以 `run.automaticDelivery.engine:"candidate"` 区分，源版本与启动时的来源代数一并保存。手动规划仍提交独立请求。

`GET /api/projects/:projectId/runs/:runId/automatic-delivery` 返回实际运行阶段、状态、用量、停止条件和下载条件。阶段有 `source`、`coding`、`testing`、`delivery`。运行中可向同一路径追加 `/stop` 并 POST 空对象。服务重启后保留中断运行，不自动重新调用模型。只有当前来源及封存证据可核对、同版本验收通过时，追加 `/download` 的 GET 才返回源码 ZIP。

显式启用新版候选服务时，健康检查提供对应协议，已保存的候选运行状态仍提供 `engine:"candidate",protocol:"workflow"`，运行的 `workflowVersion` 为 4。六个阶段为 `source`、`design`、`coding`、`testing`、`review`、`delivery`。状态页提供固定设计摘要、任务、同版候选、失败摘要，以及按角色区分的模型用量。下载由平台核对已冻结需求、候选、独立验收、关闭的审查意见及解包复验证据。旧版候选继续使用四阶段协议。

同一需求可从已结算的失败候选续修。状态响应在候选可选时提供 `reusableCandidate:{runId,candidateCommit}`，负责人可在下一次授权的 `automaticDelivery` 中提交 `reuseCandidateRunId`。平台核对当前需求、原 Git 提交、文件摘要、已冻结设计和独立测试内容。HTTP 和浏览器组的外层时间窗口可增大，业务步骤、断言、单次请求和浏览器动作的时限必须保持一致。新运行记录来源候选和旧清单摘要，重新执行同版全部检查。若此前只有执行环境未给出可信结论，先复验原源码再决定是否调用编码模型。

### 工作台默认自动交付

`GET /api/health` 的 `automaticDelivery` 提供启动就绪状态与各阶段配置。`POST /api/projects/:projectId/runs` 的工作台请求包含 `{mode:"model",expectedSourceRevision,expectedSourceGeneration,specificationReview:"required",automaticDelivery:{modelUsageConfirmed:true}}`。预期版本和代次取自用户确认时所见项目的 `sourceVersion:{revision,generation}`。服务器在防止并发发布的同一准入区内核对双版本并冻结 `run.sourceSnapshot`、`run.sourceRevision` 和 `run.sourceGeneration`。双版本成对提供，格式错误返回 400，任一过期返回 409，均不创建运行或派发模型。仅接受本机请求，启用团队权限时须由负责人发起。旧客户端可省略双版本，省略 `automaticDelivery` 时走人工确认流程。验收清单的生成和修复按实际请求保存用量。开发仍由同版清单和研发服务准入控制。

阶段校验失败且回执已结算时，平台用原回执诊断发起修复，提案 DTO 记录 `agentRole:"verification_repair"` 和 `repairOf`。修复或后续阶段取得进展时可继续派发。原问题未解决、服务故障或回执待核对时暂停，保留历史证据。旧授权的运行在派发新的清单请求前须按当前规则确认用量。

逐任务分组能从同版浏览器回执定位到可修正的拖放断言时，由清单修复 Agent 接收原回执和具体步骤，再按原门禁核对。真实换列和同列保持分别验收。若修复请求发生传输错误并缺少完整回执，自动状态显示被修复的提案、具体诊断和中断尝试。服务重启保留回执状态、用量与待核对记录。

`GET /api/projects/:projectId/runs/:runId/automatic-delivery` 返回 `enabled`，启用时还返回 `status`、`stage`、`message`、`updatedAt` 和 `downloadAvailable`。阶段使用首页节点 ID，状态为 `queued`、`running`、`needs_clarification`、`failed`、`interrupted` 或 `completed`。已启动的清单和开发分别返回 `proposalId`、`executionId`。业务澄清使用原有规划动作，提交后继续当前运行。下载仍走原研发下载接口，并核对当前执行的交付授权。

同版失败点可继续时，负责人 GET 得到 `recovery:{action,stage,preserves,requiresModelApproval,revision}`。使用 `POST /api/projects/:projectId/runs/:runId/automatic-delivery/retry-from-failure` 提交 `{revision,modelUsageConfirmed}`。`revision` 绑定运行、需求代次、规格、计划和当前可用的检查点。来源、清单、失败状态或占用变化返回 409。开发失败后的恢复直接进入编码，沿用原批准清单，并核对可复用的同任务候选和失败证据。收费阶段须确认用量。封包重试使用同一验收提交且不调用模型。

新自动交付在独立验收通过后进入 `delivery`，封包和版本校验完成后才可下载。封包失败时 `archiveStatus:"failed"`，保留同版验收，可重试封包。原专用恢复接口仍可调用。

自动流程依次调用同版本规格、计划和验收定义的现有校验门禁，并记录自动确认依据。正在自动推进时，互斥的手工审批、发布和开发启动返回 409。新启动的运行将恢复权限和实际模型配置指纹保存在私有存储。工作台重启后重新检查权限及配置，使用持久规划回执、已保存清单或唯一且版本相同的开发记录继续。派发状态无法确定、结果不唯一或授权变化时保留原历史，显示中断或用量待核对。重启不自动重发证据不足的收费请求。

自动状态还返回 `usageByStage`，依次记录 `specification`、`engineering`、`verification`、`development` 的确认调用、未知调用、总 token 和已知小计。配置报价时，可核对的回执按当次快照估算。币种分别显示，缺失回执或报价的总金额为未知。金额估算与供应商账单独立。

仍在当前版本且止于验收清单的自动运行，可返回 `retryVerification:{mode:"generate"}`，需要修复时附 `agentRole:"verification_repair"`。如可直接使用已保存清单则返回 `{mode:"saved"}`。`POST /api/projects/:projectId/runs/:runId/automatic-delivery/retry-verification` 接收 `{modelUsageConfirmed:true,planRevision,updatedAt}`，绑定当前已确认计划与失败快照。可在原运行继续，历史和累计用量保留。从已保存清单继续时还固定该清单的 ID 和修订。当前计划已有开发尝试时拒绝从清单重复派发。存在结构化工程页面诊断、确认回执已结算、尚无开发并有剩余工程预算时，可返回 `{mode:"plan"}`。此时 POST 须明确提交 `mode:"plan"`，按原规格重开工程阶段并重新确认新版计划，已有用量和时限继续计算。

自动续跑优先检查当前计划最新的已结算浏览器提案。新稿无法修复时，控制器可沿同一 HTTP 检查点的修复链回放较早的已保存回执，核对摘要和原用量后重新编译。通过校验的草案仍要批准才能开发，后续失败回执和用量保留。判断浏览器逐任务缺项是否重复时，使用任务、需求和阻塞前置的结构化字段，页面继续显示当次实际步骤编号。

已独立核对来源的上游代码能承担当前任务时，当前任务的首个有效文件建议可与继承源码相同。执行器固定子提交并运行完整的任务自检、独立 HTTP、浏览器检查及 Review。已证实失败的候选再次提交相同内容时仍拒绝。最终浏览器仅出现已批准单击删除后的数量缺陷时，恢复依据可返回 `integrationBrowserDelete`，绑定原集成提交、断言、删除责任任务及其候选提交。控制器可在同版重试把该问题发回负责任务，并复验实际操作。

当前失败仍指向本计划最新、未批准且未修订的模型联合草案，草案缺少 `taskScopes` 且保存了确认结束原因是 `stop` 的完整模型回执时，状态可返回 `retryVerification:{mode:"compile"}`。专用 POST 同时提交 `mode:"compile"`、当前计划和失败快照，也可使用绑定该检查点的通用重试。服务重放原回执并核对定义、修订和清单摘要，再按当前已确认工程契约编译逐任务范围。成功后保留原定义及原摘要历史，写入新修订并继续正常批准和开发。编译复用原清单回执，不发生新的清单模型请求，后续研发仍使用本次用量确认。来源、草案或冻结状态变化时返回 409。

对于已结算的浏览器阶段失败，同一恢复操作会先尝试本地重编译。服务核对最新失败记录、原回执摘要、用量、同版 HTTP 检查点和工程契约。确定性地修复标签或补回可证明的缺失交互后，仍需通过原结构及逐任务范围校验。通过后使用同一提案编号，保留原失败和回执，记录 `compiled_failed_browser` 修订，再按原授权自动批准和派发开发。无法从原证据安全推导时沿用修复 Agent。

联合清单的 `assertionCorrections` 也可记录确定性 HTTP 修订。对于原顺序中存在已确认写入的重启读回，单独为该读回补必要前置。对于有唯一记录证据的未声明单项 GET，可使用已批准的列表端点核对原字段和捕获的记录编号。HTTP 阶段原回执保留，改动只进入尚未批准的联合定义。

当前自动开发的已结算结果若能确证冻结清单缺少写入前置，或把动态卡片错误地当成首页原文，控制器会保存清单修订意图。它沿用原授权修订技术计划版本并重新确认，以原批准清单派生修订草案，自动批准后重新执行原任务图。需求、任务依赖、接口和可写范围沿用，原提案及失败证据均可查阅。服务重启时通过持久化意图和原授权接续。已停止的旧执行满足同一证据条件时，恢复入口可返回 `retryVerification:{mode:"repair_frozen_checklist"}`。

若逐任务的局部浏览器前缀未包含整项目清单内已批准的删卡交互，拥有删除能力的任务仍可收到父清单中能被证明的操作及结果契约。后续任务若共享相关页面文件，则收到保留该交互的要求。各任务可写范围及实际浏览器门禁仍采用原批准定义。

若清单修复请求传输中断、模型超时或因服务中断待核对，且本地处理已结束、原规格与计划未变、原校验回执可完整核对，可返回 `{mode:"replace_interrupted",agentRole:"verification_repair"}`。负责人在该 POST 同时提交 `mode:"replace_interrupted"` 及上述当前版本和用量确认。系统在同一事务里释放原本地活动位并写入一次替代请求，原记录仍保持 `reconciliation_required`，用量仍未知。替代请求的 `supersedesUnconfirmed` 关联旧请求，`repairOf` 关联已核对的校验回执。替代请求再次中断时保留全部证据并停止替代派发。独立验收门禁沿用当前规格和计划。

若已结束的失败研发绑定旧计划，当前计划已重新确认且规格、来源及任务图相同，继续验收时可从原冻结清单核对已存在的 HTTP 测试数据依赖。平台仅补齐确定缺失的依赖边，保存新计划的联合草案并执行当前审批；原请求、断言及浏览器动作全部保留。该修复本身不调用模型，后续研发仍使用当前授权。

规格评审因结构化阶段清单意见暂停后，可在原规格和轮次复核实际发生且尚未评审的平台定义字段修订。GET 返回 `retryStageChecklist`。负责人可向 `POST /api/projects/:projectId/runs/:runId/automatic-delivery/retry-stage-checklist` 提交 `{modelUsageConfirmed:true,specRevision,roundId,updatedAt}`。系统检查剩余预算和已结算回执，保留已通过节点和旧意见，要求原评审席位复核，复验通过后继续同一自动运行。

旧版开发已失败且确认停止后，可修订并确认工程计划。此时 `retry-verification` 可按当前已确认版本生成新清单，并用新清单派发研发。旧开发和验收保留原版本归属。有活动开发或失败候选仍属于当前计划时，继续请求返回 409。

自动运行停在工程阶段后，如果负责人用 `revalidate_engineering` 从保存的同版回执恢复计划并重新确认，`retry-verification` 可继续独立验收。当前计划必须绑定该重校结果，且工程回执没有待核对状态。

自动运行进入验收后，如果工程预检能复现当前计划的证据归类错误、未创建验收提案或开发执行，服务可在原授权下重新校验同一规格和需求版本的已结算工程回执。已有回执符合当前规则时，历史计划和审批保留，自动确认新计划后继续验收。重校本身不调用模型，也不占用工程时限或调用次数余额。验收只读取当前审批、真实工程计划及该计划用于计算版本的架构产物，历史评审正文独立保存。

整项目候选完成独立 HTTP、产物和双视口 Edge 检查后，执行器将受控启动和已执行检查的汇总交给独立审查。汇总绑定固定提交、源码摘要与冻结验收清单，包含可核对的仓库测试统计。最终 ZIP 的解包与启动由封存阶段另外验证。依赖任务的审查范围保持原样。接续已结算的串行执行时，原依赖提交和审查回执仍须通过签名、源码和同版清单检查。

新建运行的联合验收定义包含 `behaviorCoverage:{requirements,mappings}`。`requirements` 由当前确认规格的验收条款派生。每个映射填写 `behaviorId`、`scenarioId`、`operationStepIds` 和 `assertionStepIds`。引用必须落在同一会话，先执行操作再核对断言。一个结果断言只归属一个行为。HTTP 请求操作引用 `step:<步骤编号>`，HTTP 断言引用 `check:<断言编号>`。覆盖缺失返回 `behavior_coverage_missing` 和对应行为编号，清单无法批准或冻结。通过同版业务验收后，交付记录的 `behaviorResults` 提供逐行为的实际检查编号。

浏览器清单可选 `groups:[{id,sessions}]`。每个会话只属于一组，各组各视口分别运行同版应用和独立数据。`relaunchBrowser` 使用与 `goto` 相同的路径字段，确认 Edge 原进程退出后重新打开同一应用。重新打开之后，清单仍须执行实际结果断言。验证失败可提供结构化 `failureClassification`，分别进入代码修复、清单修复、同版复验或工具能力处理。

若已确认计划和清单仍适用，GET 自动交付状态可返回 `retryDevelopment:{executionId}`。负责人可从「当前进度」确认用量并按原计划重新开发。页面向 `POST /api/projects/:projectId/runs/:runId/automatic-delivery/retry-development` 提交 `{modelUsageConfirmed:true,executionId,planRevision,updatedAt}`。只有同一已批准定义的最新开发已失败、已结算且没有阻塞活动时才可派发新执行。原定义、预算和并发配方沿用，旧执行完整保留。Worker 可以从同一清单已签名结算的历史记录提取仍未解决的任务诊断。浏览器已找到容器但未找到预期条目时，可结合已核对的失败源码定位 HTML 与脚本的容器标识差异。诊断只提供给对应任务的首次编码请求。新候选接受独立 Review 和完整验收。

自动运行中若仅一项逐任务浏览器验收失败，并有直接依赖它的待执行任务，可按原授权继续。控制器核对检查编号、任务范围、批准期望值、已结算用量以及失败候选和诊断提交的归属，同一任务只自动恢复一次，仍受原返工预算约束。HTTP 返工反馈包含有界的已批准失败断言。浏览器结果断言之前已有实际控件操作且出现控制台错误时，返工反馈标明该控件和值的等待状态。

诊断 Agent 已定位具体候选的问题时，负责人可在上述请求中附带 `repairAdvice:{taskId,candidateCommit,message}`。任务须在本次记录中失败，提交号须与该任务最后一个候选的 40 位完整 Git 哈希一致，建议为 1 至 360 字的单行文字。服务在接受重试和派发时核对失败执行、计划和清单。Worker 在签名任务授权及首次编码的私有回执中保留建议的来源。编码 Agent 同时获得原自动诊断和本次建议，修订后的代码仍须通过原验收与独立审查。

集成任务的最近一次完整审查若留下超出其写入范围的开放阻塞项，`retry-evidence` 会在 `integrationReviewBlockers` 列出问题编号、审查提交、文件、行号，以及可修改该文件的已通过上游任务和各自提交。负责人可从中选择一项，在 `repairAdvice` 的 `taskId` 和 `candidateCommit` 填入该上游任务及其提交，并附上 `reviewIssueId` 和 `reviewCandidateCommit`。派发前会重放原集成和上游源码及私有回执。多个任务同有写权限时，选择仅指定本轮负责修复的任务。新一轮仍逐项执行测试与审查。

用量已授权的自动交付可以在原运行内接续一个已结算且有唯一可核验上游责任的集成审查阻塞。控制器以原批准定义、剩余预算、同版源码和审查回执发起修复，登记已经处理的故障范围。相同范围再次失败、归属不明确或回执待核对时，工作台保留证据与停止原因。 已结算的清单失败如能由工程预检独立复现同版定义缺口，也会沿原自动授权返回工程阶段。原计划和清单保留，重新生成的计划需要重新确认并重建清单。

若前置任务失败，使这项已授权的修复始终未启动，同版重试会重新核实原审查与上游源码，沿用最近已结算 Worker 签名授权中的原建议。`retry-evidence` 在 `carriedTaskRepairAdvice` 列出可沿用建议的任务、源执行、上游提交、问题编号和审查提交。负责人仍可为本次实际失败的任务提交独立建议。

共享文件的审查原文和固定候选行一致，且 Git 来源只属于一个已验上游任务时，`retry-evidence` 在对应阻塞返回 `ownerProof: git_review_line` 及唯一归属。平台可沿用匹配的原自动授权接续。成功的前置提交保留，下游在受影响的新基础上独立复验；同一阻塞不重复自动派发。归属无法证明时，保留可写范围与审查记录以便核对。

单个已结算任务的审查续修按任务编号去重。原集成终审尚未在新执行开始时，可以从前次已签名的 Worker 授权继续核对原审查历史。新集成候选重新实跑，继续按原审查编号逐项复核。续修编码输入附上已核对的最新未关闭原因。

同版重试可以对已通过的上游任务先恢复已核对的源码。仅当完整基础源码、任务范围、验收子清单和保护外壳与签名来源一致时才逐字恢复。执行器保存原 Git 提交和回执来源，并在本轮新候选上重新执行 HTTP、Edge 与独立审查。新复验失败或源码归属无法确认时，按正常编码返工派发。用量只累计本次实际调用。

开发 Worker 中断后，若执行服务已核对本机进程退出、原候选、冻结授权与调用日志，但已发送的请求缺失完整回执，自动交付可在 `retryDevelopment.unknownUsageCalls` 中返回缺失用量的请求数。工作台在重新开发前展示该数量并请求本次用量授权。原记录保留已发送次数和未知 token，新执行重新验收；协调中的活动 Worker 继续占用项目。

自动推进曾显示中断时，若同一开发记录后来已有明确失败终态且派发的模型请求均确认回执，GET 也可提供同版重试授权入口。状态查询不派发执行。POST 会再次核对当前记录、批准、结算、预算和所有进行中的作业。

同计划、同冻结清单的逐任务重试可使用已结算 Worker 的源码作为编码参考。服务端核对签名、私有回执、Git 提交和任务可写范围，只向本任务提供能与当前基础版本匹配的文件。编码 Agent 通过新回执显式选用参考文件并提交修改，工作台重新生成候选、运行该任务的 HTTP 和浏览器检查并独立审查。此过程使用原重试接口，调用方无须提交旧工作区路径或文件内容。

串行任务图若在新一轮尚未运行到集成，服务端可优先选用此前同审批的一条完整源码链。每个祖先任务须有同版测试及独立审查通过的已结算记录，且相邻版本的基线指纹连续。历史集成的自检和独立 HTTP 须完整通过，浏览器失败位于单一视口的首次导航且无页面观测，独立审查尚未开始。服务端重新核对整条链的私有来源，并提示集成编码 Agent 原样采用仍匹配基线的参考文件。新一轮重新运行每项门禁。同基线的新失败和已授权修复继续进入诊断与返工。

负责人可在派发前使用 `GET /api/projects/:projectId/runs/:runId/development-executions/:failedId/retry-evidence` 核对最新失败执行的重试依据。它沿正式派发使用的选择流程返回每项任务的来源提交、文件数及采用或遗漏原因。故障诊断与参考源码来自不同提交时，返回各自的提交号。这是只读操作，不产生模型用量。

若同一执行之后确认通过，GET 在完整版本绑定及下载资格仍有效时返回当前交付状态和候选提交。这次查询只反映已结算结果。

**停止自动推进。** 本机负责人可以在规格、规划或验收清单阶段请求 `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop`，正文为 `{}`，返回 202 和自动交付状态。GET 的 `canRequestStop` 指示当前账户与阶段是否可用。已有研发派发意图或执行记录时，此接口返回 409，研发记录的取消接口负责实际开发进程。

请求持久化 `stopRequestedAt`，状态为 `stop_requested`。在原阶段安全收尾前保持停止待处理，禁止派发新的自动步骤。`stopped` 表示自动推进结束，原规格、清单、历史和用量保留。`usageUncertain:true` 表示先前的请求、回执或用量仍待核对。重复请求返回当前快照。重启恢复已保存的停止请求时不会重新派发收费操作。

浏览器 DSL 的 `goto` 可提供同源相对路径 `expectedPath`。目标与请求路径不同时，验收同时确认真实同源 HTTP 3xx 跳转链、最终响应与地址栏目标。没有声明目标时，按原规则要求最终 URL 等于请求 URL。

`select` 接收 `testId` 和选项字符串 `value`，实际操作原生下拉框。`drag` 接收源 `testId` 和 `targetTestId`。重复卡片可附 `sourceText` 精确匹配唯一卡片，并证明同一卡片从目标容器外移动到容器内。显式 `expect:"stay"` 要求提供精确 `sourceText`，在目标容器内实际拖动指定卡片，并验证同一张卡片拖动前后都在该容器内。换列需求独立核对真实跨列移动和落点结果。`fitsViewport` 接收布局区域的 `testId`，分别验证桌面和 390px 视口内的页面及该区域横向尺寸。

窄屏目标列在视口外时，浏览器先在已定位的源卡片上开始按住拖动，再保持按下状态滚动并移至目标列。清单指定的换列与刷新检查继续执行。

`containsItem` 使用 `testId` 定位唯一容器，`itemTestId` 定位其可见卡片，`value` 为卡片的精确可见标题。`itemOrder` 在同一容器中核对 `values` 指定的全部可见卡片标题及 DOM 顺序。排序变化由同一会话中实际操作前后的两次断言证明。同一视口的各浏览器会话共享项目数据库，各自保留浏览器身份与本地会话。

卡片上的 `click` 同时提供 `itemTestId` 和 `sourceText`，用精确可见标题唯一确定卡片，再用 `testId` 点击该卡片内唯一可见的按钮或链接。内容重复或控件歧义时检查失败。另用后续断言验证编辑或删除的结果。

逐任务清单能从已确认的控件和接口交付合同唯一确定卡片操作归属时，浏览器前缀不能提前点击后继任务的编辑或删除控件。复用需求编号时仍须有当前任务实际可运行的早期结果。

规划预览保持最长三分钟的本机运行时限。工作台启动时会核对已记录输出超限、进程终止且源码完整的预览停止结果，恢复活动槽并保留原停止证据。停止未知的记录仍待协调。Web 运行器将经过完整协议校验的业务响应计入独立 4 MiB 上限，单响应仍限 256 KiB；日志和控制输出沿用其各入口的预算。验收结果继续绑定实际执行策略和提交。

## 代码审查历史与诊断

规划开发执行的公开记录新增 `reviewHistory`。每项包含 `taskId`、`attemptId`、`attempt`、`candidateCommit`、`sourceHash`、`status`、`summary`、`issues`、`resolutions`、`errors`、`error` 和 `diagnostic`。整体执行包含各候选版本，任务图执行还包含各任务的历史尝试，同一任务按尝试先后展示。原始意见保留 `originCommit`，复核结果带原问题 `id`、`checkedCommit` 和复核原因。工作台现有的 Review 详情展示这些历史，服务重启后可继续读取。

`modelCalls` 的审查调用附带 `id`、`candidateCommit` 及可选的受控 `reviewRejection`，后者只公开 `version`、`reason`、`field` 及可选 `position`。同一候选格式重试成功后，最初被拒绝的原因仍能在模型调用详情中读取。每个新提交按原 ID 重新复核全部历史阻塞问题，当前提交的关闭结论只适用于该提交。

新原生审查对同一文件、行号和问题说明的重复意见返回 `duplicate_issue` 诊断，`field` 指向对应的 `issues[i]`。已有问题应通过 `resolutions` 按原编号复核。缺少复核、未知编号和重复复核都拒绝结论。原有正常停止、回执保存及预算规则决定是否允许同一候选格式重试。耗尽格式重试或审查未完成时，验收记录标记 `incomplete`，保留历史阻塞并禁止交付。

独立预约演示入口为 `node scripts/review-reservations.mjs --fixture`，使用同一原生适配器校验和问题编号逻辑。`--model` 显式选择真实模型。演示报告记录 `kind`、固定 Git 提交、源码哈希、规则、问题、复核及完成状态，每个提交单独保存 JSON。

## 登录验收清单自动接续

当前计划确认后，`GET /api/projects/:projectId/runs/:runId/verification-plans` 的 `capabilities.canRecoverLogin` 表示负责人可以尝试接续专用的登录清单修订。旧认可清单、实际浏览器失败和当前计划的对应关系在保存前重新核对。

`POST /api/projects/:projectId/runs/:runId/verification-plans/recover-login` 接收 `{contractRevision,planRevision}`。提取并验证成功后创建待审阅草案，返回 `201 {proposal}`。若当前已有待审阅、认可或驳回记录，返回 `200 {proposal}`。无法可靠接续时返回 `200 {proposal:null,reason}`。版本不匹配或检查点在途时返回 409。接续不请求模型，原确认及验收结果保持历史归属。新清单核对通过并确认后才可开启开发。

## 现有工程接口请求和响应的人工修订

`POST /api/projects/:projectId/runs/:runId/action`，正文为 `{action:"revise_route_contracts",revision,changes:[{id,request?,response?,roles?}],feedback?}`。每项指定一个已存在的接口及至少一个可修字段。请求和响应说明是最多2000字符的非空文本，角色必须来自当前已确认规格。整个请求至少需要一处实质变化。方法、路径、错误结构、需求归属和可写文件范围由原方案确定。

操作沿用负责人的权限与安全检查点，旧计划版本、重复接口与未知字段均拒绝。成功后生成新计划版本、更新架构文档并重新运行计划审阅，原始工程结果和用量保留。计划须再次确认才能导出或进入开发。`GET /api/health` 的 `engineeringRouteContractRevision` 声明网页是否可编辑请求和响应。旧的角色修订动作仍支持。

## 工程接口允许角色的人工修订（i14已独立定向验收）

`POST /api/projects/:projectId/runs/:runId/action`，正文为`{action:"revise_route_roles",revision,changes:[{id,roles}],feedback?}`。`revision`必须是当前计划版本，`id`是已存在的工程接口ID，`roles`只能选已确认规格中的角色。仅负责人在当前来源、规格已确认且等待计划确认的安全检查点可修改；评审者、观察者、旧来源及执行中请求不得写入。

本操作只修改现有接口的允许角色集合，不增删接口、实体、视图、任务或可写文件。未知字段、未知或重复ID/角色、空修订及只有角色顺序变化均拒绝；校验失败不产生部分更新。成功后生成新计划版本并重做结构审阅，旧计划审批失效，必须再次确认后才能导出或执行。原工程模型结果、用量、预算和规格确认保留，不调用模型。

网页在计划确认区提供角色勾选与修订原因；未保存的权限改动阻止直接确认，失败及刷新保留草稿。`GET /api/health`的`engineeringRoleRevision:{available:true,version:1}`表示服务支持该候选接口；旧服务不显示编辑入口。权限修订仍需人核对业务语义，结构校验不能证明权限设计正确。

## 原生Review v2及失败反馈（i13完整Test，i14接线定向复验）

新原生Review请求显式使用wire v2：模型只返回`summary/issues[{severity,file,line,message}]/resolutions`。严格校验字段与固定候选的路径/行号后，由控制器从该源码行派生evidence，并标记`evidenceOrigin:'controller_fixed_source_line'`；位置仍由模型选择，不等于审查意见必然正确。旧v1回执继续用v1校验，不修补原JSON或追加缺失字段。

仅原生调用已完整停止、正常stop且回执已保存的格式/位置类`invalid_model_response`可在原Review次数、共享调用和原时限内重试同候选；每次独立计调用、usage和原回执。已知HTTP/浏览器失败优先实际编码修复，有效blocking必须在新代码关闭。length、未知终止、凭证、回执及传输等其它异常停止本次后续模型派发，显式另次修复仍保留原失败和账务。恢复时重新解码原回执并核对固定源码与历史问题，不能将有效blocking伪装成格式错误来抹除。

启动失败新增可信诊断枚举与允许的相对源码位置进入编码反馈；不转发任意stderr、异常message/stack、宿主路径或业务私有值。未执行检查保持失败/未执行，不因有位置诊断而变为通过。正式资格仍由同版自检、独立HTTP/Edge和Review共同控制。

## 编码模型控制配置（i11/i12已独立验收）

研发执行在服务创建时冻结受控thinking/JSON选项，首派与恢复Worker均经匿名stdin交接；配置纳入执行contract和作业configRevision。默认值也被冻结，进程环境后续变化不改变已建适配器或旧作业。`LLM_THINKING`接受enabled/disabled/留空，`LLM_JSON_MODE`接受0/1/留空；非法值不派发。密钥及其它环境不进入公开DTO、argv或Worker环境。改变控制选项不能沿旧作业配置恢复，也不重置项目/run的历史调用与尝试预算。

复杂工单真实输出在16384 token时只生成到第24个文件且JSON未结束，原失败与费用保留。i12只将编码单响应上限改为32768，Review仍4096、响应仍512KiB；单文件/总文件/路径门禁及完整正常stop资格不变，任何length响应均不应用文件。该容量调整不增加已冻结的3次attempt、18次调用或600秒时限。i12定向独立检查已通过，真实复杂案例仍以各自实际业务验收结果为准，不能把正常返回代码等同软件通过。

留空时不发送thinking且默认请求JSON。普通编码/Review、首派Worker及安全退休后的下一代使用同一快照。无显式选项的三字段旧配置保留原默认hash语义，不能覆盖显式false或disabled；选项不是HTTP请求可增加的权限字段。非法选项在预留/派发或换代之前拒绝。

## 安全暂停点恢复（W5候选，独立验收前）

`POST /api/projects/:projectId/runs/:runId/development-executions/:executionId/recover`，正文精确为`{}`，负责人权限，返回202。只在当前任务图的`actions.canRecover === true`时使用；普通`resume`继续同一执行进程，`recover`保存安全点、确认旧进程退出后换代继续。状态可能经过`recovery_requested`、`paused_recovery_ready`再到`running`；202不代表已经恢复或软件通过。旧源版本、未知停止或缺少签名证据返回409并保留记录。

恢复不新增开发attempt，不重置额度或绝对截止时间；已完成任务保留历史，不重做，剩余任务仍消耗原预留，最终集成重新验收。执行身份采用追加代次，当前上限8代，不能替换原注册或把JSON历史当原任务通过。此候选已有作者连续3代证据，独立固定版检查尚待完成。

同一`cancel`入口可处理已确认的安全退休点：核实旧进程退出和历史费用后只结算已发生调用，取消剩余工作，不能授权源码交付。发起人撤权和时限到期禁止继续执行，不抹掉历史费用。停止或回执未知仍保留活动槽；该取消分支正在候选验证中。

## 本机业务版本与已有数据演进（2026-11-18，集成验收中）

这组入口仅管理平台持有的本机业务副本，不发布公网。演示预览库不登记为业务数据。`GET /api/health` 的 `localEvolution.available` 为服务能力开关；旧服务不提供时网页不请求新接口。下列身份均从路径取得，正文不得夹带 `projectId`、私有路径、通过标记、进程回执、能力句柄或数据库内容。

项目基础路径 `/api/projects/:pid/local-releases`：

| 方法和后缀 | 精确正文 | 行为 |
| --- | --- | --- |
| GET 基础路径 | 无 | 返回 `releases` 和 `capabilities.canActivate`；记录只有身份、提交、数据代次、状态、受控URL及actions |
| POST `/activate` | `{runId,executionId,expectedReleaseId,expectedDataGeneration}` | 首次显式启用已验收源码，首次expectedReleaseId为null、代次0；已有数据升级由演进控制器提供私有迁移结果，公共请求不能覆盖旧库 |
| POST `/:id/start` | `{expectedDataGeneration}` | 在共同检查点核对当前pair后启动MXC业务副本 |
| POST `/:id/stop` | `{}` | 停止并核对源码、进程及数据指纹；unknown保留槽 |
| POST `/:id/rollback` | `{expectedDataGeneration,reason}` | 仅恢复当前pair的直接前一代码与数据对；新写入、旧备份变动或代次不符拒绝 |

新pair准备文件后，以本机私有SQLite事务更新指针。不是跨文件系统和多个数据库的分布式事务。常规关闭停止业务应用；重开不自动启动。意图或进程未能确认时保留待协调，不按PID猜停。每次回滚创建新pair，不能用A→B→A复活旧数据许可。真实业务数据库、备份、控制密钥及私有路径不进入公共DTO或普通源码包。

演进基础路径 `/api/projects/:pid/runs/:rid/evolutions`（rid为新确认规划）：

| 方法和后缀 | 精确正文 | 行为 |
| --- | --- | --- |
| GET 基础路径 | 无 | 返回 evolutions、能力和支持范围，并核对待恢复关联。零模型调用 |
| POST 基础路径 | `{releaseId,proposalId,definitionRevision,expectedSourceRevision,expectedSourceGeneration,requestKey,reason}` | 从当前已停止owned业务pair核源码/旧数据，私有快照后生成待确认迁移；同键同内容幂等 |
| POST `/:id/revise` | `{revision,migration,reason}` | 有界迁移实质修订，新revision使旧确认失效 |
| POST `/:id/approve` 或 `/reject` | `{revision,feedback}` | 精确迁移确认/驳回，不能替代规格、计划、联合定义确认；驳回后原文不能直接批准 |
| POST `/:id/start` | `{revision,contractRevision}` | 核对批准和原预算，用持久作业绑定本次演进、只读旧数据来源及整项目验收清单 |
| POST `/:id/activate` | `{revision}` | 必须新版本完整验收，再从旧快照另迁移新副本，fresh核对后交本机pair切换 |

`migration`只接受固定合同的`none`或`bounded_operations`，支持`addColumn`和`mapValues`，不接SQL或脚本。值映射显式列出所有旧值（包括保留原值的映射），未知旧值拒绝。当前演进走整体项目；多任务scope未适配时在收费前明确拒绝，不静默降级。每个自检、独立HTTP、每个浏览器视口/原子场景从同一冻结旧快照取得新的迁移副本；不是空库代替旧数据或共用测试写入。模型修复反馈不包含观察到的原始旧数据或私有路径。

已批准的启动意图和执行 ID 由研发控制账本精确关联。关联、执行行及原预算预留在同一事务写入。HTTP 回执丢失或 API 重启时，GET 使用原账本恢复同一执行状态。原账本能证明未预留时，负责人可以重新核对批准与预算后显式启动。关联不一致或账本不可核对时，显示待核对并阻断本项目其他研发或变更检查点。默认服务以持久 Worker 执行跨版任务。服务重开连接原作业，不重复派发已记录的模型请求。

团队模式：负责人可准备/修订/开发/启用/回滚；评审者可确认或驳回迁移；观察者只读。GET会按当前角色过滤actions和顶层能力，每次写入和异步完成点重新判权并审计。前端在POST后重新GET核对，读取待定或失败时撤下旧业务链接，保留草稿且不自动重发收费动作。这些接口的完整三类业务演进、激活后历史交付及故障恢复仍在验收，不能由单模块通过推断全部完成。

## 研发Worker持久作业（2026-11-18，候选待独立验收）

研发HTTP路径保持不变。默认正常开发使用独立Worker，DTO新增`executionEngine`和`recoverySupported`；私有持久审批、派发意图、原预算/绝对deadline、Worker身份/控制租约、签名原始证据和幂等结算联合约束。正常API关闭仅detach，重开先接回原作业；未确认派发/远端请求/Worker状态时保留活动和预留，不自动新派发。known失败或已确认取消的独立停止签名只授费用结算，不授源码交付；新用途验收封签不伪造原core/graph WeakMap身份。

默认整项目同版源码修复也使用独立 Worker。签名作业绑定原执行、源码提交、报告摘要、全部历史回执及阻塞意见。Worker 从服务私有根重验来源，修后重新运行全部独立检查与 Review。API 重启可接回原修复 Worker。整体跨版演进由持久 Worker 读取原演进、发布和数据账本。迁移临时文件和阶段回执写入该作业私有目录。API 重开按原注册、原预留及源证据接回，取得完整签名结果和独立迁移回执后结算并开放验收产物。跨版作业的 Worker 本身终止且结果无法确认时，保留旧记录和预留待核对。普通修复入口继续保护演进的旧数据来源。

## 可选本地团队模式

`TASKFLOW_TEAM_MODE=1`启动账号门禁；默认关闭，保留单人本地行为。启用后首次在`/team.html`设置负责人，由负责人添加成员。团队共享本地工作区，不提供跨团队/租户隔离或外部发布授权。所有项目API启用后必须登录；负责人可操作，评审者仅可确认/驳回规格、计划及独立测试定义，观察者只读。撤销或改角色使该账号所有既有会话失效；已经合法派发的后台工作保留历史授权，不声称撤权瞬停远端服务。

| 接口 | 请求及权限 |
| --- | --- |
| GET `/api/team/session` | `{enabled,setupRequired,user}`；不返回密码/令牌。 |
| POST `/api/team/setup` | 首次精确`{name,password}`，创建负责人并登录；并发仅一次成功。 |
| POST `/api/team/login` | 精确`{name,password}`；密码12至128字符，5次失败锁定15分钟；实际发布会话前重查锁及账号版本。 |
| POST `/api/team/logout` | `{}`，清除当前会话。 |
| GET/POST `/api/team/members` | 负责人列出成员；创建精确`{name,password,role}`，role为owner/reviewer/observer，最多64个账号。 |
| PATCH `/api/team/members/:id` | 负责人精确`{role,active}`；至少保留一位有效负责人；修改即撤销该成员全部会话。 |
| GET `/api/team/audit?after=游标` | 负责人/评审者读取最多200项及后续cursor。 |

Cookie为8小时HttpOnly/SameSite=Strict的随机会话，数据库仅保存令牌哈希及随机盐密码哈希。受本机Host/端口/来源边界保护；body完整读取后再次核对账号，不能靠慢上传延后已撤销权限。操作响应由服务生成`X-Request-Id`，审计尝试、内部账号事件及结果关联该编号，不记录请求正文、查询字符串、密码或Cookie。`health.teamAccess.enabled`用于旧界面兼容；未登录时前端转登录页，失效时清空私有成员视图并将焦点放回账号输入。

## 按当前规划研发（planned-web-v1）

执行能力中的 `budget.unlimited` 为 `true`，`maxAttempts`、`remainingAttempts`、`totalModelCalls`、`remainingModelCalls` 在累计额度位置返回 `null`。单轮预算及每条执行的实际 `totalModelCalls` 继续按原字段记录。保留旧 SQLite 账本的记录和已有预留。开始新执行前仍需取得当前确认、项目检查点及正常停止证据。

`failureHelp` 可包含 `title`、`detail`、`nextStep` 与固定 `action`。`POST /:id/revise-checklist` 只接受空对象。当前负责人可以用最新同计划、已停止且已诊断出清单前置缺失的失败执行准备新计划修订。可诊断前置包括登录步骤，以及状态读回依赖的原写入。回复 `{run}`。旧检查记录绑定旧版本，新的方案及验收清单仍需确认。已识别的旧清单不能触发重复付费开发。

执行读取的 `workflow` 提供首页流程图使用的阶段摘要，包含 `stage`、`testing`、`selfCheck`、`reviewPending`、`reworkCount`、`cause` 与 `errorCode`。自动返工在同一执行内记录 `automatic_rework` 事件及下轮编号。独立接口测试与浏览器测试在同一固定版本并发运行，两项通过后才请求该版本的独立 Review。测试失败或有效阻塞意见在原预算内触发新代码版本及完整复验。仅格式或位置不合法的已保存 Review 可以在同一版本重审。导出仍由同版本验收证据和封签决定。

已完整停止并保存回执的编码建议在原 JSON 格式错误时，可在原调用额度内改用带明确文件边界的文本格式。报告为本轮编码记录 `codeWireVersion: 2`。执行、回执核对与历史源码复核使用同一解码规则，逐字回执和精确可写路径校验继续适用。

本地执行边界与固定参考相同：Host/Origin/端口必须匹配当前本地服务，不接受外部模型端点、目录、源码、命令或客户端通过结论。项目/运行归属先核对。固定参考、测试提案、规划及真实研发共同阻止活动期间需求发布或删除；保存变更草稿仍可用。

基础路径`/api/projects/:projectId/runs/:runId/development-executions`：

| 方法/后缀 | 请求 | 行为 |
| --- | --- | --- |
| GET基础路径 | 无 | `capabilities` 返回当前模型与执行预算的 `contractRevision`，包括每角色 3 次请求和新尝试 60 分钟总时限。`executions` 保留每次实际执行时的冻结预算和状态。 |
| POST `/start` | `{proposalId,revision,contractRevision}`，逐任务执行可加 `executionRecipeId` | 当前联合HTTP+浏览器定义已认可才202创建新记录。SQLite保存本次配方与预算，再进入共同检查点/冻结定义并启动编码。 |
| POST `/:id/cancel` | `{}` | 请求停止；本地结束不证明远端终止。未知保持活动及预算预留。 |
| POST `/:id/pause` | `{}` | 仅当前控制器持有的真实任务图：暂停新批次派发，返回`pause_requested`；在途结果保存后才`paused`。旧执行器/整体编码不支持则409。 |
| POST `/:id/resume` | `{}` | 仅当前任务图`pause_requested/paused`，继续同版本就绪任务；不直接把失败检查标为通过。 |
| POST `/:id/repair` | `{contractRevision}`，可加 `repairNote`，适用时可加 `renewedDefinition:{proposalId,revision}` | 服务从自有私有账本定位正常停止候选，核对 Git、回执和全部历史阻塞后创建新执行。`repairNote` 是 1 至 2000 字符的可选诊断。若验收运行规则已更新，必须提交由同源规则续认并重新批准的定义身份。原代码范围、验收步骤和独立 Review 均由已确认版本决定。 |
| GET `/:id/download` | 无 | 当前版本全部验收、阻塞关闭且可信原始结论仍有效才返回源码ZIP；存储JSON或POST通过声明不能授权。 |
| GET `/:id/delivery-manifest` | 无 | 使用下载接口的同版本准入，读取 ZIP 内的文件清单并校验各文件 SHA-256，返回 `{filename, manifest}`。清单包含归档 SHA-256、逐文件信息与 `verifyCommand`。 |

`actions.canRepair/canCancel/canDownload`只表示当前后端能力。前端收费动作还需本次预算勾选；POST后通过GET核对新id及定义版本，不能先显示通过。JSON DTO不包含工作区、回执路径、配置凭据或数据库。

有可用的逐任务联合清单时，GET 的 `capabilities.executionRecipes` 返回可选 `{id,maxConcurrency}`，并给出 `defaultExecutionRecipeId`。当前内置 `sequential`（1 项）和 `parallel`（2 项），默认沿用可用上限。未知配方返回 400 `invalid_execution_recipe`。整体执行或预算不覆盖所选配方时返回 409 `execution_recipe_unavailable`。新逐任务记录的 `budget.executionRecipeId` 与 `budget.maxConcurrency` 由服务器冻结。旧调用可省略配方，旧记录可缺少配方编号。客户端只传编号。

同版本交付恢复（当前实现仍在独立验收）：真实原始对象完整通过后，accepted行、私有HMAC封存及本次预算结算在同一SQLite事务保存。重启后的GET列表/下载可以在共同检查点惰性核对当前审批、代码/Git/原始回执/全部策略，再发行仅用于历史交付的私有许可；原任务品牌不重造、不新增模型调用或扣减预算。DTO `checkpoint:{sealed,restored,message}`区分；网页标明恢复历史资格，没有刚重跑测试。校核期间状态`restoring_delivery`持久占用项目槽，未知停止保留待协调；本会话失败不随轮询无变化重复Git。并发下载遇正在恢复可409，待列表核对后再试。

普通旧JSON、无封存历史、签名/完整行归属变化、当前来源/策略或代码不一致、私有凭据不可用均不授权下载，也不事后补签旧记录。密钥在执行私有根目录、候选工作区外，不进API/模型/源码包；丢失时不自动重新生成并追认旧记录。可信主机/程序/私有数据库属于基础边界，不承诺防同账户管理员同时复制密钥与整库、整套私有备份回滚。当前只恢复已结束的同版本交付，外部Worker续跑仍待实现。

规划研发的 Review 每份结果最多报告 20 项新意见，完整逐项复验至多 72 项历史阻塞。缺失、重复或额外的历史编号仍拒绝，超过上限后保留全部意见并停止。固定参考执行沿用其单独的历史上限。

无逐任务分组的定义继续整体按确认计划编码。开发任务图的模拟状态保持原义，不因真实路径新增而改造历史模拟结论。独立HTTP/浏览器定义的结构覆盖不证明业务充分。CLI `planned:verify` 重新诊断包内的定义。加 `--inspect` 核对归档和版本，并读取启动说明存在性、源码路径及包内验收摘要。演进包额外核对历史迁移摘要与原快照引用。默认复验演进包返回 `evolution_dataset_required`，原业务快照由平台在受控授权后提供。加 `--cold-start` 的结果标注空库诊断。所有模式均 `taskAccepted: false`，历史 Review 继续归属原执行。

### 真实任务图候选（集成验收中）

联合提案可附`taskScopes:[{taskId,httpStepIds,browserStepIds}]`。必须精确匹配全部当前确认任务，各任务有明确非空writePaths，直接选择的HTTP请求与浏览器断言分别覆盖自己的REQ；HTTP依赖及浏览器同会话前序保留。完整任务集合及分组均参与父审批哈希，编码后不可变；可信派生绑定父清单、taskId和taskDefinitionHash。部分清单不能交付或封存整项目。确认定义仍不等于执行测试。

当前支持 2 至 20 项、单一基础任务及依赖全部前项的唯一末项，最多2个独立任务并行，各自Git克隆/认领/租约/原始回执。全部同批门禁和来源核对后，可信控制器实际Git合并，才事务完成并释放下游；末项重新运行完整父清单及Review。一个私有任务库只有一个控制器写入；批量完成是无await的连续事务，不声明跨外部Worker的批量原子提交。在途Worker重启续跑及完整代码/数据需求变更另行验收。

存在分组的批准定义时，GET预算新增`taskLimit/maxConcurrency/attemptModelCalls`，新预算按任务数为每项分别分配相同的编码与 Review 调用上限。2 至 8 项各 3 次，9 至 12 项各 2 次，13 至 20 项各 1 次。初次冻结按当前可用定义的最大任务数预留，每次全图不超过 48 次调用。每次启动按当时确认的计划和报价冻结，历史执行的预算与用量保留。超范围定义无法启动。`supportedProposalIds`指出可启动项。全图所有已发送模型调用计入用量，包括同批其它任务失败后的已用/未知，不能只结算最终任务。交付时每份必须核对的候选保留 60 秒来源核对时限，全图核对预算按证据数量计算并受现有总时限约束。未派发确认0，已派发无完整回执保持未知。

执行DTO保持`kind:planned_web`，新增`executionMode:task_dag`及真实`tasks`、`maxConcurrentTasks`、`actions.canPause/canResume`。任务详情提供依赖、尝试/基础/候选提交、阶段、差异、独立检查及用量，不含私有目录/租约令牌/回执正文。客户端只依据GET核对状态。最终已验收包额外包含经封存绑定的`delivery/task-execution.json`和全任务用量；归档重检始终不认可历史完成。任务图封签覆盖整个执行记录及最终原始结论，恢复仅发行最终历史交付许可，不将解析JSON重新授予任务品牌。

当前返工候选增加每任务只读 `history`（旧尝试/候选、检查、调用和未知用量），源码包的任务历史同样保留旧失败，不覆盖计费。完整集成的可信原始检查发现唯一上游负责者的阻塞时，最多一次退回该任务及其依赖下游；所有 open blocking 必须属于该负责者，多个或混合负责者保留完整意见并停止，不扩大文件权限。当前图、每逻辑任务的累计编码/Review次数和绝对截止时间不重置，新的预留只允许收紧到剩余额度。该行为不新增客户端指定 owner/path/issue/passed 的接口。以本轮固定组合独立验收为准，不能用接口说明代替通过证据。

共享文件的准确归属与集成自有问题同时出现时，当前 Worker 结算原审查后把返工留给控制器。控制器核实签名、证据和冻结范围后派发单个明确的上游问题，后续集成复查原阻塞。新版本 ZIP 的 `delivery/verification.json` 记录受控启动命令、进程实际就绪输出、固定候选与逐项 HTTP 和 Edge 实测结果。应用文档可以直接引用这个固定路径。

完整集成自检若仅有一个业务 GET 的数值断言失败，控制器可利用已固定候选的 HTTP 200 与实际断言失败记录核对上游归属。它要求工程路由、断言和唯一祖先任务共享需求，使用锁定版本的 Acorn 对候选源码做有界静态解析，沿路由、JSON 响应及字段计算定位专属实现文件，并与该任务已验收候选的文件内容比对。满足条件后记录原断言、文件指纹与原候选提交，按原预算重开该任务及其依赖下游。新的候选重新完成独立测试与 Review。已有 HTTP 报告只记录是否匹配期望数值，实际响应的类型和值需另行核对。

研发入场在预留模型次数前检查已安装的浏览器运行依赖。缺少兼容依赖时返回 409 `browser_dependency_unavailable`，提示按锁文件运行 `npm ci`。启动与验收仍另行核对真实浏览器及进程停止。

`costEstimate` 按本次开发冻结的编码和审查角色报价估算。无报价、缺失有效回执或有多币种时，给出可核对的分币种小计，总额使用 `known:false,amount:null,currency:null`。实际 `totalModelCalls` 与 token 用量另行显示。未知 token 保留 null，不补零。任务 `error/errorCode` 为安全提示，网页以文本显示。

## 工作区展示与通知

四个前端工作面复用原规划、任务、需求变更和执行接口，不新增后端端点或可信成功状态。工作面、document-v1整页滚动位置和未保存输入只在当前标签会话保存，不授予审批或执行权限；旧面板相对滚动坐标不复用，原草稿不迁移或删除。

「需求与功能」用当前输入、草稿、待应用和已生效四步定位正文、差异和版本记录。「代码与验收」的四个交付步骤继续读取规划、清单和开发记录。逐任务画布使用开发执行 DTO 的 `tasks` 和 `dependsOn`，验收矩阵按任务、尝试及候选提交展示已记录证据。接口没有提供的历史检查保留为未提供，同版交付仍以原先的后端许可为准。

需求变更面板可选`onReady({projectId})`布局回调，仅在当前项目、当前有效读取完成最终渲染后触发。工作区据此恢复整页阅读位置，避免初始化提示移除带偏坐标；迟到读取不触发，回调不改变需求状态或后端权限。

执行及模拟前端模块可选`onFailure({id,message,context:{projectId,runId}})`，仅从当前有效响应的真实失败状态派生、按记录与尝试去重。回调异常不改变后端状态；迟到响应与ABA切换仍须被各模块拒绝。模拟`onActionSuccess`仅表示操作请求被接受，不代表任务完成或验收。统一通知按项目/运行归属清理，定位按钮只改变工作面和阅读位置，不启动模型或执行恢复动作。

## 问答确认来源

控制器从已保存clarificationHistory派生C-轮次-问题序号来源。明确“都要/全部需要”等全选回答只授权对应列举选项；单一、无备选项的明确肯定可授权对应事项。否定不授权问题引用；含糊/多问句确认标记unresolved，并在规格中保留需进一步回答的问题。来源同时保留原问题、原回答、decision及quotes，不授予执行或审批权限。

规格请求可信options新增confirmedSources（有界文本数组，每项为带编号的来源JSON文本），不从HTTP接收该参数；与document一起作为模型输入数据。引用白名单由原文、回答及派生的confirmed选项组成，回执复核和人工修订相同。原planningSourceText不变，既有inputRevision仍能核对原问答；新规格clarificationSources/version=confirmed-qa-v1及需求sourceRefs保存来源，参与specRevision。客户端不能伪造来源记录或引用编号。已有失败仍走hash绑定私有回执免费重新校验，不新增调用或改写旧失败，恢复后仍需人工确认。


## 平台默认方案与项目删除

用户2026-11-16明确选择当前只使用平台统一Web方案。新版workflowVersion=2的本地规则、模型规格、修订和免费响应恢复，均由控制器设置stack={frontend:"HTML/CSS/JS",backend:"Node.js",storage:"SQLite"}及platformDefaults/web-v1，参与specRevision。模型技术栈缺失或客户端技术配置不能覆盖默认值；旧适配器默认行为与v1记录不补造新方案。纯粹技术选型问题不要求用户回答，审计、加密、数据保存及未知问题保留。页面和spec.md明确Web交付边界，不声称原生Windows安装包已实现。

`GET /api/health`增加platformDefaults说明和stack。规格确认前本地inspectEngineeringContext预检，失败返回具体字段/配置提示，不创建工程请求或新工程尝试。

运行action增加`{action:"use_platform_defaults",revision,spec?,answers?}`：仅当前来源、规格阶段成功且处于awaiting_spec/awaiting_review/failed的新版运行可用，无其他活动运行、在途模型/阶段或活动模拟；可一并保存当前业务修订/回答。免费产生新规格版本，保留旧规格/审批/失败和用量，清除旧审批及下游计划，回到awaiting_spec。需再次确认规格后才发起工程请求，不能靠更换方案自动继承审批。

`DELETE /api/projects/:id`需要本机请求及JSON `{confirmationName:"项目当前名称"}`。规划、模拟及固定执行服务共同检查点确认无实际在途工作；仍为running的规划、编码、预览、下载/停止/进程待核对等均409。返回`{deleted:true,projectId,runIds}`。名称不匹配409、重复删除404；失败不从内存隐藏项目。浏览器先确认项目名称，成功后切换到剩余项目或空工作台。

删除使用现有JSON的deletedAt标记保留完整本机恢复记录，不物理清理需求、回执、SQLite或源码；list/get及重启加载隐藏该项目，所有后续项目API失去入口，旧保存和旧输入发布不能将它复活。删除先阻止新保存，等已有队列，再以原子替换发布标记；写入失败保留原项目。单机存储事实不等于跨服务事务或完整账户级数据清除。用户项目未作为破坏性测试数据。


## 规格失败说明与保存响应重新校验

失败的model规格GET（项目详情和单运行）可附加派生的`specificationFailure`：固定reason/label/message、可选requirementIndex/requirementTitle/field/detail、remaining、canRetry/canRevalidate、attemptId、nextStep及supplement。`repairable`表示当前失败可能由需求信息不足或规格条目无法追溯引起；`supplement.fields`给出固定字段（目标、使用者、首版范围、不包含、验收标准、依据说明、其他说明）及问题，`saved`来自最近保存的补充草稿或已提交的补充轮次，`canRetry`表示是否还有冻结预算。`detail`只来自控制器自己的校验说明；模型原始响应、私有路径和异常正文仍不公开。历史invalid_model_response可读取同源回执离线诊断，原历史不改写。

`{action:"revalidate_spec",attemptId}`仅支持当前输入、正常settled且saved的最后一次invalid_model_response失败回执。路径由服务器派生，验证文件类型/真实路径/链接、字节数及SHA256、sourceRevision与inputRevision；解析使用当前引用白名单，不调用模型、不增加预算。最终发布再次核对项目/运行/输入/规格和回执版本；保存失败撤回。新规格待确认，原调用失败及用量原样保留；单独追加specificationRevalidations，记录响应摘要、输入和新规格版本。重复、过期、其他活动运行、待核对请求、篡改/缺失回执均拒绝，不授予审批或执行许可。

引用允许逐字命中原文或用户回答。平台自己的上下文中若包含`答复：Windows`或完整问题加答复，可仅去除实际存在于合成输入的包装，再校验剩余答复是否逐字来自白名单；规格保存为规范化引用。纯模型问题和不存在于合成输入的伪造包装仍拒绝。

规格预算耗尽时，retry在操作入口返回409，不重新派发、不追加模型尝试；页面禁用重试并解释保留回答及免费重新校验（若可用）。真实引用错误、无效JSON等通过固定错误分类显示，不透传模型正文或未知异常。

### 补充规格信息并重新整理

新增运行action `{action:"supplement_spec",revision,answers,retry:false}`。仅新版model运行、规格阶段失败、无其他活动运行/阶段或在途规格请求时可用；revision必须是当前`sourceRevision`。answers只接受当前失败`supplement.fields`列出的字段，每项最多4000字符，至少一项非空；未知字段、空答复、超长或非文本拒绝。`retry:false`只把补充内容保存为`specificationRepair`草稿，不调用模型、不改状态、不增加预算，供页面刷新后继续编辑。`retry:true`先校验仍有冻结规格调用预算，再把补充内容作为`kind:"spec_repair"`的问答轮次写入`clarificationHistory`，清除草稿、重置规格及下游阶段并重新调度；新模型输入为原需求快照加已保存回答，原sourceSnapshot/sourceRevision不变，`inputRevision`变化。补充问题使用固定问题文本，不是用户需求原文；模型只能在用户答复正文或原文中逐字引用。新规格仍需人工确认，不自动审批或生成计划。预算耗尽时只能保存草稿；补充草稿在直接`retry`规格阶段时也会先提交，避免保存内容被忽略。

## 模糊需求澄清

新版model规格响应允许requirements为空且questions非空，解析器生成`spec.clarificationRequired:true`。Run仍使用`awaiting_spec`，页面显示“等待补充需求”，不发布规格审批、不生成下游计划；缺少问题、非法JSON、引用或结构错误仍拒绝。普通规格和旧版记录沿用原有确认契约。

沿用运行action接口，新增`{action:"clarify_spec",revision,answers:{"Q-001":"…"}}`：仅当前新版model澄清停点可用，全部问题须有非空答复。动作先保存回答与历史，再调度规格阶段；重复/过期/在途/已换需求/预算耗尽返回错误，不新增调用。`revise_spec`可单独保存回答，不调用模型。澄清与重试共享冻结的specificationBudget，不额外增加次数。

`clarificationHistory`保留问题编号、问题、答复、原规格revision和时间；模型输入为不可变sourceSnapshot正文加已保存回答，补充数据没有执行授权。新调用以inputRevision绑定合成输入，同时保留原sourceRevision。新规格的sourceClarifications由服务端历史派生并参与specRevision，原文引用可来自原文或补充回答；客户端不能通过修订覆盖该来源。原requirements.md不变，spec.md和plan.json保留补充信息。重新生成后仍需显式确认规格、确认计划。新调用失败保留回答与回执，可在原预算内重试；重启按已有中断规则处理，不自动调用模型。无需迁移旧数据，原失败记录不改写成功。


## 开发任务模拟编排

新增接口前缀：`/api/projects/:projectId/runs/:planningId/simulations`。它与规划运行`/runs/:id`和固定参考源码`/executions`独立。仅本机请求可读写；旧需求/未确认/未完成规划导出/非法图/未解决写入冲突不能启动。每项目一个活动模拟运行，活动期间拒绝规划修订和需求发布；已结束或中断记录保留原版本。

| 方法和后缀 | 返回或作用 |
| --- | --- |
| GET 前缀 | `{runs, canStart, reason}`，仅已保存的模拟快照及启动阻止原因 |
| POST 前缀 | 202 `{simulation}`；参数见下方 |
| POST `/:simulationId/action` | `{simulation}`，暂停、继续、失败重试或人工确认 |
| GET `/:simulationId/download` | JSON下载，外层`kind:simulation, realAcceptance:false`及完整模拟记录 |

启动JSON：`{planRevision, concurrency:2, durationMs:1200, failOnceIds:[], confirmationIds:[]}`。除planRevision外可省略；并发1至8，模拟时长0至10000毫秒；选项ID必须属于当前计划。首次失败选项只影响指定任务第一次尝试。任务定义的`requiresConfirmation:true`或confirmationIds指定的任务在结果产生后等待人工确认；这是该次模拟运行的选项，不修改计划定义或真实验收许可。未知字段和未知ID拒绝，不接受前端传入完成状态。

操作JSON：`{action:pause}`、`{action:resume}`、`{action:retry,taskId}`、`{action:confirm,taskId,attempt,reason}`（示意值为字符串）。confirm要求当前待确认任务的成功模拟尝试编号和1至5000字符的非空依据；保存时间、依据、尝试及计划版本。失败/阻塞任务、过期/重复确认、complete等普通完成操作均拒绝。暂停在派发边界生效，在途任务可结束；重试只重跑失败任务，成功分支和失败历史保留。

记录包含项目/规划ID、sourceRevision/sourceGeneration、specRevision、planRevision/planVersion、冻结spec和任务definition、并发/模拟选项、事件及时间。每任务保存status、reason、requiresConfirmation、attempts和history。

| 任务status | 页面含义 |
| --- | --- |
| pending | 待开始，等待依赖 |
| ready | 就绪，等待并发槽 |
| running | 后端模拟执行中 |
| awaiting_confirmation | 结果已产生，待人工确认 |
| completed | 模拟完成，非真实验收 |
| failed | 失败，可按版本重试 |
| blocked | 前置失败或阻塞，不允许人工强制完成 |

运行status另有paused和interrupted。重启后活动运行显式中断；在途尝试保存interrupted，任务转failed，未派发任务重新计算依赖。待确认结果仍可人工确认，但继续派发需人工resume；中断失败任务也可retry。默认不自动重跑。每次新计划启动创建全新任务状态，旧记录可读及导出，旧版本操作返回409。

执行器接口：`execute({task,attempt,failOnce,durationMs,signal}) → Promise<{outcome:'completed'|'failed',summary}>`。本轮仅SimulatedExecutor，不执行代码/命令或业务测试；替换接口不自动获得真实验收能力。状态在调度服务中更新，先保存后派发；保存失败停止该项目新派发并返回503，需重启核对。没有多Worker、事务数据库迁移或团队身份认证。所有模拟记录均标记`kind:simulation`、`realAcceptance:false`，不创建真实执行行、不放开预览/源码下载。

本项目为需求规划与固定参考Web研发工具，单用户本地运行。后端默认监听127.0.0.1:4317，提供静态前端与JSON API。要求Node.js 22.21或以上，以锁定的playwright-core和系统Edge完成独立浏览器检查。

## 数据结构

- Project: `{ id, name, source: { filename, content }, createdAt, updatedAt, runs: Run[] }`
- Run: `{ id, projectId, mode: 'local'|'model', status: 'running'|'paused'|'awaiting_review'|'succeeded'|'failed', createdAt, updatedAt, stages: Stage[], spec: object|null, tasks: DevTask[], artifacts: Artifact[], events: Event[], review: object|null }`
- Stage: `{ id, title, dependsOn: string[], status: 'pending'|'running'|'succeeded'|'failed'|'blocked', attempt: number, startedAt: string|null, finishedAt: string|null, error: string|null }`
- Artifact: `{ name, title, stageId, content, createdAt }`，name 为 spec.md、architecture.md、task.md、review.md、handoff.md 或 plan.json。
- Event: `{ sequence, time, stageId: string|null, level: 'info'|'success'|'error', message }`
- DevTask: `{ id, title, description, category, dependsOn: string[], acceptance: string[], suggestedFiles: string[], requirementIds: string[] }`
- Spec: `{ title, summary, goals: string[], roles: string[], acceptanceScenarios: string[], requirements: [{id,title,description,acceptance:string[],sourceQuote,kind}], constraints:string[], assumptions:string[], questions:string[], stack:{frontend,backend,storage}, sourceMode }`

工作流阶段固定为 intake → spec → [architecture, tasks] → review → export。review 成功后进入 awaiting_review；用户确认后才运行 export。开发任务 DAG 是 tasks 阶段生成的业务产物，与工作流阶段区分展示。

新版运行`workflowVersion:2`在spec成功后增加`awaiting_spec`停点：当前规格确认前不执行architecture/tasks。review成功后的`awaiting_review`表示当前计划等待确认。阶段图仍为六阶段，确认是带版本的门禁。新版Run另有sourceSnapshot/sourceRevision、specRevision/specVersion、planRevision/planVersion、specQuestions、approvals、revisionHistory和decisions。

sourceSnapshot为本次运行不可变原文，导出requirements.md也使用该快照。内容revision采用按键排序的SHA256；问题答复位于spec.clarifications并参与规格标识。所有待确认问题先保守视为blocking，逐项非空回答并保存修订后才可确认。每类修订最多20版，历史仅追加已替换版本的完整快照，当前版本仍在Run本体。

执行服务默认通过ProjectStore.getPersistedRun读取最后成功发布至文件的深复制快照，不能使用尚在保存中的内存审批；写入失败不更新该快照。实时规划GET仍展示当前运行过程。此单控制器文件发布边界不是事务数据库或跨存储事务。

规划决定在同一项目内互斥，先等已进入驱动的停点保存完成再修改审批；其他运行的操作及新建不能保存该待决审批。retry/resume也不能越过同项目其他活动规划。失败回滚后保持原持久化批准状态，仍以当前版本门禁决定是否执行。

## 接口

- GET `/api/health` 返回模型名称、配置状态、支持格式与 `modelPlanning`。规格和工程默认 `MaxCalls:null`、对应 `CallLimit:false`，并提供单次时限及工程每轮时限。
- GET `/api/projects` → `{projects:[{id,name,createdAt,updatedAt,filename,lastRunStatus,runCount}]}`
- POST `/api/projects`，JSON `{name?,filename,content? ,fileBase64?}` → 201 `{project}`。文本使用 content，DOCX 使用 fileBase64。
- GET `/api/projects/:pid` → `{project}`
- POST `/api/projects/:pid/runs`，JSON `{mode:'local'|'model',failOnceStage?:'tasks'|'architecture'|'review',expectedSourceRevision?,expectedSourceGeneration?}` → 201 `{run}`，后台异步启动。单个项目同一时间只允许一个活动运行；可选预期需求双版本成对提供，格式错误400、过期409且不创建运行或调用模型，详见同项目需求输入版本。
- GET `/api/projects/:pid/runs/:rid` → `{run}`
- POST `/api/projects/:pid/runs/:rid/action`，JSON `{action:'pause'|'resume'|'retry'|'approve',stageId?,feedback?}` → `{run}`。暂停为阶段边界暂停，运行中任务完成后不启动后继；失败运行结束后重试 failed 节点，保留成功分支。approve 仅在 awaiting_review 接受，可附审阅意见。
- GET `/api/projects/:pid/runs/:rid/artifacts/:name` → 文本文件，`?download=1` 添加下载头。
- GET `/api/projects/:pid/runs/:rid/download` → 成功运行的 ZIP 文档包。

错误统一 `{error:'面向用户的原因'}`。用户输入错误为 400，未找到为 404，状态冲突为 409，服务错误为 500。请求 JSON 上限 6 MB，DOCX 文件上限 3 MB，解析后文本上限 100000 字符。

### 新版规划确认动作

仍使用同一action路由，所有动作服务端串行校验；过期/缺少revision、重复批准、在途阶段及无效状态返回409。`feedback`可选，驳回时必填。旧`approve`仅允许无workflowVersion的v1记录导出，新版必须两次确认。

- `approve_spec {revision,feedback?}`：仅awaiting_spec，当前全部阻塞问题已答且本版未被驳回。确认后才开始架构/任务。
- `revise_spec {revision,spec?,answers?:{问题id:答复},feedback?}`：可在两个等待停点修改；校验规格结构及原文引用，回答按服务端问题重建，不信任客户端clarifications。必须有实际内容变化；新版本清除两审批与当前下游结果并回awaiting_spec，历史保留。
- `reject_spec {revision,feedback}`：记录理由，本版不可再批准；须保存新修订。
- `approve_plan {revision,specRevision,feedback?}`：仅awaiting_review，规格确认有效、当前计划及结构检查一致后导出。
- `revise_plan {revision,tasks,feedback?,dependencyExecution?,executionMode?,confirmWritePaths?}` 保存并重新检查当前开发计划。多任务工程计划可传 `executionMode:"overall"` 选择整项目联合执行，或传 `executionMode:"dependency"` 选择逐任务执行。工程任务的精确可写范围变更须显式传 `confirmWritePaths:true`，仍受相对路径、保留空间及并行写入冲突检查约束。执行方式或可写范围变更计入新 `planRevision`，须重新确认计划和同版清单。旧客户端的 `dependencyExecution:true` 仍有效，与 `executionMode` 分开使用。逐任务版本要求 2 至 20 项任务、一项含 `src/app.mjs` 的基础入口、一个承接所有路径的最终集成任务、每项明确 `writePaths` 和已知需求。并行任务的写入路径须独立。
- `reject_plan {revision,feedback}`：记录理由并阻止批准同版，须实际修订后再确认。

approvals为`{spec:null|{revision,at,feedback},plan:null|{revision,specRevision,at,feedback}}`。specQuestions为`[{id,question,answer,blocking:true}]`；decisions记录`{action,revision,specRevision,at,feedback,newRevision?}`。revisionHistory.spec/plan为已替换版本`{version,revision,specRevision,at,spec,specQuestions,tasks,artifacts,stages,review,approvals}`。确认和修订不会把文档完成升级为代码完成。

仍未答复的既有blocking问题不能通过删掉或替换questions解除，必须先答复并保存处理依据。页面计划审阅可返回规格编辑；保存新规格后旧确认失效，重新经过规格确认和规划。尚未保存的草稿不是已批准规格。

### 新版模型工程规划

新版model运行在规格确认后，由architecture/tasks共享一次工程模型请求，生成经校验的实体、角色/接口、页面选择器和任务。DevTask增加writePaths/inputs/outputs，suggestedFiles与writePaths保持一致；计划版本另外绑定完整engineeringPlan，人工改任务同步更新草案/hash及架构。原接口、实体、页面及全图可写文件集合不能通过任务编辑改变；规格回修后重新规划。local/v1仍使用旧规则，无engineeringPlan时旧计划hash公式保持不变。

工程规划默认不限调用次数，单次最多60秒，每轮自动修正最多10分钟。显式配置1–20时仍按有限预算执行；不限次数模式下手动重试或确认新规格开始新一轮工程时限。遇到传输、配置、凭据或取消等非结构错误，或连续出现相同校验说明时结束自动修正。`engineeringCalls` 记录预留尝试，`engineeringHistory` 公开状态、模型、用量、校验说明及回执摘要。私有回执保存在 `data/.private`。未知用量为 `null`，未确认停止的请求保留待核对状态。工程草案仍须计划确认。

模型常把路由参数写成OpenAPI风格的`{recordId}`、把纯文本选择器角色写成`text`；控制器在校验前把前者规范化为`:recordId`，把`text/image/textarea/select/dropdown/anchor/listbox`等常见别名映射到有效ARIA角色，并把规范化结果写回草案参与hash和文档渲染。路径仍必须是应用内相对路径，空段、点段、编码、重复参数和不安全字符继续拒绝。

模型草案未通过 `invalid_model_response` 时，控制器带上具体路由、页面、任务或文件的校验说明自动修正。每次尝试保存 `engineeringCalls` 和可核对的回执。自动修正沿用本轮时限；达到有限配置次数、发生非结构错误、遇到相同说明或页面停止时进入失败停点。

失败的architecture/tasks GET可附加`engineeringFailure`：固定code/attemptId、remaining、canRetry、canRevalidate、canUseLocal、message、可选detail及nextStep。`{action:"revalidate_engineering"}`仅用于新版model运行、规格已确认且architecture/tasks失败、无其他活动阶段/运行/规格请求；服务器按attempt从新到旧读取同当前specRevision/sourceRevision的私有工程回执，核对普通文件、字节数和SHA256，解析并重新执行当前结构校验。任一保存草案通过后发布其规范化engineeringPlan；只追加engineeringRevalidations（attemptId、hash、policyHash、时间），不改写原失败、用量或engineeringCalls，不调用模型。新草案不能引入规格外实体/接口/页面/可写文件；不授予计划确认或执行许可。若所有保存草案仍不符合规则，409返回当前校验说明；JSON、回执、运行版本或活动状态不匹配均拒绝。公开接口不返回私有回执正文、路径或异常。

`{action:"use_local_engineering"}`是显式兜底：仅新版model运行、规格已确认、architecture/tasks失败且没有engineeringPlan时可用。它不调用模型，写入`engineeringFallback{version,specRevision,at,reason}`，清除engineeringPlan，重置architecture/tasks/review/export并由本地确定性规则生成架构、任务和检查；任务仍须人工计划确认。架构/task文档和plan.json明确标注`本地规则生成`/`engineeringFallback`，不是模型工程草案，不授予执行许可。规格修订会清除该兜底，使新规格回到模型工程规划；预算耗尽仍可使用本地兜底。自动修正与本地兜底都不静默把模型失败当成成功。

## 内部规划函数

`lib/planner.mjs` 导出：

- `analyzeRequirements(sourceText, projectName)` → Spec（同步、本地模式）
- `analyzeWithModel(sourceText, projectName, options?)` → Promise<Spec>（模型模式）
- `generateTasks(spec)` → DevTask[]
- `renderSpec(spec)` → Markdown
- `renderArchitecture(spec)` → Markdown
- `renderTasks(spec,tasks)` → Markdown
- `reviewPlan(spec,tasks)` → `{passed:boolean,issues:string[],coverage:[{requirementId,taskIds:string[]}],summary:string}`
- `renderReview(review)` → Markdown
- `renderHandoff(spec,tasks,review,feedback='')` → Markdown
- `validateTaskGraph(tasks)` → void（非法依赖或环时抛 Error）
- `getModelConfig()` → `{configured,model,baseUrl}`（不返回密钥）

`analyzeWithModel`的可信options可含config/fetchImpl/signal/timeoutMs/onReceipt，不从HTTP注入函数或配置。保留裸JSON及JSON代码围栏的正常stop响应和原文引用校验；仅stop可接收，未知结束状态拒绝。请求最多768KiB、实际响应流1MiB、正文512KiB，总截止覆盖连接、读取和可选回执。已知配置凭据进入输入会拒发，正文回显先遮蔽再拒绝；错误不透传底层正文或路径。可选四字段私有回执不改变Spec返回结构；当前编排器尚未使用该hook记录规格用量，不据此宣称统一预算或完整停止已接通。

## 状态和持久化

### 规格模型预算与回执

`GET /api/health` 的 `modelPlanning` 含 `specificationMaxCalls`、`specificationCallLimit`、`specificationTimeoutMs` 与对应工程策略。不限次数用 `null` 表示，规格单次默认90秒。可信服务构造选项可显式设置有限策略，网页根据健康响应显示调用策略。

旧运行启动后按当前不限次数策略继续，历史调用、回执及用量保留。显式有限策略与已保存有限预算同时存在时取较小值。规格尝试继续按预留计数；`specificationHistory` 保存版本、状态、时间、结束原因和回执摘要。未知 token 为 `null`。

### 查看问题与自然语言回答

当前模型运行的澄清停点、规划失败或确定的审阅输入错误可在 `GET` 运行响应中提供 `planningIssue`。其中 `id` 绑定当前问题、规格、计划和输入版本。`qa` 为当前轮的 `{id, question}` 数组，需补答的原题包含 `previousAnswer`。`answers` 为已存逐题草稿。引用失败且能验证同一尝试的回执时，`draftRequirement` 仅返回出错条目的 `index`、`title`、`description`、`sourceQuote`，均标为未确认草案。

- `{action:"explain_planning_issue",issueId,automatic:true}` 在 `autoExplain:true` 时调用配置的模型，返回简洁解释和最多二十个问题。已有规格问题或说明时直接复用。用量和私有回执记录在 `planningIssueHistory` 中，在途或未核对的请求会暂停后续派发。省略 `automatic` 可重试已结束的生成失败。
- `{action:"answer_planning_issue",issueId,answers:{"Q-001":"答复"},continue:false}` 保存逐题草稿，每题最多4000字符。`continue:true` 保存完整一轮并重新整理同一运行，清除失效审批。下一轮仅保留这轮仍待明确的原题。重复提交仍含糊的补答会返回400并保留输入，且不请求模型。旧客户端仍可通过 `answer` 提交单文本回答。
- `canRebuild:true` 的旧运行可用 `answers:{},continue:true` 重新整理，无需填写已过时的问题。引用失败用现有 `retry` 动作重跑规格。原输入和历轮答复保留，重整后仍须人工确认规格。

规格适配器取得受控signal/timeoutMs/onReceipt。正常stop、私有回执持久化、与返回规格按现有解析规则等价、当前source/run和最后保存都确认后才能发布规格；保存失败恢复原规格与文档，不发布审批。完整回执仅保存在私有目录，API 的失败诊断最多提供当前出错条目的有限摘录。导出plan.json不携带调用历史或私有路径。失败回执也可保留已知用量，安全回执缺失时保持未知。

本地适配器Promise结束不表示远端模型服务已确认停止。不合作provider或回执写入被标记unconfirmed，超时/关闭可有界结束阶段；同控制器真实在途任务settle前，项目检查点、新建和重试均拒绝。重启保留中断及未知历史，不自动重跑或声称远端已停。这不代表跨阶段共享费用预算或可靠外部Worker恢复。

### 同项目需求输入版本

基础路径`/api/projects/:pid/changes`要求本机回环、匹配监听端口的Host及同源变更请求。源文件、规划绑定和应用权限均由服务读取；客户端不能传工作区、执行报告、回调或审批状态。

- GET基础路径：`{current:{revision,generation,source},versions,changes,capabilities:{canApply,reason?}}`。旧项目视为第0代；读取异步变更列表后再读取当前已发布输入。canApply表示已配置双服务检查点，具体是否空闲仍由应用时检查，不保证立即可用。
- POST基础路径精确接受`{baseRevision,source:{filename,content},reason,kind,requestKey}`，返回201`{change}`。请求只保存待应用记录，不修改当前需求、不启动模型或新run。同一requestKey与正文幂等，改变正文复用键返回409。每项目最多20请求、最多20输入版本（含第0代）。
- POST`/parse`精确接受`{filename,content}`或`{filename,fileBase64}`，返回200`{source}`。使用与新建项目相同的MD/TXT/标准DOCX正文解析；只返回候选文本，不保存请求或应用新版本。
- POST`/:changeId/apply`精确接受`{baseRevision,generation}`，返回200`{change}`。规划项目检查点包裹执行服务项目检查点，核对所有run的活动、未知停止、预览及在途动作后，才发布新输入。检查点忙返回409并保留pending；协调能力缺失也只允许保存，不发布。

Change含`id/projectId/status/baseRevision/generation/sourceRevision/source/reason/kind/draft/appliedDraft/appliedGeneration`及时间与错误字段。状态为pending、applying、applied或apply_interrupted；503不意味着应用未发生，不能自动重放。差异与影响是结构化原文比较及conservative_all保守失效：新审批必须重新取得，旧测试不可复用，代码复用尚未判定；requiresMigrationReview仅表示需要迁移审查，未执行数据库迁移。

项目JSON保存currentSourceRevision/sourceGeneration/sourceVersions/appliedChangeId，作为输入发布的权威事实；变化请求另存`data/source-changes/changes.sqlite`。应用依次写入SQLite意图、发布完整JSON、确认SQLite。重启只依据完全匹配的JSON代次/hash/changeId核对结果，不自动重演发布。这是可核对的单控制器协议，不能称为跨存储事务。

应用后历史run保留原sourceSnapshot与审批，标记sourceSuperseded并拒绝继续、修改和确认；新run绑定新sourceGeneration与sourceRevision，重新生成和确认规格/计划。旧源执行的完成权限、复试/复验、预览和下载同时失效；实际停止操作仍允许。旧版本归档文档可作为历史下载，不能当作新需求已交付。

创建新run时可省略或传`inheritFromRunId`。省略时，若项目有多代输入且上一代存在带已回答问题/答复的运行，自动继承该运行；显式编号必须是本项目、上一输入版本的运行，未知或非上一版返回404/409。控制器把先前`specQuestions`答复和`clarificationHistory`答复去重后写成`kind:"inherited"`轮次，附带`inheritedFrom{runId,sourceRevision,specRevision,at,answerCount}`；这些回答参与新run的模型输入、引用白名单和规格来源，但不携带旧审批、任务、计划或验收。若新规格重复同一问题文本，`prepareSpec`会预填继承答案并标记`inherited`，同时更新`spec.clarifications`和`specRevision`；模板措辞不同的问题仍按新问题处理。新版正文优先，冲突须用户修改。`plan.json`包含`inheritedFrom`。旧`sourceSuperseded`运行仍只读。此机制只复用用户已提供的答案，不代表旧规格/代码可复用，保守影响分析不变。

网页保存草稿与幂等键；应用必须由后端GET确认同change、当前revision和代次后才显示完成。页面观察到其他请求应用新输入时，重新读取项目及历史run权限。需求正文、差异与模型文本只作为文本展示。

网页“新增功能”表单将名称、说明和验收条件追加到本地需求草稿，复用上述创建变更与应用接口，不新增直接执行模型的端点。步骤、应用和“重新规划”入口绑定本次所选变更与完整草稿，未保存功能及其他历史记录不能替代本次确认。后端确认当前版本后，用户点击“重新规划”才通过已有创建run接口启动；前端再次核对项目、sourceRevision与generation，规划仍执行原预算和双确认。任务图编辑同样沿用`revise_plan`，本地差异预览不授予保存或执行权限。

`revise_plan` 同时接受当前 `awaiting_review` 计划和已确认的 `succeeded` 计划。后者保存前检查开发、验收定义、预览和在途状态，冲突返回409。保存成功后将原计划与审批存为历史，作废当前计划确认，重新执行覆盖与依赖检查。旧验收定义和执行结果仍绑定原计划，新计划另行确认。

启用 `dependencyExecution` 的当前工程计划只接受已确认且精确覆盖当前任务集的联合清单。缺少 `taskScopes` 或联合定义时，确认或启动会以 `dependency_execution_definition_required` 拒绝，须编辑或导入对应清单。启动沿用计划研发接口。运行 DTO 的 `tasks[].status` 只有 `completed` 可释放列出的直接后继，`verified` 表示独立验收已通过、仍待集成。最终任务用完整统一清单验证。共用文件与 Git 来源校验失败会停止派发。

创建run可选提交`expectedSourceRevision`（64位小写十六进制）和`expectedSourceGeneration`（非负安全整数），必须成对提供，缺失或非法返回400。控制器在项目准入互斥的同步区内比较当前需求双版本；任一不符返回409，尚未创建运行、保存或调用模型。同正文hash但generation已改变也拒绝。网页创建和重新规划均附带用户所见双版本，消除按钮核对与请求处理之间的发布竞争；旧API调用不传两字段时维持原兼容行为。

### 独立编码试验的内部接口

规划驱动执行的可信内部task资料包含`requirements:[{id,text}]`，text由当前确认规格的标题、正文和完整验收组合，与版本、任务和工程契约共同传给整体、逐任务及持久Worker编码与Review。该字段来自服务核对的持久规划，不接受客户端替换或扩大权限。历史异常finish只作为完整响应、确认停止、原始回执/用量及版本可核对的历史账；实际应用版本coding和当前候选Review仍必须stop。未知远端状态、缺失或不一致回执不因此获得交付资格。

本轮不新增 HTTP 路由，规划 Run、DevTask 和现有成功状态含义保持不变。命令入口为 `npm run execution:check -- --fixture|--model`。

`startTaskExecution({outputDir, provider, sandbox, reviewer?, reviewerKind?, providerKind?, signal?, maxCalls?, maxReviewCalls?, timeoutMs?, onEvent?})` 返回 `{id, cancel(), done}`，`done` 解析为持久化执行记录。该接口供平台可信代码调用，尚不接受网页上传任务或任意仓库。调用方不得把适配器注入接口直接暴露给客户端。

- 任务固定为 `library-borrow-v1`；模型只返回 `src/borrow.mjs` 的完整替换建议，不能设置命令、路径根、环境、验收和版本。
- 每次执行记录 taskId、attemptId、specRevision、planRevision、基础/候选提交、验证清单版本/用例及观察器哈希、平台源码标识/Node版本、每次候选检查、命令结果和用量。未知 token 数为 null。
- 状态为 preparing、checking_environment、generating、validating、awaiting_acceptance，以及终态 executed、accepted、failed、stopped、timed_out、reconciliation_required。accepted仅指固定任务的双结论门禁通过，不是完整软件交付。
- `cancel()` 幂等请求取消；候选进程是否停止依据适配器确认，无法确认时保持 reconciliation_required。
- 代码输出限制32KiB、各模型响应128KiB、进程输出64KiB；编码和Review各最多3次请求、总时长最多600秒。命令入口各默认2次、共180秒，单次候选执行最多15秒。调用按role/kind保存，共享总用量中任一实际请求无回执时为null；诊断调用不计入totalModelCalls。
- `execution.json` 与候选工作区在本地 output 中保留。进程意外中断后记录可能仍是运行状态，需要人工核对实际进程；本轮不提供后台恢复或多进程认领。

模型接口为 `createCodeModel({config?,fetchImpl?})` 返回的异步文件建议函数；沙箱接口为 `createWindowsSandbox({executable?,nodeExecutable?})` 的 `preflight` 和 `run`。生产入口预检失败关闭，不提供无保护执行选项。

### 同版本独立验收

命令入口默认启用双检查。`createReviewModel({config?,fetchImpl?})`返回独立Review函数，只接收`{task,files,previousIssues,signal}`，输出`{summary,issues,resolutions,model,usage}`；不传编码会话或测试结论。问题必须有blocking/advisory级别、当前文件行号及逐字代码证据；历史阻塞问题id必须逐项复验。响应无效不当作无问题。

`runCandidateAcceptance({rootDir,candidate,source,sandbox,reviewer,previousIssues?,assertCurrent,signal?,reviewKind?})`只供可信服务调用。`candidate`包含taskId、attemptId、specRevision、planRevision、candidateCommit、sourceHash；服务添加manifestHash、reviewPolicyHash、validationId并统一绑定两方记录。源码由执行器从Git对象读取并核对工作文件；测试与Review使用不同快照。固定测试入口不接受候选提供的命令、用例或passed标记。

门禁记录在`acceptance/validation-*/acceptance.json`；状态为checking、passed、diagnostic_passed、changes_requested、error、invalidated、cancelled、reconciliation_required。任何一方出错也等两方结束后再决定返工。passed须独立测试通过、Review完成且全部阻塞意见关闭；diagnostic_passed不能计为真实验收。检查前后核对原候选和两份快照，陈旧结果无效。每个新候选重新检查，不继承旧通过结果。

执行记录的versions[].acceptance保存完整结论及历史，acceptanceStatus保存最近门禁状态。`isTaskAccepted(record)`只接受当前候选、当前清单/Review规则、完整角色绑定且passed的记录；兼容self_check模式、诊断、旧版本和缺少结论均返回false。底层省略reviewer仅用于兼容自检，不开放任务完成状态。

### 现有规划记录

规格和原始需求在运行中冻结。再次运行创建新 run_id，重试保持同一运行且递增 attempt。输出归属当前运行；只有成功的阶段发布产物。服务重启时将中断运行转为 failed，用户可重试，无自动恢复承诺。配置 `.env` 在启动时读取，密钥只保存在服务端。

### 多文件Web执行、复验与源码交付

以下为可信内部组件及命令入口；网页固定参考执行路由见下一节，既有规划download继续是文档包。

- `startWebExecution({outputDir,binding,provider,reviewer,providerKind?,reviewerKind?,executable?,signal?,maxCalls?,maxReviewCalls?,timeoutMs?,onEvent?,assertCurrent?})`返回`{id,cancel,done,snapshot}`。任务固定为`library-web-v1`，调用方提供project/run/task及spec/plan版本；候选增加attempt、Git提交、sourceHash、HTTP/browser清单与Review策略哈希。CLI为`npm run web:check -- --model`，默认编码/Review各3次、共600秒。
- 允许最多60个、单文件128KiB、合计2MiB的文本源码文件，仅开放`src/public/migrations/tests/docs`及根README。package、lock、server、runtime和平台入口由控制器保护。模型不提交Shell命令、环境或验收结论。应用仅导出受保护worker约定的`createApp/handle`；候选仅在MXC内运行，不在宿主导入。
- 新候选先完成18项HTTP/SQLite自检，再并行运行全新独立HTTP/SQLite、21项Edge和Review。每次修复形成新Git提交并重检。`isWebTaskAccepted`统一检查当前身份、完整清单、数据库观察、正常进程停止和Review阻塞；fixture/diagnostic不能通过真实验收。
- 编码和Review适配器支持私有`onReceipt({model,finishReason,usage,content})`。回执在结构检查前保存并有大小限制；异常结束、凭据回显、存储失败不升级为有效建议。仅纯格式错误允许在原次数预算内纠正一次；未知用量保持null。Review接收平台生成的逐行编号，返回行号及逐字证据必须一致。
- `inspectWebRecheckSource({executionRoot,sourceReportPath,sourceBinding?,signal?})`只读核对可信根内原`web-execution-*`记录、模型回执、当前Git blob/HEAD/干净状态、源码及保护外壳。可信sourceBinding仅含projectId/runId/taskId/specRevision/planRevision，逐项匹配原记录；省略时保持CLI固定规格校验。它不代表审批，服务另查当前双确认。`startWebRecheck({...上述来源,outputDir?,reviewer,reviewerKind?,executable?,signal?,timeoutMs?,maxReviewCalls?,onEvent?,assertCurrent?})`只建同源新快照，不改原Git或原报告；默认输出至executionRoot，也可由可信服务指定另一个自有根。快照无伪造.git，provenance记录原报告hash、原提交/回执和来源绑定。编码调用0，模型用量只计本次新Review；全部检查重跑，最后仍调用同一完整门禁。命令默认为只读，付费模式须同时`--run --model-review`，不开放新来源绑定参数。详见[复验协议](tasks/web-recheck.md)。
- `createWebDelivery({files,binding,report,requirements,spec,plan})`只接受当前同版本完整通过结论，返回`{zip,manifest}`。包包含源码、保护外壳、需求/规格/计划及白名单验收摘要；排除数据库、真实.env、原始模型回执和私有日志。manifest逐文件哈希，不把归档历史声明当作新验收。
- `inspectWebArchive(bytes)`有界检查平台ZIP格式、路径、CRC、清单与当前保护外壳；不在宿主导入包内代码。`revalidateWebArchive({archiveFile,outputDir,executable?,signal?,timeoutMs?})`在新副本执行固定HTTP/SQLite与Edge，默认120秒、上限600秒。成功为`checks_passed/taskAccepted:false/historicalAcceptanceVerified:false`，表示本次检查通过，未获得新的模型Review。命令为`npm run web:verify -- --archive <路径>`。

停止请求与停止确认分开：源变化、预算耗尽或取消停止新阶段；未确认进程退出时保留PID和控制/预检目录，标为`reconciliation_required`。当前CLI仍无多Worker认领、后台恢复或任意需求执行承诺。

### 网页固定参考项目执行

入口为`/api/projects/:pid/runs/:rid/executions`。只允许实际回环连接、localhost/127.0.0.1/IPv6回环Host及当前监听端口，拒绝跨站访问与DNS重绑定Host；有Origin的更改还须与工作台同源。这是本机单用户边界，不是团队身份认证。

- GET基础路径 → `{capabilities:{canStart,profiles:[{id,title,description,contractRevision}],reason,model:{name},budget},executions:[ExecutionDTO]}`。模型名称不包含凭据，未知用量为null。
- POST基础路径`/start`，仅`{profileId,contractRevision}` → 202 `{execution}`。服务重新核对当前v2规格、计划、来源hash、双确认及结构检查，固定参考范围版本必须匹配；同一规划存在编码、预览或未确认停止时409。上传内容仅关联快照，不传给参考模型，不视为命令或完成范围。
- POST基础路径`/:eid/action` → `{execution,preview?}`。收费动作retry/recheck/repair必须提交`{action,profileId,contractRevision}`，匹配当前明确选择的参考范围；缺少400、过期409，旧页面不能按新契约自动收费。cancel/preview/stop_preview只接受`{action}`。cancel先记录请求，再等真实停止；retry使用当前审批新建编码尝试，不覆盖原历史。recheck仅复用服务自有、已正常停止的原始模型候选，创建0编码的新检查尝试，完整重跑HTTP/SQLite、浏览器及最多2次Review；旧验收规则的代码可以重检，旧通过结论不能继承。preview仅为当前已验收源码建立独立数据副本，有期限且占用活动槽；启动中停止保留实际PID及停止结果。
- GET基础路径`/:eid/download` → `application/zip`。重新核对当前规划、源码文件/Git对象/保护外壳及完整验收门禁后才创建交付包；不接受客户端路径、报告、预算或通过标记。

ExecutionDTO包含执行编号、尝试、范围、状态、是否通过、调用次数、用量/预算、版本/差异、事件、错误、预览及服务端actions许可。检查项只公开id/name/passed和净化后的可选error/expected/actual文本，每字段最多2000字符；不公开工作区路径、模型原始回执、PID/control/probe或进程stdout。Review问题含相对文件/行号与处理记录，全部作为文本展示。

复验DTO另有kind:web_recheck、来源服务执行编号/提交、recheckBudget和当前复验范围版本；actions.canRecheck仅为轻量按钮条件，实际动作在模型调用前深查原私有报告/真实Git/回执和当前归属。来源根、输出根和绑定只由服务私有记录派生，客户端不能传。预览/下载对复验快照另外重验来源provenance和全部文件字节，不以缺少.git放宽原始编码候选的Git校验。

repair用于当前失败候选具有有效、完整、同代码版本的阻塞Review时“保留代码并修复”。服务从自有记录派生原始编码来源和发现问题来源，深查原始Git/私有模型回执/源码hash/报告文件与SQLite记录及当前审批，拷贝源码与完整逐字行证据后，在独立工作区建立真实新Git基线。不得从客户端接收initialSource/previousIssues/来源路径/报告/预算。新记录kind仍为web_execution，私有operation为repair，DTO增加actions.canRepair、repairContractRevision、repairBudget、repairSourceExecutionId/repairSourceCommit及repairFindingExecutionId；这些公开编号不授予来源路径权限。

准入从建立行时计入总时长，核心只取得剩余预算；未知停止继续占用活动槽。新候选至少一次编码、源码hash及提交变化，原阻塞问题跨轮保留并明确逐项resolved，自检、独立HTTP/SQLite、真实Edge及Review共同通过后才能accepted。恢复到完整原seed、遗漏原问题、来源中途变化、版本失效均不能发布通过。当前用量只记新调用，原失败及成本不覆盖；下载/预览再查来源与当前候选完整性。

修复义务按同规划绑定、当前规则及相同源码hash聚合所有合法Review中的历史open blocking，不因选择较早的失败记录、同代码的新提交或之后的重审而删除。模型输入和发布条件包含全部这些问题，私有proof固定发现记录与原报告hash集合，每次模型调用及发布再次核对；新发现、报告改变、重复ID内容冲突或超过20问题/64记录边界都保守拒绝，不能截断问题。普通编码Review允许当前core的缺省kind，但必须有record.reviewerKind=model的实际来源；复验Review仍要求kind=model，诊断不能授权。

服务持久化在独立SQLite中，原规划JSON不迁移。owner与活动槽事务控制同run拒重；每次状态控制递增版本，异步结束重新核对，取消或待协调不能被迟到成功覆盖。`source_history`和`preview_history`私有保留正常及未知停止证据。旧双活存档迁移保留多个待协调历史而不撞唯一索引；未知进程不自动当作已停止，阻止新的活动。该单控制器生命周期不等于多Worker租约/可靠恢复，正式TaskStore及通用验收模型尚未接入此链路。

可信程序可`createApp({executionService?,executionRootDir?})`注入服务；`executionService:null`明确关闭网页执行。`startServer({loadEnv:false})`允许测试/嵌入宿主跳过本地.env读取，默认仍加载配置。这些选项不通过HTTP暴露。

### 独立HTTP测试提案（定义阶段）

基础路径为`/api/projects/:pid/runs/:rid/verification-plans`，采用与网页代码执行相同的回环Host/端口、实际连接及同源边界。身份只取URL；请求不能指定执行目录、通过结论、审批对象或模型回执。

`GET /:proposalId/repair-draft` 对普通结束、回执完整的失败模型提案返回 `diagnostic`，包含校验说明和缺少接口覆盖的需求编号、标题。`?edit=1` 对当前计划的负责人另外返回可编辑的解析后清单。服务端验证归属、文件类型、长度与哈希。`POST /:proposalId/repair-draft` 接受 `{contractRevision,proposal,feedback}`，在当前计划检查点内校验联合清单并保存为新的待审阅人工记录。原失败记录保留，修订与另存均不发模型请求，后续仍须单独认可。

接口、接口补充和浏览器阶段的已保存失败回执也支持只读诊断。浏览器阶段在逐任务分组时被拒绝也可查看。`diagnostic` 可含 `field`、缺少断言的需求及相关浏览器步骤，`canLoad:false`，不会返回原回执或阶段草案。无法完整解析或输出截断时返回固定说明。阶段失败可按自动交付返回的授权入口重试，或导入经核对的联合清单。回执待核对时不得重发请求。

若原回执内已有独立统计结果并能证明拖拽归属误挂，浏览器只读诊断可附 `scopeCorrections`，标出拖拽、卡片归属和实际统计结果步骤。新草案编译可直接修正相同问题，并在 `assertionCorrections` 记录来源。诊断和编译结果仍属于 `structural_only`。

当同版失败回执能确定浏览器结果的缺失位置，且已有动作、相关业务结果和前序均可保留时，本次修复请求使用 `browserRepairBaseline` 与 `browserRepairTargets`。每个目标指定现有 `beforeStepId`、`session` 和允许的 `requirementIds`。模型回执只允许 `insertions` 数组，每项包含目标编号和新增原生观察断言。服务仍保留原步骤和 HTTP 检查，合并后重算任务分组并校验完整定义。已有明确页面删除契约而草案缺少卡片删除动作时，诊断会列出所属任务和操作控件。

可确定修复还覆盖仅关联已确认入口页 `/`、已有该页新浏览器会话中的有效断言、且未关联业务 API 的漏标需求。修复补入同源入口访问检查，保留浏览器断言及现有步骤和预期。工作台只对刚明确发起且当前仍可修改的提案自动保存待审阅草案。

对于现有草案中可判定的列表条目与总数定位冲突，`repair-draft` 也提供恢复。拆开检查位置之后保存新的待审阅记录。冲突尚未修复时批准返回 409，已经冻结的历史版不变。两种诊断均可在保留数据与原断言的情况下检查补出的步骤。

当前计划的失败草案可自动修复时，`diagnostic.suggestedRepair` 给出修复说明。负责人可向同一 `POST` 仅提交 `{contractRevision}`，由服务器从核验过的原回执补齐可确定的前置依赖，必要时移除无效的可选逐任务分组。原接口步骤、浏览器步骤和各项预期保持。同绑定同内容的待审阅清单可以复用。修复结果必须通过既有联合校验才会保存。

`GET /api/health`增加`verificationPlanning:{available,phase:'definition_only'}`能力声明。前端仅在明确可用时挂载及读取提案；旧后端缺少声明或内部禁用时保留其余工作区，不向不存在接口轮询。

| 方法与后缀 | 精确JSON正文 | 返回 |
| --- | --- | --- |
| GET基础路径 | 无 | 200，`{coverage, capabilities, proposals}` |
| POST `/propose` | `{contractRevision}` | 202，`{proposal}`；按当前阶段生成或修复提案 |
| POST `/import` | `{contractRevision,proposal,feedback}` | 201，人工定义草稿；0模型请求，仍须单独认可 |
| POST `/:id/renew-policy` | `{revision,contractRevision,executionId,feedback}` | 201，同内容的新规则待批准草案。重复请求一致时 200。 |
| POST `/:id/revise` | `{revision, proposal, feedback}` | 200，实际内容修订后的定义 |
| POST `/:id/approve` | `{revision, feedback}` | 200，只认可当前测试定义 |
| POST `/:id/reject` | `{revision, feedback}` | 200，保留被驳回版本及依据 |
| POST `/:id/cancel` | `{}` | 200，请求停止，不代表远端已确认停止 |

`capabilities` 含 `canPropose/contractRevision/model/reason/budget`。`budget` 只包含清单生成和修复的单次模型请求时限 `timeoutMs`，默认 600000 毫秒（10 分钟）。模型配置、当前双确认、有效工程草案和项目活动状态共同决定新提案准入。未知用量为 null。HTTP 请求体提交当前配置和时限对应的 `contractRevision`。

已确认页面的计划若至少有 16 项需求或包含独立仓库证据，先生成接口检查，按需补齐缺项，最后生成浏览器检查。其他计划通常从联合清单开始。首次接口请求聚焦批准需求的一个子集，后续补齐针对真实缺项。工程契约、依赖和最终全量覆盖仍以完整确认版本为准。接口检查覆盖完整后，使用同一 `/propose` 接口生成浏览器检查，每次只派发一个请求。分阶段记录带 `generationStage`，可接续时带 `nextGenerationStage`，接口草案还会报告缺少覆盖的 `missingHttpRequirementIds`。补齐阶段从核对过的接口记录追加检查，复用已有请求、依赖与断言，重复断言编号可由服务器统一编号。浏览器阶段可本地补齐缺少的唯一编号，并把可唯一转换的 `limits.totalMs` 和 `limits.actionMs` 改为 `timeoutMs` 和 `actionTimeoutMs`，保存前仍执行原结构和覆盖检查。每阶段各自保存私有回执及用量。联合回包与分阶段合并后的完整定义进入同一套服务端编译和校验。对启用 `dependencyExecution` 的计划，服务根据当前任务依赖、直接 HTTP 断言、页面和选择器推导 `taskScopes`。模型提交的分组不参与批准。完整定义校验核对需求覆盖、请求依赖和浏览器同会话前序。符合已确认规格的仓库约束指派给最终集成，由服务在原步骤上限内预留并追加相应的受控 `artifact` 步骤。各任务仍须有实际 HTTP 和浏览器断言。目录和 README 校验读取固定源码，Node 测试只运行已确认的 `tests/*.test.mjs` 且须确认停止。缺少证据的定义不能通过批准。重启后可用已结束的阶段接续，正在派发且远端停止未知的阶段继续占据活动槽。

完整定义的 `jsonEquals` 若在工程契约的同方法、同路径响应字段中使用与 `datetime` 字段同名的整值标记 `${field}`，服务只在可证明来源时将它编译为 `{"$var":"field"}`。可复用同一 GET 路径、同一会话、同一 JSON 路径且有依赖关系的成功前序捕获。自动新增捕获仅限跨已声明依赖的应用重启，对比重启前后相同的成功读取，期间仅允许只读请求或契约声明的 400、422 校验拒绝。来源不明时返回 `compilationFailure.kind:"http_value_reference"`，原断言仍可在回执中核对。该转换只应用于新生成或受准入检查的旧草案，已批准或已冻结的清单继续使用原定义和摘要。

手动和自动生成统一从当前版本最近一条有效记录推导下一阶段。可修复的失败记录继续交给清单修复 Agent。当前清单、计划或模型配置变化时，服务端重新核对绑定和准入。

验收规则更新后，服务可在同一需求、规格、计划和校验上下文中重新校验已完整结算的 HTTP 草案。原草案、父草案与私有回执必须逐份核对，新规则仍检查完整度、依赖和每个任务负责的接口。复核成功后只继续浏览器阶段，新的联合清单按当前规则独立确认。

显式设置 `TASKFLOW_VERIFICATION_HTTP_WIRE=deepseek-beta-slots-v1` 时，大型计划可用 `deepseek-v4-pro` 的 DeepSeek Beta 模式接收固定数量的 HTTP 步骤槽。每个槽为一个受控步骤或空项。服务器只解码指定回包并继续执行原 DSL、依赖和全量覆盖校验。私有回执保留原结束原因与参数，公开记录提供哈希、字节数和用量。生成方式、角色配置及额度绑定在本次报价；外部停止未知时保留原活动槽。[供应商协议](https://api-docs.deepseek.com/guides/tool_calls/)

接口中间草案供查看。浏览器阶段补齐可观察的页面断言后，服务用原接口步骤和新浏览器步骤校验联合定义，生成可以修订和批准的同版本草案。完整联合定义进入原审批与编码门禁。

新增`canImportDefinition/manualBudget/manualReason`；人工定义每run最多20份，保存不调用模型，不占用或退还模型预算。`origin:'manual'|'model'`区分来源，旧存档迁移默认为model；`attempt`是统一记录序号，模型预算仅计origin=model。人工定义model/finishReason/receipt为null，usage为明确的0/0、dispatched=false、receiptState=not_applicable；原失败模型记录与费用不改。导入须当前双确认和有效工程，通过同一DSL/覆盖校验、凭据检查、项目检查点及冻结门禁；未知请求仍阻断。人工导入不是已运行或已通过，不能绕过已驳回内容的认可限制；编码后定义不可替换。未配置测试模型仍可导入已有定义，但不授予编码配置或执行许可。

提案绑定project/run、sourceRevision/sourceGeneration、specRevision/planRevision、engineeringHash/contextHash/policyHash。模型仅接收确认规格、任务和工程接口投影，不接收候选代码及测试结论。服务校验HTTP DSL结构、需求覆盖和依赖；`coverage:'structural_only'`不证明断言业务充分。

记录含`id/status/revision/manifestHash/policyHash/binding/proposal/approval/history/current/approved/executed/actions`，另含尝试、模型、用量、回执状态及净化错误。认可为`approval.phase:'definition_only'`，始终`executed:false`；不编译DSL、不启动编码、不调用验收器，也不产生软件passed。驳回后必须改变定义，重新生成相同被驳回定义也不能绕过。修订、来源/规格/计划/规则变化会撤销当前许可；旧记录保留且动作关闭。

`renew-policy` 仅接受负责人对旧冻结联合清单提出的同范围续认。服务器从原正常停止候选和保存的批准派生内容，核对需求、工程、任务和原文版本，仅在规则指纹变化且规范化清单内容完全相同时生成新草案。独立批准后，`repairOnlyProposalIds` 中的草案只可用于绑定原候选的保留源码修复。付费前重新核查原报告、Git 状态、模型回执和完整历史阻塞。新执行仍须实际修改代码并完整复验。旧定义、旧候选和旧核验结果保留原版本。

定义与私有回执分别存于`data/verification-planning/verification.sqlite`及`receipts/`。记录的回执字段仅提供hash/字节数，原始模型回包和路径保留在服务端；规划JSON、文档和ZIP不嵌入提案或私有回执。恢复时活动或未知请求保留`reconciliation_required`，不推断远端结束。请求已派发且未收到完整回执时，取消或超时后继续保留待协调活动槽。仅符合自动交付的中断修复条件并取得新授权时，可在保留未知用量的同时启动一次独立计量的替代请求。未派发的取消可以确认。规划、代码执行、测试提案检查点共同保护需求发布；模拟活动沿用规划检查点拦截。项目删除也须通过提案检查点。保存待应用需求不受在途提案阻止。

`GET /api/health`新增`verificationPlanning:{available,phase:'definition_only'}`。前端只在服务明确声明支持后挂载并轮询提案；声明缺失或禁用时保留其他工作区，显示当前未开放，而不请求旧后端没有的接口。

可信内部可使用`createApp({verificationPlanningService?,verificationPlanningRootDir?})`注入；null禁用提案接口。不能确认提案检查点时禁止需求发布或项目删除，不降级绕过。服务初始化失败与close均关闭已创建的相关控制器；这些选项不通过HTTP暴露。
## 多角色 Agent 与 API 配置

网页 `/agent-settings.html` 编辑角色绑定，`/api-settings.html` 管理服务。两页分别读取同一份配置快照并提交整体版本，服务端以同一个 `revision` 拒绝跨页并发覆盖。

`GET /api/agent-settings` 返回 `{revision,providers,roles,roleDefinitions,environment,codex}`。仅本机工作台可访问，启用团队账号后仅负责人可读写。`providers[]` 含 `id,name,baseUrl,model,hasKey,jsonMode,thinking`。`roles` 使用 `spec,engineering,verification,coding,review` 五个角色，值为服务 ID、`env` 或 `codex-local`。个人回环工作台配置本机 Codex 后，`codex` 包含 `{id,name,model,configured}`，公开登录可用状态。CLI 可执行路径和账号凭据由本机服务管理。

`PUT /api/agent-settings` 接受整体 `{revision,providers,roles}`，成功返回新的脱敏视图。每个服务含 `id,name,baseUrl,model,jsonMode,thinking`，可另传 `apiKey` 与 `clearKey`。密钥省略或空白保留已有值；`clearKey:true` 显式清除。本机地址可无密钥，远程服务须有密钥。已绑定服务不能被删除。`revision` 过期返回 409，字段、地址、绑定或凭据无效返回 400，跨源或非本机请求拒绝。保存配置不请求外部模型。

支持的协议为 Chat Completions，`baseUrl` 不含 `/chat/completions`，不得带账号、密码、查询或片段。`jsonMode` 为布尔值；`thinking` 为 `enabled`、`disabled` 或空白（不发送该扩展）。每个角色的新调用使用当前服务配置；开发执行在 admission 固定编码与 Review 两份配置，通过匿名 stdin 交接 Worker，不进入环境变量或公开 DTO。Worker 的配置版本同时绑定两角色公开设置，旧作业不能改模型后直接恢复。规格及工程请求逐次取快照，不宣称跨多次人工确认锁定整条规划的同一服务。

服务可以保存 `pricing:{currency,inputPerMillion,outputPerMillion}`。币种为支持的三字母代码，两个数值为每百万 token 的非负单价。配置读取会返回已保存的单价，密钥保持私有。请求按实际使用的模型冻结报价，旧记录不追溯补价；没有供应商缓存、折扣和最终账单资料时只显示标准费率估算。

私有 `DATA_DIR/agent-settings/agent-settings.json` 保存配置，密钥由同目录本机私有密钥加密；两者需一同保留以重启回读，不进入源码与规划交付包。此功能不改变软件验收结果，不提供任意新角色执行器或公网部署。

## 模块工作流字段

新版计划的任务可携带 `workflowModule: { group, name }`。`group` 为功能板块，最多 40 个字符，`name` 为板块内唯一的模块名，最多 60 个字符。已有任务字段继续保存操作说明、输入输出和验收条件。任务 `dependsOn` 引用直接前置模块的任务编号，可以跨板块。模块元数据进入版本哈希、`plan.json`、验收定义的任务快照及逐任务交付记录。

本地新版规格的需求可含 `workflowGroup` 与显式 `dependsOn` 需求编号。工程方案若声明了这个需求的前置，负责该功能的模块须在自身或上游覆盖相应需求。新生成的多模块工程图在首次计划确认前即设置 `dependencyExecution: true`。计划确认与正式开发分开校验，正式执行目前要求 2 至 20 个模块、一个程序入口、一个最终集成模块，以及各自的已批准 HTTP 和浏览器验收分组。历史计划可继续读取，修订模块沿用现有 `revise_plan` 入口。
