# 当前实现结构

## 主管调度和候选版本

[分阶段工作流](STAGE_COORDINATION.md)按业务目标组织会话任务。一个工程节点可以有多个开发阶段，多个工程按前件和凭据逐项批准。[会话控制器](../lib/agentic/assistant/development.mjs)核对工程输入与交付，[阶段调度器](../lib/agentic/workflow/stage-coordinator.mjs)持有阶段、执行权和版本指针。模型与工具只接收独立工作副本。

运行记录里的 `coordination` 是展示用的状态摘要。恢复依据是私有检查点、调用台账和可核对的 Git 提交。受管工程的分支与 Taskflow 平台仓库分离。当前版已用固定模型回执离线验证。

- [分期与并发估计](../lib/agentic/workflow/stage-capacity.mjs)和实际派发共用冲突与优先级规则。调度器按事件持久化在途人数和验收交叠，已通过阶段才能更新稳定版。
- [测试计划补全](../lib/agentic/review/coverage-repair.mjs)只追加能匹配具体缺口的行。设计评审对最终计划重新执行覆盖检查、通道检查和独立 QA 投票。
- [工具回执解析](../lib/core/managed-reply.mjs)在执行前校验整批请求。[开发轮次](../lib/agentic/coder/reply-correction.mjs)仅接受受控入口确认的零执行错误。[主管交接](../lib/agentic/workflow/stage-corrections.mjs)处理重复拒收和可辨认的停滞，沿用写入范围、父版本和轮次余量。用量台账保留拒收事件的已知用量。

## 通用会话与执行层

[分工、上下文与返工](AGENT_CONTEXT.md)列出桌面确认、交付上下文、工具回执、版本绑定和独立验收的衔接。

[能力目录](../lib/agentic/assistant/catalog.mjs)按权限和实测环境裁剪动作。[任务图](../lib/agentic/assistant/router.mjs)调度本地步骤和限额协作者，按[节点约定](../lib/agentic/assistant/routing-plan.mjs)保留失败历史和上游依赖。[运行器](../lib/runtime/isolated-program.mjs)按次创建临时副本，程序输出经常规文件校验进入台账。[程序复验](../lib/agentic/assistant/gates.mjs)、[数据核对](../lib/agentic/assistant/criteria.mjs)及[复核记录](../lib/agentic/assistant/worker-proof.mjs)共同参与交付判断。[跨领域评测](../scripts/benchmark-core.mjs)在交付侧另行读取 ZIP 并评分。详见[执行和验证指南](AGENT_CORE.md)。

[默认聊天入口](../frontend/desktop/assistant/quick.ts)在本机核对实际服务、目录、附件指纹与权限。点击发送时，工作台先建立会话，再核对刚才展示的范围、为本条消息取得一次性执行凭据并启动。用户主动指定条件时才打开详细确认框。执行方变化、目录不一致或附件被替换都会阻止本次发送。

[对话状态](../lib/agentic/assistant/dialog.mjs)把托管模型的结构化问题与原生工具 `ask` 汇合到同一个待答轮次。回答时复核输入版本，沿用草稿和验证条件，追加用户回答与新附件并按剩余授权继续。只有从未绑定目录且没有已有输入、候选或引用的提问允许首次补目录。原生答复预览只在活动回合内可见，工具执行、暂停或结束时清除。

桌面默认从[会话组件](../frontend/desktop/assistant/session.ts)经[主进程](../desktop/assistant.mjs)进入[会话控制器](../lib/agentic/assistant/hub.mjs)。控制器将实际目录、模型、协作权限、附件指纹、请求额度和交付检查绑定到一次确认。[执行循环](../lib/agentic/assistant/loop.mjs)按工具结果选择下一步，也可以委派带文件范围的子任务。各子任务独立保存候选稿，主任务显式纳入后重新验收。完成状态、调用记录和文件内容进入独立的 [SQLite 台账](../lib/agentic/assistant/ledger.mjs)。

原生 Codex 通过[会话适配器](../desktop/cli/lead.mjs)与动态工具执行，托管 API 和 CLI 通过结构化动作调用相同的[工具实现](../lib/agentic/assistant/tools.mjs)。[专业流程](../lib/agentic/assistant/workflows.mjs)可按需调用下方的离线资料引擎，也可提出待批准的软件任务。开发流程的审批、测试与交付继续使用各自的凭据。具体决策和重启边界见[通用会话指南](UNIFIED_AGENT.md)。

