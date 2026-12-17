# 本地原型接口约定

## 分阶段交付接口（实验，已做离线验证）

新建标准 Node Web 运行时，`POST /api/projects/:projectId/runs` 的 `automaticDelivery.stagePolicy` 可显式启用[主管调度](STAGE_COORDINATION.md)。仍需 `modelUsageConfirmed: true`。不支持存量仓库、锁定的流程版本、自定义图和其他技术栈。被拒绝时不会自动退到其他执行方式。

`stagePolicy.allowMvpOverlap` 为可选布尔值，默认关闭。设为 `true` 才允许符合条件的 V1 在 V0 快检后开工。`verified`、高风险和依赖限制保持生效。该字段随计划一起确认。`stagePolicy.failFast` 为 `true` 时不自动修复或重新派单。

`coordination.activity` 返回实际派单的 `peak`、`concurrentQa`、`corrections` 和 `reassignments`，缺少记录时为 `null`。它们分别表示在途开发峰值、与下一期开发交叠的验收版本列表、原执行人纠正次数和主管重新派单次数。任务的 `recovery` 提供原执行人、接手人、原因和状态。相关事件为 `reply_correction`、`supervisor_reassign`、`correction_exhausted`。计划上的 `parallelPlan.overlapTaskIds` 仅表示可能提前派发。

受控 CLI 工具回执可以记录 `cli_tool_json`、`cli_tool_schema`、`cli_tool_forbidden`、`cli_native_forbidden`。前两项在受控编码中需要同时具备整批未执行的主机证据才允许纠正。工具参数错误使用从 1 开始的 `callIndex`。语法位置可用时使用从 1 开始的 `line` 和 `column`。回执错误码或模型返回的文本本身均不能授权重试。

| 接口 | 约定 |
| --- | --- |
| `GET /api/projects/:projectId/runs/:runId` | 读取 `coordination`、`stageCommands` 和 `stageHistory`。前端按事件序号重新读取运行。只有检查点保存原始文件和阶段脚本。 |
| `POST /api/projects/:projectId/runs/:runId/control/stage-command` | 仅限本地执行入口。提交 `id`、`sessionId`、`planRevision`、`expectedRevision`、`kind` 及对应字段。返回 202 和 `{ command, requiresResume }`。表示记录已接收，执行结果看指令的 `receivedAt`、`error` 和事件。相同 ID 与内容可重发。旧执行、冲突编号或目标过期返回 409，输入错误返回 422。 |
| `GET /api/projects/:projectId/runs/:runId/stage-evidence/:digest` | 本地只读。返回本运行当前或已归档的 `{ digest, files }`，摘要为 64 位 SHA-256。无效指针拒绝读取。 |

任务级操作 `assign`、`hold`、`resume` 和 `insert` 携带 `taskId`、`expectedAttempt`、`expectedLease`、`expectedTaskRevision`。最后一项取自任务的 `controlRevision`，首版为 0。提交和出队时都会重新核对，防止旧页面覆盖其他人的交接。同一计划内不同任务可分别调整。`coordination.appliedCommands` 只计生效指令，`scheduleRevision` 只记录结构和范围变更。

分配可传 `owner`、`priority`、`note`，插入还要传 `title`、`path` 和验收说明 `note`。答复使用 `answer` 加 `questionId` 和 `note`。缺陷处理使用 `feedback` 或 `retry_check` 加 `issueId` 和 `note`。变更使用 `scope` 加 `taskId` 和 `note`，撤回用 `withdraw_change` 加 `changeId`。暂停时只保存指令，在确认恢复后处理。

桌面 `prepareDevelopment` 和正式启动都绑定 `stagePolicy`、`continueIndependent`、`independentIds`，变更任一选择必须重新核对。使用 `develop.fromRelease` 时每个条目为 `{nodeId,path}`，最多四项，仅限依赖链中已复验的正式交付包。单份文本最多 24 KiB，合成的提案沿用原有 16000 字符上限。

## 桌面端和需求变更

桌面通用会话确认开发方案时，控制器把主 Agent 提议的 `develop.approach` 和用户选择绑定到启动凭据。允许的建议值为 `direct`、`modular`、`deliberate`。最终选择以运行数据为准。普通 HTTP 启动参数不能代替会话关联。同步后的研发摘要可包含 `strategy`、`recentDecisions`、`windows`、`inputTokens`、`cachedInputTokens`。字段缺失表示没有相应记录。各字段和恢复规则见[上下文与返工](AGENT_CONTEXT.md)。

默认通用会话使用桌面主窗口的 `assistant` 进程间调用。主进程从当前项目关联取得目录，控制器按项目校验访问，未增加任意路径读取的 HTTP 路由。具体操作见[控制器](../lib/agentic/assistant/hub.mjs)和[会话指南](UNIFIED_AGENT.md)。