## 调度和资料作品

[Router](../lib/agentic/workflow/router.mjs) 给已有[软件工作流](../lib/agentic/workflow/scheduler.mjs)记录逐步路由，保持拓扑顺序和原审批。对于桌面端的[资料创作](WORKSPACE_AGENTS.md)，[任务定义](../lib/agentic/workspace/tickets.mjs)规定依赖和可写范围，[引擎](../lib/agentic/workspace/engine.mjs)根据已验收的结果分批扩展子任务。[工作区](../lib/agentic/workspace/hub.mjs)与[证据存储](../lib/agentic/workspace/store.mjs)按目录隔离历史。两条路径复用桌面角色解析，资料作品另有固定渲染器与离线包验收。

## 运行入口

本机服务由 [server.mjs](../server.mjs) 装配。项目的 HTTP 入口分别连接[项目路由](../lib/server/routes-projects.mjs)和[交付路由](../lib/server/routes-agentic.mjs)。前端由 [vite.config.mjs](../vite.config.mjs) 构建四组入口，包括[桌面会话](../frontend/desktop/index.tsx)、主工作台 [studio/index.tsx](../frontend/studio/index.tsx)（挂载于 [index.html](../public/index.html) 并渲染 [App.tsx](../frontend/studio/App.tsx) 的四工作区与侧栏「工作流配置」）、设置页 [settings/index.tsx](../frontend/settings/index.tsx)（`/api-settings.html`、`/agent-settings.html`）以及工具页 [tools/index.tsx](../frontend/tools/index.tsx)（`/factory.html`、`/team.html`）。

[桌面主进程](../desktop/main.mjs)通过[预加载桥接](../desktop/preload.cjs)提供窗口、通知与目录操作。[子进程](../desktop/host.mjs)在随机回环端口启动独立控制器，复用项目存储和工作流。主管咨询与命令入口分离，详见[桌面端说明](DESKTOP.md)。

[CLI 目录](../desktop/cli/catalog.mjs)识别本机程序并提供不含路径的状态。主进程确认目录后，[终端会话](../desktop/cli/sessions.mjs)按项目管理伪终端和短期回看缓存。[角色适配器](../desktop/cli/model.mjs)单独通过标准输入传送请求，解析完整回执并按本轮工具列表校验。原有工作流负责执行工具和验收。

桌面端[执行选择](../frontend/desktop/WorkflowControls.tsx)通过[运行路由](../lib/server/routes-agentic.mjs)绑定到单次运行。[模型解析](../desktop/cli/workflow.mjs)按角色读取快照，既有 API 与托管 CLI 沿用原编排。选中原生 Agent 后，[编码适配器](../desktop/cli/native-coder.mjs)按所选提供方启动 [Codex App Server](../desktop/cli/app-server.mjs) 或 [Antigravity CLI](../desktop/cli/antigravity.mjs)，在[工作区副本](../desktop/cli/native-workspace.mjs)内使用原生工具。只有通过范围、格式和冲突检查的文件变更可进入候选项目。测试、独立评审、人工审批和交付仍由 Taskflow 负责。

[交付编排](../lib/agentic/delivery.mjs) 调用[模型适配](../lib/agentic/llm.mjs)、[编码](../lib/agentic/coder.mjs)和[验收](../lib/agentic/acceptance.mjs)。项目记录的存储和索引分别位于 [store.mjs](../lib/core/store.mjs) 与 [sqlite-store.mjs](../lib/core/sqlite-store.mjs)。

HTTP 与 SQLite 验收使用平台的 Node 测试进程。[浏览器用例编排](../lib/agentic/acceptance/playwright-agents.mjs)通过[官方测试 MCP 服务](../lib/agentic/acceptance/playwright-session.mjs)分别执行计划、生成和失败现场调试。[Playwright Test 运行配置与报告读取](../lib/agentic/acceptance/playwright-native.mjs)供正式验收和[交付包复验](../lib/agentic/delivery/archive.mjs)共用。每条浏览器用例通过原生夹具获得独立数据库和浏览器上下文。

## 需求与设计

[会议记录](../lib/agentic/nodes/meeting-evidence.mjs)同时保存可阅读的 PRD 和结构化需求规格。审批、设计节点输入以及交付包使用同一轮记录。PRD 条目的语义核验由 [evidence-grounding.mjs](../lib/agentic/evidence-grounding.mjs) 与 [evidence-semantics.mjs](../lib/agentic/evidence-semantics.mjs) 仅依据实际引用的 `sourceSegments` 和显式 `revisionFeedback` 执行（不采用 `sourceBasis` 自证），检查极性、动作排他、角色归属、数据范围、顺序与数值边界冲突并归类为 `verified`/`needs_review`/`unsupported`/`conflicted`/`unverified`；静态规则仅覆盖有限语言模式，不替代人工语义复核。[本地转换](../lib/agentic/spec/requirements.mjs)只读数据，浏览器、[命令行](../scripts/derive-design.mjs)和控制器共用这套函数。功能条款形成逻辑模块。场景形成应用服务，服务按明确引用依赖一个或多个模块。场景步骤决定交互顺序。验收标准形成前提、触发和预期结果，非功能需求形成质量约束。

[设计节点](../lib/agentic/nodes/spec.mjs)和存量仓库流程复用[版本核对与条款映射](../lib/agentic/spec/design-basis.mjs)。原文登记时保留原文中的显式编号，讨论模式由详细设计返回对应的 PRD 编号。缺失引用保留待核对状态。只有详细设计阶段确定具体路由和数据结构。

[全流程 DAG 画布](../frontend/studio/dag/DagCanvas.tsx)按[调度拓扑](../lib/agentic/workflow/topology.mjs)和执行节点记录展示进度，支持缩放语义精简与关键路径切换。新建项目的验收处理器依次执行 HTTP、浏览器和审查。需求规格只显示文档状态，重试来源不明确时只显示目标。[任务编排视图](../frontend/studio/TaskDagView.tsx)整合全流程 DAG、甘特排期、任务清单与文档，用例靠显式编号关联。

## 运行与恢复