桌面 `modelPlan` 的 `assistant: true` 只解析通用会话的四个协作角色，返回服务标识、模型、执行方和可选推理强度，不启动模型。偏好中的 `assistantSelection` 与软件流程的 `modelSelection` 分开保存。首次使用通用会话时可沿用已有模型和对应角色。默认发送上限用 `chatLimit` 保存，支持 1、3、6、10、20，缺省为 6。

| 操作 | 参数与约束 |
| --- | --- |
| `brief` | 发送前解析服务、权限和本次可用额度。无模型调用，不签发执行授权。仅此操作支持未建会话时的 `projectId: "_new"`。返回 `targets`、`allowance`、`remaining`、权限和配置摘要 `stamp` |
| `estimate`、`start` | 提交 `projectId`、目标、文件摘要、选择、权限、条件和本次额度。直接发送时两步都核对 `stamp`。执行还需一次性 `grant`、`confirmed: true` 和附件内容。该凭据绑定包含正文的完整任务、会话和旧轮次版本 |
| 继续或回答 | 提交旧轮次 `id`。处于 `question` 时以 `text` 作为回答，仅上传新增附件。原模型、权限和验收条件锁定，累计附件仍受原上限约束。已有剩余额度时，实际可用额度取剩余额度和本次上限的较小值 |
| `status`、`history`、`sync` | 查本轮或会话记录。运行中 `status.partial` 只返回当前主线程尚未完成的可见答复，历史中只保存已完成答复和 `clarifications` 问答记录。离线作品在人工选择后可用 `sync` 将复验状态带回会话 |
| `steer`、`pause`、`stop` | 向运行中的同一任务追加、暂停或停止。暂停后重新报价才可继续 |
| `decide` | 外部工具每次需要对应的 `challenge` 与布尔值 `allow` |
| `prepareDevelopment` | 传待确认轮次 `id`、`revision`、`generation`、`mode`、`template` 和可选 `versionId`。通用会话发起的新建标准 Web 任务可以显式传 `adaptive: true`。请求同时绑定 `modelSelection`、`requirePrdApproval`，存量仓库另绑定 `targetRepoPath`、`sourceCommit`。核对输入后返回 `{turnId, ticket}`。仅桌面端。正式启动仍须用户确认 |
| `link`、`sync` | 新项目启动请求携带 `assistantTicket` 和预期来源版本。服务端绑定实际运行，按票据恢复漏收的启动回执。已有运行的返工和迭代只允许所选项目内、提案之后的匹配记录。同步本身不请求模型 |
| `script`、`artifact`、`shot` | 按脚本摘要或文件 ID 读取已记录的脚本、文本、表格、图像和截图 |
| `preview`、`export` | 仅开放已完成的交付版本。主进程在独立窗口预览页面，或经另存对话框写入新文件并比对摘要 |

**通用会话的程序和编排能力**

- `route.tasks[].develop` 创建待确认的工作流节点。可指定 `request`、`include`、`template` 及建议的 `versionId`。研发用量与通用任务分开，前后数据流见[控制器说明](AGENT_CORE.md)。
- `workflow.report` 记录节点、测试摘要、警告和核对结果。等待确认时为 `approval`，交接后为 `handed`。通过后可直接收尾或进入 `ready`，后续按原轮次重新确认用量。`status`、`history` 和 `sync` 会复查已验证版本，失效时对外返回 `invalidated` 并禁止依赖该版本的预览和导出。历史原始记录保留。

- `execute: true` 独立于 `compute`，必须随本轮权限一同确认。缺省为关闭，桌面快捷会话会显式提交打开状态。仅 `brief` 接受 `inspectRuntime: true`，返回 `runtime.commands`、解释器版本、可发现的包名或不可用原因。旧任务续办复用旧权限。
- `attachments` 的每个描述项包含 `path`、`size`、`hash`。仅用户明确选择时附上 `acceptance: true`，将该 Node 或 Python 测试绑定到最终交付文件。需允许执行且不能只读。预览、授权、启动时的用途必须一致。续办保留原标记，追问时可以补充新测试。模型会看到 `permissions.acceptanceTests`，不能自己添加或撤销。用法与示例见[验收附件](AGENT_CORE.md)。
- `required[]` 可带 `test`、`cases: [{stdin, stdout, args}]`、`json: {keys, equals}` 或 `reconcile: {source, column, target, groupBy, targetGroup}`。分组列可省略。外部测试和来源表由报价和启动共同锁定。原始文件使用相对路径，附件用 `attachment:` 前缀。
- 工具动作由执行循环接收。原生适配器经动态工具回调传入，托管模型经结构化回复传入。两端共享 `discover`、`run`、`route`、`verdict` 等[动作约定](AGENT_CORE.md)。没有新增可远程执行命令的接口。
- `status` 可返回 `runs`、`routes`、`workersLog[].reads`、`workersLog[].verdict` 与 `verification.proofs`。程序和工具步骤分开记录。临时源代码按本轮 `codeHash` 通过 `script` 单独读取。程序复跑规则与内部任务队列不随状态下发。