- [会议](../lib/agentic/nodes/meeting.mjs)把原文片段、各席提案、交叉质疑、表决与 PRD 基线交给[会议视图](../frontend/studio/MeetingRoom.tsx)。当开启 `requirePrdApproval` 或 [requirements-context.mjs](../lib/agentic/requirements-context.mjs) 检出空范围、席位解析失败、反对票/缺票或非 `verified` 需求依据时，暂停等待人工确认；带阻塞批准必须填写非空说明。后续每步按本次分工取用已定范围、排除项和验收条件。
- 可执行工作流与审批绑定：绿地图经 [greenfield-compiler.mjs](../lib/agentic/workflow/greenfield-compiler.mjs) 编译执行计划并由 [delivery.mjs](../lib/agentic/delivery.mjs) 严格调度；内置节点角色固定，自定义节点仅支持串联在编码前、`coding→api_test` 或 `review→release` 且开启 `requireHumanApproval` 的 `human_gate`（[human-gate.mjs](../lib/agentic/nodes/human-gate.mjs)），验收段内需在 `api_test`/`e2e_test`/`review` 上直接启用门禁。[approval-guard.mjs](../lib/agentic/delivery/approval-guard.mjs) 将审批和检查点绑定至 `runId`、一次性 `challengeId`、`workflowGraphHash` 与锁定版本，拒绝跨版本或重复消费。存量模式支持自定义 `checkpoint`（编码后）与 `human_gate`，未绑定 `task` 与已启用的独立 `e2e_test` 按 fail-closed 拦截。
- [检查点](../lib/agentic/delivery/checkpoint.mjs)绑定候选提交、源码指纹、测试策略（`agentic-acceptance-playwright-v8`）和脚本。中断时保留增量提交（支持单任务与并行批次增量恢复）、未完成任务草稿和已经调试的场景。重做接口测试会复跑下游，重做浏览器测试可保留同一版本的 HTTP 结果，仅重做审查可复用两类测试记录。已交付版本另开迭代。存量回滚（[controls.mjs](../lib/agentic/workflow/controls.mjs)）会降级已完成运行并清空旧测试/审查/发布记录，[brownfield-verification.mjs](../lib/agentic/workflow/brownfield-verification.mjs) 白名单解析仓库测试命令（不静默回退 `npm test`），要求 `release`/`merge-branch` 前的实测结果绑定 `command`、`commitSha`、`treeSha`、干净工作区、运行环境及回滚后的 `rollbackId`/时间戳。
- 渐进式多 Dev 并行与跨模块契约护栏：规划阶段通过 [parallel-plan.mjs](../lib/agentic/coder/parallel-plan.mjs) 标注 `foundation`/`module`/`integration` 角色并静态评估钻石型并行可行性（阻断共享入口与重叠写入路径）；绿地编码在复杂档位或显式配置 `maxParallelDevs`（2–3，默认轻/中型为 1）时，由 [parallel-layer.mjs](../lib/agentic/coder/parallel-layer.mjs) 在轻量隔离目录并发执行互斥中间层、禁用并行逃生写边界、以 `Promise.allSettled` 保留局部成功并对失败子任务自动降级单 Dev 串行补完；合并后由 [contract-check.mjs](../lib/agentic/coder/contract-check.mjs) 执行零 LLM 跨模块导入/导出与路由对齐检查并将诊断交给单 Dev 集成层；存量多 Worktree（[parallel-coder.mjs](../lib/agentic/parallel-coder.mjs) 与 [git-worktree.mjs](../lib/runtime/git-worktree.mjs)）支持全层调度、Windows 215 字节 `$GIT_DIR` 短路径防御与失败 Worker 串行恢复；Docker 多技术栈执行（[docker-runtime.mjs](../lib/runtime/docker-runtime.mjs)）通过并发信号量限制同机容器并发数。
- [接口夹具](../lib/agentic/acceptance/harness-source.mjs)向断言提供应用的原始 Cookie 名与属性，传输时沿用运行时的隔离前缀。重启保留当前作用域，重置更换作用域。独立执行统计每个用例的请求数、时延以及未执行项。测试修订受 [http-ast-guard.mjs](../lib/agentic/acceptance/http-ast-guard.mjs)、[http-semantic-freeze.mjs](../lib/agentic/acceptance/http-semantic-freeze.mjs)（经 [http-intent-policy.mjs](../lib/agentic/acceptance/http-intent-policy.mjs) 仅放行审查明确授权的路由修正）及 [playwright-semantic-freeze.mjs](../lib/agentic/acceptance/playwright-semantic-freeze.mjs) 约束；两者均为有界 AST 静态规则（有限常量追踪与 6–12 层辅助函数内联），不证明动态等价无遗漏。RTM（[matrix-verification.mjs](../lib/agentic/reports/matrix-verification.mjs)）按当前候选版本与通道（API / 桌面浏览器）核对矩阵行，拒绝跨版本、跳过与零请求 HTTP 用例。
- 预算恢复与审查分片：[context-budget.mjs](../lib/agentic/context-budget.mjs) 在每次调用前对 `used + reserved + est <= maxTotalInputTokens` 做并发原子预留，失败释放（有实际用量仍记账）；[usage-journal.mjs](../lib/agentic/delivery/usage-journal.mjs) 按序追加 `model-usage.jsonl` 并配合检查点台账在恢复时还原累计用量。[review/sharding.mjs](../lib/agentic/review/sharding.mjs) 按行号及超长单行字符偏移切分源码与补丁以贴合 `review_shard` 预算，分片不全或截断时标为 `incomplete` 并输出 `unreviewedScope`。
- [节点详情](../frontend/studio/NodeInspector.tsx)区分上游交接与实际模型请求。近期摘要放在运行记录，较早的摘要进一步压缩。[本机调用记录](../lib/agentic/delivery/prompt-archive.mjs)按运行保存压缩后的脱敏文本，读取时校验指纹。完整记录可能仍含需求内容，不应将数据目录上传或对外共享。
- [发布检查](../lib/agentic/delivery/release-policy.mjs)汇总单元、HTTP、桌面端到端、干净目录复验、核心需求与审查结果。历史包复验（[archive.mjs](../lib/agentic/delivery/archive.mjs)）仅接受受信任外壳变体（[web-shell-variants.mjs](../lib/runtime/web-shell-variants.mjs)：`canonical-lf`、`legacy-crlf`、`legacy-windows-sandbox-lf`）与匹配的原生夹具（含 `PREVIOUS_POLICY_HASH` 下未修改 v6 夹具），始终使用宿主夹具执行；冷启动跳过或解压复验失败均撤销交付资格。零模型复验会同步报告、运行记录及归档校验值。

版本演进和已替换设计见[历史设计说明](archive/PROTOTYPE-before-sprint.md)。