「资料创作」使用桌面主窗口的 `pickMaterials` 和 `workspace` 进程间调用。前者打开系统选取框，后者要求 `folder` 等于该窗口已选目录。主进程处理导出与预览，子进程只接受[指定操作](../desktop/materials.mjs)。可查阅[任务协议与状态](WORKSPACE_AGENTS.md)。没有新增可从 HTTP 传入本机文件路径的接口。

通过 [Taskflow Desktop](DESKTOP.md) 启动的控制器要求主进程附加本次会话生成的请求令牌，令牌缺失或不匹配返回 `403`。常规 `npm start` 的访问方式保持不变。

桌面单机模式的 `/api/agent-settings` 响应增加 `localClis`，提供可绑定 CLI 的标识、显示名称、模型和可用状态。角色只保存提供方 ID，包括 `codex-local`、`cli-claude`、`cli-pi`、`cli-opencode`、`cli-gemini` 和 `cli-agy`。安装路径、命令参数和账户凭据不通过该接口收发。交互终端仅由桌面主窗口的 IPC 访问，每次启动须在本机确认。

### 本轮模型与执行方式

桌面单机控制器接受顶层字段 `modelSelection`。创建运行（`POST /api/projects/:projectId/runs`）时还需传 `automaticDelivery.modelUsageConfirmed: true`。节点返工（`POST /api/projects/:projectId/runs/:runId/control/retry-node`）和下一轮迭代（`POST /api/projects/:projectId/runs/:runId/automatic-delivery/iterate`）使用顶层 `modelUsageConfirmed: true`。请求片段如下。

```json
{
  "modelSelection": {
    "targetId": "codex-local",
    "executor": "native",
    "model": "gpt-6.3-astra",
    "reasoningEffort": "medium"
  }
}
```

- 顶层 `native` 保留原有语义，仅编码启用原生工具，支持 `codex-local` 和 `cli-agy`。CLI 的 `model`、`reasoningEffort` 可选，以本机可用值为准。其他模型或 API 使用 `managed`。
- API 的 `targetId` 填已配置的服务 ID，不传 `model`。使用 `{"targetId":"spec","executor":"managed"}` 时分别解析五个研发角色。控制器生成不含密钥的绑定快照，网页和团队控制器拒绝指定本轮模型（`403`）。缺少用量确认或参数不合法返回 `400`，模型绑定不可用返回 `409`。未指定该字段时保留原有调用路径。
- 暂停后恢复、人工审批沿用运行快照。仅在可修复的旧版默认仓库流程中，返工可同时提交 `useRepositoryDefaults: true`，从仓库测试或更早的节点切换流程，原图留在 `repositoryDefaultsRepair.previousGraph`。保存过草稿、绑定版本或自定义的图不参与本次切换。详见[桌面端说明](DESKTOP.md)。

每一步可用 `modelSelection.overrides` 指定具体服务，省略的步骤沿用顶层选择或角色默认值。下面的片段使用已配置的环境 API 完成需求和评审，原生 Codex 负责编码。

```json
{
  "modelSelection": {
    "targetId": "env",
    "executor": "managed",
    "overrides": {
      "coding": { "targetId": "codex-local", "executor": "native" }
    }
  }
}
```

- 可配置 `meeting`、`spec`、`planning`、`design_review`、`coding`、`api_test`、`e2e_test`、`review`。只读原生步骤仅支持 Codex。覆盖项不改变工作流中启用的节点或审批要求。
- 请求禁止携带凭据、可执行路径、嵌套覆盖或绑定快照。存在覆盖项时，服务端生成 `modelSelection.nodes` 和 `independentTest`。运行回执聚合在 `usage.byRoute` 中，按实际步骤、执行方式、服务和模型分别计数。
- 在已有 Git 仓库中，明确指定 `api_test` 会启用 [Node 函数行为对照](../lib/agentic/workflow/independent-test.mjs)。默认只执行仓库自带测试。网页项目沿用独立 HTTP、Playwright 验收。详见[桌面指南](DESKTOP.md#按步骤配置)。

### 需求变更

- `GET /api/projects/:projectId/changes` 返回该项目的变更记录数组。
- `POST /api/projects/:projectId/changes` 接收 `baseRevision`、`source`（含 `filename` 和完整 `content`）、`kind`、`reason` 和 `requestKey`。成功后返回 `201` 和 `{change}`。
- `POST /api/projects/:projectId/changes/:changeId/apply` 接收 `baseRevision` 和 `generation`，重复应用同一笔已生效变更不会重复增加版本号。提交过期基线的新变更返回 `409`。

## Agentic SE 10 节点白盒工作流交付引擎（默认引擎）

路由定义位于 `lib/server/routes-agentic.mjs`，核心服务与编排位于 `lib/agentic/delivery/service.mjs` 与 `lib/agentic/delivery.mjs`。`GET /api/health` 返回 `agenticDelivery:{engine:"agentic",ready,default:true,modelConfigured,sandboxConfigured,budget,workflowTemplates}`。通过 `npm start`、`npm run dev` 或 `node server.mjs` 启动时默认使用 10 节点 Agentic SE 白盒引擎。

`POST /api/projects/:projectId/runs` 提交 `{mode:"model",executionMode?:"greenfield"|"brownfield",workflowVersionId?,targetRepoPath?,sourceCommit?,automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean,maxParallelDevs?:1|2|3|"auto"}}` 启动运行：

- **`standard`（默认 · 10 节点标准 SE 工作流）**：
  1. `intake`（需求解析与项目冻结快照）
  2. `meeting`（`lib/agentic/meeting.mjs`：产品 / 架构 / 测试三席并发需求讨论 + 主持人收敛 PRD 基线，含 `nabcd`、`personas`、`scenarios`、`inScope[].priority/personaIds`、`nonFunctionalRequirements`；生成 `meeting-minutes.md`、`prd.md`、`srs.json`）
     - 工作台的标准流程默认勾选人工确认。传入 `requirePrdApproval: true`、会议节点要求人工确认，或存在阻塞项（空范围、席位提案解析失败/全空、反对票或 `incomplete`/缺票表决、或 `inScope` 经 [evidence-grounding.mjs](../lib/agentic/evidence-grounding.mjs) 核验为非 `verified`）时，运行进入 `awaiting_prd_approval`。检查点跨服务重启保留。通过 `approve-prd` 批准（存在阻塞项时须提供非空 `note`）或带意见修订，最多 3 轮修订。`meetingMode: "source"` 仅在未开启 PRD 门禁且非修订轮时直接登记原文基线，不声称发生了讨论或投票。
  3. `spec` 在有需求基线时先核对 `srs.json`（`taskflow.srs.v1`）与当前 PRD 轮次和内容。程序生成 `design-base.json`（`taskflow.design.v1`），再生成详细设计 `spec.md` 和 `spec.json`。`spec.designBasis.sha256` 标识逻辑设计文件，`links[]` 记录 `prdId`、`moduleId` 和 `requirementIds`。空数组表示尚未明确关联。新建项目的交付包按本轮实际产物收录到 `delivery/`。工作台本地转换复用同一程序，无需单独的生成接口。
  4. `planning`（`lib/agentic/planning.mjs` + `lib/agentic/schedule.mjs`：PM Agent 架构与无环任务 DAG 拆解 + 零 LLM 确定性 PERT 三点估算 `E=(O+4M+P)/6` & CPM 关键路径 `ES/EF/LS/LF/TF/FF` 与拓扑分层 `layers`，输出 `architecture.md`、`task.md`、`tasks.json`、`schedule-plan.md`）
  5. `design_review` 产出检查清单、`design-review-report.md`、`test-plan.md` 和 `risk-register.md`。标准流程允许一次针对阻塞项的自动规划修订，修订后要重新评审。阻塞未解除时停止进入开发。
  6. `coding`（`lib/agentic/coder.mjs` + `lib/agentic/coder/parallel-layer.mjs` + `lib/agentic/coder/contract-check.mjs`：按 `schedule.layers` 执行增量编码。轻/中型项目默认单 Dev 串行；复杂任务或显式开启 `maxParallelDevs`（`2`–`3`）时采用钻石型拓扑：Layer 0 骨架层单 Dev 冻结、中间互斥模块层在轻量隔离目录并发执行并做确定性路径合并与零 LLM 跨模块契约对齐检查、失败 Worker 保留已成功兄弟产物并自动降级单 Dev 串行补完、最终集成层单 Dev 收口并跑完整自检）
  7. `api_test` 在冻结源码上按需求、接口和测试矩阵[划分 HTTP 批次](../lib/agentic/acceptance/batches.mjs)。模型直接输出 JavaScript。遇到 `length` 就丢弃截断片段，只拆分当前批次，最小批次仍截断时停止并报告。程序隔离同名函数，合并为 `http.test.mjs`。通过 [http-ast-guard.mjs](../lib/agentic/acceptance/http-ast-guard.mjs) 与 [http-semantic-freeze.mjs](../lib/agentic/acceptance/http-semantic-freeze.mjs)（及 [http-intent-policy.mjs](../lib/agentic/acceptance/http-intent-policy.mjs) 审查授权路由修正）做有界 AST 静态校验与反放宽检查，执行 HTTP、SQLite 重启测试并记录 `latencyStats`。
  8. `e2e_test` 通过 [Playwright Test Agents](../lib/agentic/acceptance/playwright-agents.mjs) 逐场景编写和调试用例，修订受 [playwright-semantic-freeze.mjs](../lib/agentic/acceptance/playwright-semantic-freeze.mjs) 静态反弱化约束。[Playwright Test](../lib/agentic/acceptance/playwright-native.mjs) 在 Edge 桌面 1280×800 串行执行，遇到首个失败即停止，后续条目记录为未执行。修订过程保留原始断言失败摘要和脚本指纹，交给审查员核对。最终按执行事件及 JSON 报告核验每个场景。
  9. `review` 默认每轮由一名独立审查员核对原始需求、冻结源码、API 和 E2E 脚本及执行记录，按 [review/sharding.mjs](../lib/agentic/review/sharding.mjs) 在 `review_shard` 预算内按行号/超长单行偏移切分审查（分片不全或截断时标为 `incomplete` 并输出 `unreviewedScope`），输出 `verdict`、`summary` 和 `issues`。代码缺陷退回开发，测试缺口在原提交上修正测试，文档建议不阻塞。程序保留[静态检查](../lib/agentic/static-audit.mjs)、执行结果和已核实缺陷的关闭校验，生成[独立审查报告](../lib/agentic/acceptance/review.mjs) `review-report-r{N}.md`。
     - 混合阻塞先退回编码。恢复时校对候选提交、源码和套件摘要，从评审记录找回代码缺陷与测试缺口。新候选先跑原套件。只有旧套件的争议与历史记录相符、运行完整且无其他失败时，才会进入[单项修订](../lib/agentic/acceptance/review-repair.mjs)。保留原脚本和执行结果，修改后的套件仍需重新执行和独立评审。
     - 原生浏览器验收的 `restartApp()` 由控制器提供。它停止旧应用、在原数据库启动新实例并等待就绪。用例应重新访问页面并核对持久化数据。普通的 `page.reload()` 只刷新页面。
  10. `release`（`lib/agentic/reports.mjs` + `lib/agentic/delivery/archive.mjs`：按 [matrix-verification.mjs](../lib/agentic/reports/matrix-verification.mjs) 核对当前候选版本与通道的矩阵/P0 实测证据，零 LLM 生成 `DELIVERY-SUMMARY.md`、3 份 `appendix-*.md` 及 `rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md` → 封存 SHA-256 ZIP → 干净目录 `npm start` 冷启与冻结脚本复验）
- **`fast`（轻量快速工作流）**：默认跳过多角色会议（未开启 PRD 门禁时）、PM 模型规划与前置设计评审等重型步骤，保留核心编码、静态审计、独立验收、1+3 摘要/正式报告与干净目录 ZIP 复验。

| 接口 | 说明 |
| --- | --- |
| `GET /api/projects/:projectId` | 获取项目详情。默认保持既有兼容返回；支持 `?compact=1` 仅返回运行摘要列表（`summaryOnly:true`）以减少首屏载荷，或 `?full=1` 显式请求全量。 |
| `POST /api/projects/:projectId/runs` | 创建并启动一次 Agentic SE 交付运行；接受 `{mode:"model",executionMode?:"greenfield"|"brownfield",workflowVersionId?,targetRepoPath?,sourceCommit?,automaticDelivery:{modelUsageConfirmed:true,workflowTemplate?:"standard"|"fast",requirePrdApproval?:boolean,maxParallelDevs?:1|2|3|"auto"}}`（带锁版时校验执行模式一致且绿地按锁版图校验），返回 `201 {run}`。 |
| `GET /api/projects/:projectId/runs/:runId` | 获取持久化运行记录（含 `spec`、`requirementCoverage`、`tasks`、`schedule`、`rtm`、`integrationReport`、`psp`、`deliverySummary`、`releaseReceipt`、`contextTelemetry`、`taskStatuses`、`layerCommits`、`prdApproval`、`nodeTraces`、`artifacts`、`events`、`decisions`）。默认返回已水合产物正文与完整追踪；支持 `?compactArtifacts=1` 仅内联核心小产物（≤ 24 KB），支持 `?compactTraces=1` 仅返回节点状态/摘要/计数（`traceCompacted:true`），供工作台按需拉取单节点详情。 |
| `GET /api/projects/:projectId/runs/:runId/nodes/:nodeId` | 按节点 ID 按需读取单节点完整追踪记录 `{nodeId,trace}`（含完整 `logs`、`promptIndex`、`testSuite.cases`、`reviewSeats.seats`、`meetingAudit` 与 `handoffToNext`）。 |
| `GET /api/projects/:projectId/runs/:runId/artifacts/:name` | 按文件名读取单份运行产物（透明从内存或内容寻址 Blob 存储读取，如 `DELIVERY-SUMMARY.md`、`appendix-*.md`、`RELEASE-RECEIPT.json`、`prd.md`、`srs.json`、`design-base.json`、`schedule-plan.md`、`design-review-report.md`、`test-plan.md`、`risk-register.md`、`review-report.md`、`rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md`），带 `?download=1` 触发附件下载。 |
| `GET /api/projects/:projectId/runs/:runId/facts` | 查询 SQLite `project_facts` 表的结构化运行事实（支持 `?kind=&reqId=&q=&limit=`），返回 `{projectId,runId,total,facts}`，覆盖需求原文条款、需求项、任务、测试矩阵、缺陷、RTM 行与版本/复验凭据。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery?compact=1` | 轮询阶段、操作可用性和 `updatedAt`。不含节点全文、调用历史和附件。 |
| `GET /api/projects/:projectId/runs/:runId/prompts/:nodeId/:index` | 本机根据 `nodeTraces[nodeId].promptIndex[].callIndex` 读取单次调用，编号从 1 开始。返回 `{prompt}`，含已遮盖敏感值的 system 与 user 全文、工具和输出摘要、用量及耗时。缺失、跨节点或校验不通过的记录返回 404。旧运行可能仅有摘要。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery` | 返回完整实时交付状态：`engine:"agentic"`、`workflowTemplate`、`requirePrdApproval`、`prdApproval`、`meeting`、`status`（含 `awaiting_prd_approval`/`awaiting_human`/`paused`/`running`/`completed`/`failed`/`stopped`/`interrupted`）、`phase`（含 `meeting`/`awaiting_prd_approval`/`spec`/`planning`/`design_review`/`coding`/`coding_turn`/`self_check`/`acceptance`/`generate_tests`/`execute_tests`/`independent_review`/`sealing`/`verifying_archive`/`completed`）、`progress`、`spec`、`schedule`、`rtm`、`integrationReport`、`psp`、`deliverySummary`、`contextTelemetry`、`taskStatuses`、`layerCommits`、`taskCount`、`specRevision`、`planRevision`、`nodeTraces`、`attempts`、`usage`（未知用量标 `null` 且统计 `unknownUsageCalls`）、`delivery`、`releaseVerification`、`previewAvailable`、`preview`、`manifestAvailable`、`canIterate`、`parentRunId`、`iterationFeedback`。 |
| `POST /api/projects/:projectId/runs/:runId/automatic/approve-prd`（别名 `/automatic-delivery/approve-prd`） | 仅在 `awaiting_prd_approval` 时接受 `{action:"approve",note?,expectedPrdHash?,challengeId?}` 或 `{action:"revise",feedback,expectedPrdHash?,challengeId?}`。工作台带回本轮的 `prdApproval.challengeId` 和 PRD 哈希。已消费、审批轮次、基线或图版本不匹配返回 `409`。有阻塞项时批准须填写非空 `note`，否则返回 `400`。批准后从检查点恢复并还原累计用量。修订意见为 1–4000 字，超出范围返回 `400`，超过 3 轮返回 `409`。修订后重新开会并等待确认。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop` | 请求中止当前运行中或处于 `awaiting_prd_approval` 的 Agentic 交付；服务重启时由 `agenticDelivery.init()` 将遗留 `running`/`stopping` 状态显式标为 `interrupted`，而 `awaiting_prd_approval` 检查点保留等待人工处理。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/download` | 仅当 `status === "completed"`、`integrationReport.overallPassed === true` 且封存复验 `checks_passed`（冷启动实跑 `HTTP 200` 未跳过、文件 SHA-256 与记录一致）时返回正式交付 ZIP（`format:"taskflow-agentic-delivery-v1"`，含源码、受保护启动外壳、`delivery/manifest.json`、`delivery/meeting-minutes.md`、`delivery/prd.md`、`delivery/srs.json`、`delivery/design-base.json`、`delivery/spec.md`、`delivery/architecture.md`、`delivery/task.md`、`delivery/tasks.json`、`delivery/schedule-plan.md`、`delivery/design-review-report.md`、`delivery/test-plan.md`、`delivery/risk-register.md`、`delivery/review-report.md`、`delivery/evidence-index.md`、`delivery/acceptance/http.test.mjs`、`delivery/acceptance/browser.test.mjs`、原生 Playwright 夹具/配置以及 `docs/DELIVERY-SUMMARY.md`、`docs/appendix-*.md`、`docs/rtm-matrix.md`、`docs/integration-test-report.md`、`docs/psp-postmortem.md`）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/verify-archive` | 对已封存 ZIP 执行独立的干净目录解包复验：核对全部文件 SHA-256（纯源码 `sourceHash` 排除 `delivery/` 与 `GENERATED_DELIVERY_DOC_PATHS`）、匹配封闭受信任外壳变体（`canonical-lf`/`legacy-crlf`/`legacy-windows-sandbox-lf`）及原生 Playwright 夹具（含 `PREVIOUS_POLICY_HASH` 下未修改 v6 夹具，且始终使用宿主受信任夹具运行）；配置 `EXECUTION_SANDBOX_EXE` 时以 `npm start` 冷启动验证首页与 `STOP_CONFIRMED`/端口关闭（未配置时冷启动记为跳过且不满足发布门禁），重跑冻结 HTTP 与桌面（1280×800）Edge 脚本，返回 `checks_passed`/`checks_failed`、`terminationConfirmed`、`sourceUnchanged` 和 `shellVariant`，并同步刷新 `DELIVERY-SUMMARY.md`、`integration-test-report.md`、`appendix-verification-rtm.md`、`RELEASE-RECEIPT.json` 及 SQLite `project_facts`。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/manifest` | 核验已封存 ZIP 的 SHA-256 并返回 `{manifest:{archiveHash,sourceHash,totalFiles,totalBytes,counts,files,verifyCommand}}`，供工作台展示交付包文件分类与摘要。 |
| `GET /api/projects/:projectId/runs/:runId/automatic-delivery/file?path=...` | 核验已封存 ZIP 后只读返回包内指定相对路径文件的 UTF-8 内容（拒绝路径穿越），供工作台在线查看业务源码、规格与独立测试脚本。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/preview` | 将已验收并验签通过的交付 ZIP 解包到独立临时目录，在受控运行时中启动隔离在线预览，返回 `{preview:{active,url,...}}`（10 分钟会话自动回收，服务退出自动停止）。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/stop-preview` | 停止当前运行的受控在线预览并清理临时目录，返回 `{preview:{active:false,url:null}}`。 |
| `POST /api/projects/:projectId/runs/:runId/automatic-delivery/iterate` | 提交 `{feedback,modelUsageConfirmed:true,workflowTemplate?}`，从当前已验收 ZIP 提取业务源码作为初始工作区，创建新运行（保留原运行与原 ZIP 只读）执行定向增量修改、独立验收、审查与 ZIP 复验，返回 `201 {run}`。 |
| `GET /api/projects/:projectId/workflow-draft` | 读取项目当前可编辑工作流草稿（`WorkflowGraphDraft`，含 `enableCrossCritique` 开关）、已锁定不可变版本列表及三层静态校验结果（含绿地可执行编译计划 `validation.executionPlan`）`{draft,versions,validation}`。 |
| `PUT /api/projects/:projectId/workflow-draft` | 保存用户修改后的流程节点/依赖/人工门禁/写入范围、`enableCrossCritique` 与执行模式（`greenfield`/`brownfield`），返回最新三层校验与变更影响面 `{draft,versions,validation,impact}`。 |
| `POST /api/projects/:projectId/workflow-versions/lock` | 校验通过后锁定不可变工作流版本快照（`v1.0`、`v2.0`...）并持久化至 `taskflow.sqlite`，返回 `201 {version}`；存在阻断错误（含绿地替换内置角色、非 `human_gate` 自定义节点、在 `api_test→e2e_test→review` 段内插入自定义节点或未开启 `requireHumanApproval` 的空门禁）时返回 `422 {error,validation}`。 |
| `POST /api/git-repos/inspect` | 盘点本地已有 Git 仓库根目录（`{repoPath,expectedCommit?}`），自动识别 `techStack`（`node`/`python`/`go`/`rust`/`java-maven`/`unknown`）及对应测试命令，返回 `{repo:{repoPath,sourceCommit,defaultBranch,techStack,existingPaths,entryPoints,packageJson,testCommands,notes}}`；提交漂移返回 `409`。 |
| `GET /api/projects/:projectId/runs/:runId/events` | 实时 SSE 事件流（`text/event-stream`），推送 `run.status`、`node.status`、`node.log`、`node.artifact`、`checkpoint.created` 与心跳帧，支持 `Last-Event-ID` 或 `?sinceSeq=` 断线补发。 |
| `GET /api/projects/:projectId/audit-events` | 查询 `taskflow.sqlite` 中的持久化审计事件与存储状态 `{events,storage}`（支持 `?runId=&eventType=&sinceSeq=&limit=`）。 |
| `GET /api/projects/:projectId/runs/:runId/checkpoints` | 查询该运行在 SQLite 中记录的物理 Git 检查点及 Rescue Ref 列表 `{checkpoints}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/pause` | 请求在安全检查点暂停运行（支持绿地与存量模式），返回 `200 {run}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/resume` | 从 `paused` 或 `interrupted_recoverable` 断点恢复执行（绿地从 `greenfield-gate-checkpoint.json` 恢复并校验工作流图/版本绑定与累计用量日志），返回 `200 {run}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/human-decision` | 通用审批接收 `{nodeId,action:"approve"\|"revise"\|"reject",feedback?,challengeId?,expectedPrdHash?}`。新建项目的自定义 `human_gate` 使用运行记录中的 `pendingGateChallenge.challengeId`，PRD 使用 `prdApproval.challengeId`。旧客户端可省略令牌。服务核对运行、检查点、工作流图与版本，重复使用或版本不符返回 `409`。存量项目的 `meeting` 批准也执行 `validatePrdDecision`。 |
| `POST /api/projects/:projectId/runs/:runId/control/retry-node` | 提交 `{nodeId,feedback?,modelUsageConfirmed:true}`。对暂停或失败的新建项目，从选定步骤恢复并撤销相关下游结果及审批。除单独重做 `release` 外，需要再次授权。运行中、待审批和已交付版本不能直接重试。新建项目重试事件的 `stageId` 是目标，`retryFrom` 为重试前唯一明确的中断节点，多候选时为 `null`。历史事件可能缺少该字段。存量项目沿用工作流状态机（重试 `release` 前同样实时校验工作区与前置证据，不满足返回 `409`）。 |
| `POST /api/projects/:projectId/runs/:runId/control/rollback` | 调用 Git Worktree 非破坏性回滚至指定检查点（`{checkpointId}`），自动把失败现场存至 `refs/taskflow-rescue/...`，并将已完成状态降级为 `paused`、清空旧 `testResult`/`review`/`releaseVerification`/`mergedBranchInfo`、重置 `api_test`/`e2e_test`/`review`/`release` 轨迹为 `pending`，返回 `{run,rescueRef,restoredCommitSha}`。 |
| `POST /api/projects/:projectId/runs/:runId/control/merge-branch` | 实时复检隔离工作区并校验前置发布条件（含已通过 `release` 及与当前提交/代码树/干净工作区/白名单命令/运行环境/回滚后 `rollbackId` 绑定的仓库测试证据，缺失或漂移返回 `409`）后，将存量仓库候选分支以 `--no-ff` 安全合并回本地宿主仓库；宿主工作区脏或存在冲突时自动 `git merge --abort` 并返回 `409`，成功返回 `{run,merge:{merged,mergeCommitSha,targetBranch,branchName,mergedAt}}`。 |

### 节点验收依据

新建的 Agentic 运行记录 `nodeEvidenceVersion: 1`。在运行详情或完整的 `GET /api/projects/:projectId/runs/:runId/automatic-delivery` 中读取 `nodeTraces[节点 ID].evidence`。执行中或刚重试的节点可暂时没有记录。旧记录沿用原有校验，不能把缺失的记录解释为验收通过。

| 字段 | 含义 |
| --- | --- |
| `nodeId`、`kind`、`attempt`、`verifier` | 节点、检查类型、本轮尝试和核验方。入口的 `expectedNodes` 保存本次应验节点。 |
| `status`、`reason`、`checks[]` | 总结论、原因与逐项的 `id / label / status / detail`。状态为通过 `passed`、失败 `failed`、证据不足 `missing`、待裁决 `awaiting_human` 或不适用 `not_applicable`。 |
| `requirementsHash`、`workflowHash`、`clauseIds`、`inputs`、`references` | 原始需求、流程版本、可追踪的条款编号、上游依据及本轮产物。文件通过 `name` 和 `sha256` 引用。 |
| `candidateCommit`、`sourceHash`、`archiveHash`、`approvalHash`、`attemptHash` | 按节点和项目类型绑定候选版本、源码、交付包、审批和本轮验收结果。 |
| `digest` | 执行记录与验收依据的一致性摘要，用于检查记录变化，不提供数字签名认证。 |

重试从新一轮收集证据。可选节点被关闭时记录未覆盖原因，必验项缺失、过期或未经确认会阻止放行。关闭浏览器的诊断运行可以生成报告，不能作为 Web 交付通过的依据。已完成的运行仍应读取 `downloadReady` 或 `downloadAvailable` 判断当前能否交付。下载、预览、清单和存量项目合并会复核所引用的文件，验收文件缺失或摘要不符时拒绝请求并返回 `409`。

### 从测试报告提交返工

在 `control/retry-node` 的原请求上可选传入 `reportSelection: { revision: string, keys: string[] }`。工作台从完整节点结果经 [currentTests](../lib/agentic/reports/test-results.mjs) 取得版本和失败行标识。提交时需提供非空 `feedback` 及 `modelUsageConfirmed: true`。服务端根据本次运行重新提取选中的失败项，校验版本、节点与影响范围。意见和自动附加的失败摘要合计不得超过 4000 字符。无效输入返回 `400`，结果变化、非失败项或回退范围不足返回 `409`。

检查点重试获准后，同一次状态保存会将 `{ target, note, keys, at, sourceUpdatedAt, before }` 追加到运行详情的 `testReworks`。其中 `before` 保存测试层统计、用例结论和错误摘要，供刷新后与新结果比较。普通节点重试无需传此字段。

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


旧版接口与候选设计见[历史接口记录](archive/API-before-sprint.md)。

## 已知边界与范围外说明

交付范围为零依赖 Node 小型 Web 应用的自动交付。控制器运行在单机，本地 JSON 为项目主存储，SQLite WAL 提供索引和台账镜像。模型凭据使用本机同目录对称加密以避免明文存储，能读取密钥和密文的主体仍可解密。需求会议使用多角色并发调用。新建项目默认由一名独立审查员在 API 和 E2E 之后审查，每轮一次。

沙盒用例受平台、执行器及 `TASKFLOW_TEST_REAL_SANDBOX` 开关约束。任务卡列出的 12 项跳过是环境相关记录，每次回归按 TAP 日志分别登记跳过项和原因。已实现的接口与浏览器场景用于功能验收，压力与负载测试另需工作负载和独立环境。排程采用完成到开始（FS）关系，本期不建模其他依赖类型。需求到设计的确认由 PRD 和设计评审承担，本期没有单独的 SDR 角色与签核。团队按模块并行开发，并用带记录的异步 PR 交叉评审覆盖本期协作，无单列的结对编程或走查环节。进度用 WBS、甘特图和计划与实际对比，冲刺没有每日采集剩余故事点用于 Scrum 燃尽图。PRD 语义核验、HTTP/Playwright AST 反放宽冻结与静态安全检查均属有界确定性规则，仅拦截匹配模式内的冲突或弱化，不构成无遗漏语义证明。
