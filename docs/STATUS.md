# Taskflow 状态与交接

## 规格覆盖与非 Web 创建修复（本地分支）

- 纯进度、测试汇报及交付指令在 `handoffClauses` 中单列，依据规格摘要和 PRD 决策核对。功能、约束和混合句继续参与业务门禁。规格存在时，仅已关联的 PRD 条目补充正文证据，兼容旧字段 `detail`。边界场景可补充行为证据。
- 新项目规格出现遗漏时，在同一次节点运行内定向补齐一次，仍有遗漏则失败。增量项目按现有返工预算执行，同一批遗漏重复出现时停止派工。手动开启新一轮不共享内存中的尝试集合。
- 创建接口仅在未指定应用配置时根据正文推断 CLI、Worker/ETL、SDK 或静态前端，未识别时保留默认全栈配置。历史项目不会自动迁移。关键词识别可能需要人工指定技术栈。
- CLI 验收和 ZIP 复验共用文件断言。仓库文件使用 `expectedProjectFiles`，命令输出使用 `expectedFiles`。旧格式根目录 README 和 package.json 默认检查仓库，要求命令生成同名文件时指定 `scope: "runtime"`。文档内容断言不能证明自动化测试已运行。
- 离线回归见 [规格与交付](../tests/spec-handoff.test.mjs)、[增量返工](../tests/brownfield-auto-rework-all-stages.test.mjs) 和 [应用配置](../tests/multi-stack-engines-and-runtime.test.mjs)。

## 2026-12-21 L5 架构升级：人机高频微调、大仓流式 Worktree、多原生 CLI 与常驻记忆双向同步、Compose/Merge Queue/自动化中枢与性能基线

- **统一修订与人机高频微调（追 Orca）**：新增 [candidate-revision.mjs](../lib/agentic/workflow/candidate-revision.mjs) 与 [micro-iterate.mjs](../lib/agentic/workflow/micro-iterate.mjs)，接入 [controls.mjs](../lib/agentic/workflow/controls.mjs) 与 [routes-automation.mjs](../lib/server/routes-automation.mjs)。微调前写入 `mutation_pending` 意图并校验服务端签发的一次性 `confirmedScopeId`，变更后自动作废下游旧验收/审查/发布凭据、保留 `nodeEvidenceVersion` 与原始需求，局部校验（`targeted`）标记 `releaseEligible: false` 且严禁直接发布或合并。预览端 [preview-inspector.mjs](../desktop/preview-inspector.mjs) 与 [preview-server.mjs](../desktop/preview-server.mjs) 实现 nonce+同源+同帧隔离的 DOM 元素点选（敏感字段脱敏），前端 [PatchViewer.tsx](../frontend/desktop/PatchViewer.tsx)、[FileWorkbench.tsx](../frontend/desktop/FileWorkbench.tsx)、[Engineer.tsx](../frontend/desktop/Engineer.tsx) 支持 Diff 行级批注队列与 Design Mode 上下文一键注入微调指令。
- **大仓流式 Worktree、安全删除/重命名与依赖共享（追 Orca & Harnessless + L5 卡点 #1）**：新增 [execution-workspace.mjs](../lib/runtime/execution-workspace.mjs)、[workspace-change-set.mjs](../lib/runtime/workspace-change-set.mjs) 与 [worktree-deps.mjs](../lib/runtime/worktree-deps.mjs) 并接入 [native-workspace.mjs](../desktop/cli/native-workspace.mjs) 与 [project-manifest.mjs](../lib/runtime/project-manifest.mjs)。以流式磁盘投影替代全量 64 MiB/10,000 文件内存复制，不向执行目录暴露宿主 `.git`/密钥；支持内容哈希差异、双端 `canWrite` 校验的原子删除与重命名（失败全量回滚，旧 `collectChanges` 默认保持 `allowDeleteRename: false`）；`worktree.sharedPaths` 需经仓库外 `DependencyGrant` 授权并禁止可写宿主软链，仅允许 `isolated-copy` / `readonly-cache` 与宿主 sentinel 完整性核验。
- **多原生 CLI 与常驻 Bot Markdown 双向同步（追 Harnessless）**：新增 [executor-registry.mjs](../desktop/cli/executor-registry.mjs)、[claude.mjs](../desktop/cli/claude.mjs)、[pi.mjs](../desktop/cli/pi.mjs)、[gemini.mjs](../desktop/cli/gemini.mjs) 并接入 [native-coder.mjs](../desktop/cli/native-coder.mjs)、[workflow.mjs](../desktop/cli/workflow.mjs) 与 [StepModels.tsx](../frontend/desktop/StepModels.tsx)，将 Claude Code / Pi / Gemini CLI 提升为原生执行器并实施硬工具限制与隔离矩阵，同时保持历史配置的默认托管语义不变。新增 [bot-markdown-codec.mjs](../lib/agentic/memory/bot-markdown-codec.mjs)、[bot-markdown-sync.mjs](../lib/agentic/memory/bot-markdown-sync.mjs) 并在 [project-memory-store.mjs](../lib/agentic/memory/project-memory-store.mjs)、[routes-roster.mjs](../lib/server/routes-roster.mjs)、[ResidentBotsPanel.tsx](../frontend/desktop/ResidentBotsPanel.tsx) 实现 SQLite 与 `.taskflow/bots/*.SOUL.md` / `*.MEMORY.md` 三路同步、冲突/误删防覆盖与越权字段剥离。
- **多服务 Compose、Merge Queue、自动化中枢、远端 SSH Worker 与压测基线（L5 卡点 #2–#4）**：新增 [compose-policy.mjs](../lib/runtime/compose-policy.mjs) 与 [compose-runtime.mjs](../lib/runtime/compose-runtime.mjs)（fail-closed 安全策略 + 全端口重写为 `127.0.0.1:0` + `down -v` 幂等清理）；新增 [merge-queue.mjs](../lib/agentic/workflow/merge-queue.mjs)（SQLite 持久队列 + `fencingToken` + 合并后独立回归 + 目标分支 CAS 防静默推进）；新增 [automation-hub.mjs](../lib/integrations/automation-hub.mjs)、[github-webhook.mjs](../lib/integrations/github-webhook.mjs)（原始字节流 HMAC-SHA256 + `<!-- taskflow-bot -->` 防环）、[github-publisher.mjs](../lib/integrations/github-publisher.mjs)、[remote-worker.mjs](../lib/runtime/remote-worker.mjs)（加固 SSH 参数 + 远端产物视为不可信输入且强制宿主复验）与轻量常驻守护进程 [taskflow-daemon.mjs](../scripts/taskflow-daemon.mjs)；[web-runtime.mjs](../lib/runtime/web-runtime.mjs) 增加可校验 `maxResponseProtocolBytes`（默认保持 4 MiB，上限 256 MiB），配合 [perf-harness.mjs](../lib/agentic/acceptance/perf-harness.mjs) 区分平台限流（`inconclusive`）与业务延迟回归。
- **本轮验证范围与边界**（分支 `feat/l5-architecture-upgrades`，基于 `5053c38c`）：
  - 新增 4 组自动化测试（[l5-worktree-and-changes.test.mjs](../tests/l5-worktree-and-changes.test.mjs)、[l5-native-cli-and-markdown.test.mjs](../tests/l5-native-cli-and-markdown.test.mjs)、[l5-compose-perf-remote-automation.test.mjs](../tests/l5-compose-perf-remote-automation.test.mjs)、[l5-end-to-end-invariants.test.mjs](../tests/l5-end-to-end-invariants.test.mjs)）**14/14 全部通过**；`npm run check`（前后端 TypeScript + 676 脚本语法 + 159 文档链接）与 `npm run lint`（变更文件 0 警告）通过；全量 `npm test`（含 `npm run ui:build` 与 215 份测试文件 1489 用例）中，发现并修复 1 处 `candidate-revision.mjs` 回滚清空 `trace.artifacts` 回归（`tests/se-c-brownfield-rollback-persistence.test.mjs` 复测 **5/5 通过**），`tests/agentic-workbench-browser.test.mjs` 单独复测 **2/2 通过**，仅余 1 项与本分支无关的基线已有断言漂移（`tests/performance-optimizations.test.mjs:169`，基线 `5053c38c` 原 prompt 为 `SHALLOW, WIDE vertical-slice DAG` 而旧正则为 `/SHALLOW, WIDE DAG/u`），39 项环境条件测试按原约定跳过。
  - **未实测项（诚实边界）**：真实 Docker Daemon 多容器启停、真实远端 SSH 宿主机、真实已安装 Claude/Pi/Gemini CLI 付费模型调用及真实 GitHub 公网 Webhook 回调均未在本轮离线环境执行，当前仅通过真实临时 Git 仓库、真实 SQLite、本地 HTTP/HMAC 与确定性进程/网络桩完成架构与安全不变量验证。

## 2026-12-21 Unity 批处理键盘输入

- 在空目录生成使用 Input System 的工程时，PlayMode 测试程序集引用 Unity.InputSystem 并包含 TaskflowBatchInput.cs。仅编辑器批处理、启用新输入系统时，在场景加载前设置 IgnoreFocus 和 AllDeviceInputAlwaysGoesToGameView。保持输入更新阶段、测试断言和交互运行的焦点设置不变。既有项目不自动改动。
- Unity 6000.6.5f1 与 Input System 1.19.0 下，投篮任务的按键事件曾进入 Editor 而非 Dynamic。仅设置设备目标时仍复现，加上忽略窗口焦点后通过两次投篮及复位同帧用例。模板回归见 tests/unity-bootstrap.test.mjs。

## 2026-12-20 主管增援和拆卡

- 默认目录模式的主管可以用 specialists 提出本轮所需的开发岗位。岗位使用原有隔离 Worker 和同一模型配置，不增加工具或目录权限。独立诊断席提供意见，开发仍须通过独立测试与审查。
- 初次派工可用 delegate 把原任务中的独立文件分给其他岗位。保留原规划，执行卡记录在 brownfieldState.directorCards，后续任务依赖所有拆出的卡。禁止重复路径、跨卡取文件和更换锁定负责人。需要先后顺序时应重新规划。
- 原提交有明确验证缺口且可补证时，从已有的静态页面和 Node 函数验证能力中选择，不能只重复审查。针对同类重复失败，主管可让新岗位在原有文件范围内接手，交接包含独立诊断意见。
- tests/director.test.mjs 覆盖限制与选择，tests/company-supervisor.test.mjs 用临时 Git 工作区核对拆分、并发执行及合并顺序。

## 2026-12-20 桌面默认目录主管调度

- 在桌面选择目录和模型，使用默认持续返工配置，无人工门、已保存工作流草稿、锁定版本或预设时，新运行写入 dispatchPolicy=supervisor-v1。旧运行、显式工作流和无目录的应用生成仍走原调度。
- 每次从满足依赖的动作中选择下一步。主管可决定是否开会、写规格和做设计评审，可打回计划、决定并行人数和按故障派工。仅有一个合法动作时由控制器执行，不调用模型。已提出的设计阻塞不能跳过。跳过记录、测试、独立审查和发布证据由控制器核验。
- 在运行 JSON 查看 brownfieldState.directorLog 的 choices、action、reason、head 和 recoveryLog 中的实际指派。director-decision-N.json 记录单次选择。遇到已核实的验证缺口，可给无依赖 Node 导出函数补独立断言，或给根目录 index.html 静态页补浏览器验证。补证后仍须复审。
- 回归入口为 tests/director.test.mjs、tests/brownfield-auto-rework-all-stages.test.mjs 和 tests/independent-behavior.test.mjs。模型选择、交付成功率须单独实测。

## 2026-12-20 桌面会话回收站与最近目录

- 鼠标移到左侧会话，点击垃圾桶，确认后移入回收站。可在会话标题旁的回收站恢复。运行中的任务需先暂停。回收站从桌面侧栏、搜索和默认启动选择中排除会话，仍保留工作台项目、关联目录、运行记录及交付物。
- 输入框下方的“最近目录”保留最近选择的 20 个目录，首次从已有目录关联补录。选择记录可重新关联，移除记录不改变任何现有绑定，也不会删除磁盘文件。目录不可访问时保留原关联。
- 运行 `node --test tests/desktop-history.test.mjs` 核对持久化与异常路径。运行 `npm run ui:build` 后执行 `node desktop/session-history-smoke.mjs`，在临时配置中验证删除、取消、重启、恢复、目录复用和移除。

## 2026-12-20 上下文与阶段消耗

- 桌面 Codex 的一次工单调用可能产生多次模型请求。面板分别展示工单轮次、已观测请求数、单次输入峰值、累计输入和未缓存输入。峰值使用逐步用量事件，重复事件不累加。缺少分步记录时，原生累计输入不参与项目峰值，预算仍按本轮总量结算。
- 对有原始分步记录的已完成运行，可在本地存储的 usage-history 目录提供按运行 ID 命名的 JSON 校正记录。回执摘要和数量必须匹配。校正只用于读取，不改原始回执、预算、发布证据或历史报告。未匹配项保留原值。
- 并行开发按工单路径提取记忆和相关文件清单。长需求压缩优先保留本卡关联条款。开发席做定点自检，集成后由主机执行全套验收。复审继续通过同一运行的已完成快照计算差异。首次送审时，新增文件补丁仅在内容与随附源码完全一致时折叠为路径引用。

## 2026-12-20 桌面后台执行与交付

- Taskflow 默认以临时 Codex 会话执行后台任务，不恢复旧 Codex 席位。项目记忆由本机 SQLite 提供，开发席额外取同一项目、同一运行、同一席位上次工单与本次授权重叠的文件名。独立评审不继承这份交接。旧会话不会由程序自动删除。用量优先按本轮增量登记，无法确定的部分保留未知。
- 返工时主管可一次召回多张原卡，也能提前调度尚未开始的负责人。调度前检查依赖环，保留每张卡的文件范围。工作台按本次实际依赖展示。
- 从空文件夹初始化的 Unity 工程明确要求交付 Windows 程序时，验收阶段从候选提交单独构建，启动游戏并检查窗口画面。游戏窗口会短暂显示。Unity 6 可能重写六类已列明的渲染与项目设置文件，前后哈希保存在 windows-player.json。其他已跟踪的构建输入如发生变化则中止。源码工作区不接收构建时的改写。
- 评审和发布复核提交、运行包、主程序与截图哈希。交付总览提供 Windows.zip 位置。窗口画面只证明启动和渲染，玩法、物理和导出仍按独立验收项验证。

## 2026-12-20 从空文件夹启动 Unity

- 桌面端选空文件夹后输入“用 Unity 做一个三维海上吊装仿真，载重可以调节”，按正常入口开始开发。完整工作台可选择本地文件夹，填写绝对路径后直接启动。“检测仓库”只检查已有 Git 仓库。新建 Web 流程不触发 Unity 初始化。
- 明确写 Unity 或 2D、3D 游戏与仿真可自动识别。二维或横版使用 2D 模板，其他默认 3D URP。只在空目录创建，不重建已有项目，既有仓库仍在独立工作树中开发。使用新的空文件夹时可避免之前的 Git 文件、IDE 配置或其他隐藏文件影响判断。
- Windows 需要 Git、Unity 6 正式版、对应官方模板、本机 Unity CLI 和可用许可证。默认选择 Hub 中匹配模板的最高正式版本，也可通过 UNITY_EDITOR_PATH 和 UNITY_CLI_PATH 指定。首次导入会从 Unity 包管理器解析依赖。请等初始化完成后再使用该文件夹，期间无需开启原工程。
- 首次导入在临时工程完成，锁定包和渲染设置后生成本地 main 基线。注册工程内的测试和只读状态检查，不改全局 MCP 配置。场景入构建列表与运行加载仅为基础回归。主管按原需求补充实际功能测试，验收通过后按现有发布流程查看独立候选分支。启动目录的首个提交仅是起始工程。
- 入口位于 lib/runtime/unity-bootstrap.mjs，测试模板位于 lib/runtime/templates/run-unity-tests.mjs。运行 node --test tests/unity-bootstrap.test.mjs 验证意图、已有目录保护和初始化。具备本机编辑器与 CLI 时该测试会在临时目录实际导入工程。

## 2026-12-20 本地仓库无人值守启动

- 桌面和工作台启动本地仓库时默认不等待需求确认。会议存在反对票、缺票或依据存疑时，保存 meeting-dispute.json 和会议纪要，按项目需求原文重建规格基线并继续。原文覆盖检查、独立验收、模型用量授权和其他人工节点仍生效。勾选人工确认或使用已锁定的人工确认版本时保留等待。
- 本机 Unity 自动启动独立于持续返工设置。兼容配置只预检 CLI 和编辑器安装，执行仓库测试后才按候选版本启动隔离编辑器进行 MCP 验收。不要求先打开原工程。自定义或远程宿主维持原有连接检查。

## 2026-12-20 存量项目主管持续返工

- 没有已保存草稿、直接启动本地仓库交付时，默认启用持续返工。工作流编辑器切换到“存量改造”后可勾选“主管持续返工”，校验并锁定新版本。旧版本保留其原设置。首错停止、关闭自动返工、调用方指定的总返工上限和令牌预算优先。
- 启用后，验收发现不同故障可继续派工。同一故障轮次包含首次执行，默认 3 轮。相同故障交替出现也累计，重复时主管按受测提交读取任务范围内的源码，必要时请求更多文件片段。配置允许第 4 轮时，主管先征求独立诊断席意见。若只有临时锁或超时，原提交额外复验一次。无进展、候选变化、权限缺失、执行状态不明时保留现场并停止。
- 主管可在原团队内重新指定人员、拆卡、召回已完成的关联任务。既有审批、固定负责人、写入范围、受控测试与发布门禁保持有效。任务明细查看 company-dispatch.json，诊断与派工查看 supervisor-recovery.json。诊断依据来自失败输出和源码，复核线索本身不计通过证据。
- Windows 本地 Unity 项目可用已配置的绝对路径 unity.exe、stdio 的 unity-mcp 和只读状态工具。首项为 editor.status，另支持 script.recompile_status 和 console.status。按 ProjectVersion.txt 选择本地 Hub 编辑器，也可用 UNITY_EDITOR_PATH 指向绝对路径。仅对可信本地工程启用，Unity 导入会运行工程编辑器代码。使用临时目录导出受测提交的 Assets、Packages、ProjectSettings，随即检查版本、路径及快照字节，退出后清理。沿用 Git 快照大小与文件数上限。其他宿主沿用原预检流程。
- 回归入口为 `node --test tests/supervisor-recovery.test.mjs tests/company-supervisor.test.mjs tests/brownfield-auto-rework-all-stages.test.mjs tests/final-integration-e2e.test.mjs`。模拟模型只验证调度逻辑。实际项目交付仍以该次同版测试、独立审查和发布回执为准。

## 2026-12-18 P0 验收可信度修复、Codex 会话恢复与常驻 Bot 班底

- **P0 可信度止血与主链路接通**：[playwright-universal.mjs](../lib/agentic/acceptance/playwright-universal.mjs) 白屏/报错健康探针降级为 `L2_ENGINEERING`（`probeOnly: true`），新增真实交互式跨栈 E2E 执行器 `runUniversalInteractiveE2e`（执行点击/填表/持久化后才获 `L3_DOMAIN_ACCEPTANCE`）；[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs) 取消 `commands.e2e` 无条件标记真实浏览器，并接入公共契约冻结闸门（[contract-freeze.mjs](../lib/agentic/workflow/contract-freeze.mjs)）、监督器违规拦截（[worker-supervisor.mjs](../lib/agentic/workflow/worker-supervisor.mjs)）与事后边界核验（[executor-protocol.mjs](../lib/agentic/executors/executor-protocol.mjs)）；[mcp-verifier.mjs](../lib/runtime/mcp-verifier.mjs) 改为 fail-closed，拒收纯文本/零用例假通过；[brownfield-runner.mjs](../lib/agentic/workflow/brownfield-runner.mjs) 修正 [topology-router.mjs](../lib/agentic/workflow/topology-router.mjs) 入参与动作契约；基准套件将 Python `http.server` 轻量题更名为 `bench-a0-python-stdlib-web`，与真实 `bench-a-react-fastapi` 区分。
- **P1/P2 原生会话恢复与常驻 Bot 班底**：[app-server.mjs](../desktop/cli/app-server.mjs) 补齐 Codex `thread/resume` / `thread/fork` 与持久化线程选项，[native-coder.mjs](../desktop/cli/native-coder.mjs) 为 Codex 与 Antigravity 统一启用 `role_sessions`；[project-memory-store.mjs](../lib/agentic/memory/project-memory-store.mjs)、[resident-bots.mjs](../lib/agentic/roster/resident-bots.mjs) 与 [routes-roster.mjs](../lib/server/routes-roster.mjs) 实现 5 席项目常驻 Bot（主管/架构/后端/前端/独立测试）、换班蒸馏防上下文腐化及主管中转 Hub-and-Spoke 协作台，桌面端工作台新增「班底」面板（[ResidentBotsPanel.tsx](../frontend/desktop/ResidentBotsPanel.tsx)）。
- **本轮验证范围**：全部 P0–P2 改动使用离线回归、真实 SQLite、本地 HTTP、本地 Edge Playwright 交互测试与 Codex JSON-RPC 桩验证，并在冻结平台代码后使用已授权本机 `cli-agy`（`gemini-4-neon-medium`）完成 **P3 真实模型实测**（[run-p3-benchmark.mjs](../scripts/run-p3-benchmark.mjs)，总计 12 次原生回合、未知用量 0 次，注：原生回合内部子调用数不可见）：
  - **Track 1（真实 React 19 + Vite 8 + FastAPI + SQLite，走完整 `workflowEngine` 正式工作流，连续 3 次重复实测）**：运行 `52f322e6` / `63886e6b` / `350fae27` **3/3 一次通过（Pass@1 = 100%、L3 达成率 100%、零人工干预 100%、假通过率 0%）**；3 次均触发契约冻结（`b74f2698…`）、真实 Edge 交互验收（8 次交互动作 + 重启持久化）与独立隐藏验收通过；每次 2 次原生回合，输入 `68.6K–69.7K` / 输出 `18.7K–19.2K` tokens，平均耗时 `202.3s`。
  - **Track 2（连续三轮增量演进 V1→V2→V3 + 常驻班底 + 主管中转裁决 + 换班蒸馏）**：运行 `ae699acc`（V1，`460d37a3`）→ `51ba1807`（V2，`86e2d43c`）→ `dafa6894`（V3，`4856e22b`）**3/3 通过且 V1+V2+V3 联合隐藏防回归通过**（6 次原生回合，累计 `263.5s`，协作裁决 1 项、沉淀记忆 6 条）；实测暴露出 V1→V3 输入 token 递增（`43.4K → 103.0K → 178.5K`），已于实测后在 `project-memory-store.mjs` 补齐 `clearRoleSessionsByPrefix` 按角色族轮换（如 `dev:*`）并新增回归用例验证。
  - Wave 0–7 历史实测与边界见[通用工程架构说明](UNIVERSAL_DELIVERY_ARCHITECTURE.md)。尚未完成 Codex 实机长程对比、Docker 多服务及 Unity 实机 PlayMode 评测。

## 2026-12-20 主管动态派工

桌面和工作台新建标准原生 Node Web 项目时默认启用[主管调度](STAGE_COORDINATION.md)，可关闭。已有仓库由规划给出任务与写入范围，开发过程中按提交补位、拆卡和定点返工。原有审批、测试和审查继续约束交付。下文默认关闭的记录仅指当时版本。

## 2026-12-17 主管调度与分阶段交付，本地离线验证

- 本轮针对受控 CLI 工具拒收、任务停滞、分期重排和测试计划漏项增加自动纠正。主管保存草稿并定向改派，依赖旧版本的工作须等修复版复验。看板显示已发生的开发峰值与跨期验收。V0 快检后提前开发 V1 需要显式勾选。
- 新回归用合成的四文件请求复现样式表正则转义错误。另一条便签样例覆盖重复拒收、主管改派、上期测试与后续开发并行、缺陷定向召回和解包复验。本轮没有调用真实模型，也没有重跑原项目。历史验证记录仅适用于各自版本。

- [实现与验收记录](STAGE_COORDINATION.md)包含主管调度、阶段编辑、受控候选分支、独立复验、变更交接和逐工程凭据。新建标准 Node Web 项目可选，默认关闭。现有快速流程、已锁定的自定义流程和存量仓库保持原入口。
- 本机固定模型响应的便签项目通过工作台、HTTP、Git、SQLite、浏览器与交付包复验。故障注入覆盖 V1 未阻止过长文本、V2 已起草的情况。允许返工时修复到 V1.1，开启首错即停时保留 V0 并禁止下载。真实模型调用 0 次，原借用台首错现场未重跑。
- 未证明复杂项目能无人干预完成。正式交付仍须满足全量验收、独立评审、审批与解包复验要求。

## 2026-12-17 按任务分工、控制上下文和定点返工

- 在桌面自动会话里核对开发方案时，可以按任务规模安排开发。主 Agent 建议做法，控制器核对原文、已选版本、审批与规格。见[操作说明](UNIFIED_AGENT.md#从聊天进入研发再回到原任务)和[决策与上下文](AGENT_CONTEXT.md)。
- 同一道借用台题目完成了发布和原会话交接。实际文本请求 177 → 94，人工恢复 8 → 4，编码单次平均输入从 35,489 降至 22,431 token。超出 40～70 次目标。本轮开发角色串行执行，验收和评审独立。期间修过平台，未证明在固定版本上从零开始可以无人完成大型项目。
- [对照验证](VERIFICATION.md)列出实际运行、事后复演和额外测试。正式验收通过，窄屏操作有遮挡，故障响应与旧版不同，两版连续大输出压力测试均触发运行器上限。不要用正式验收的通过数代替实际使用范围。

## 2026-12-16 通用会话与正式研发共用任务图

- 在桌面「自动」模式中，主 Agent 可以将整理资料、正式开发、验收后交接放进同一张任务图。开发可选标准、快速或已锁定的工作流，仍需核对需求、模型配置与原有审批。详情见[使用步骤](UNIFIED_AGENT.md#从聊天进入研发再回到原任务)。
- [调度器](../lib/agentic/workflow/scheduler.mjs)按依赖和资源选择可执行任务。研发流程保持原有的验证、返工和交付规则。开发之前选取的文档按版本绑定，交接时核对交付凭据。运行失败或等待审批时，依赖它的步骤保持阻塞。
- 通用 Agent 自行安排过并行实现与测试，以及基于同一组表格的独立结算与复核。研发规划把借用台拆分为 8 项任务，其中有 2 批并行开发。[验证记录](VERIFICATION.md)分别列出真实请求、独立检查和人工介入。
- 截至 `742c356`，借用台已由原会话接收正式交付凭据并完成交接。最终自测 65 项、接口 63 项、桌面浏览器 5 项、测试矩阵 29 项均通过。使用同一 ZIP 在空目录复验，并在副本验证了交付撤销会阻断会话导出。大响应连续读达到受控运行器的输出上限，压力试验未通过。
- 主 Agent、协作者与开发各阶段分别配置执行方。观察自研编排时三处都选托管。该中小型项目经过一次需求审批、八次人工恢复及平台修复，尚未证明大型项目可以全程无人交付，也没有跨产品排名。

## 2026-12-16 对话里的程序运行、任务编排与验收

[操作示例与能力边界](AGENT_CORE.md) · [完整验证记录](VERIFICATION.md)

- 「自动」会话支持两种执行方共用一批工具。原生 Codex 通过 app-server 的回调操作工具，自研 API Agent 接收结构化动作的执行结果。均可检查运行环境，在断网副本中运行 Node.js、Python 和测试。打开「本轮设置 → 检查运行环境」不会调用模型。
- 主 Agent 可把本地步骤和有依赖的协作者放在同一张任务图里。按本轮允许的角色和工具选人，允许并行及失败重排。纳入的候选稿保留来源。复核者要实际检查上游文件，修改文件后需重新复核。外部服务与开发流程的确认仍然有效。
- 普通聊天可以直接发。手头有测试时，拖进聊天点「用作验收」。交付前使用原测试检查最终文件。也能在「本次单独确认」指定对账、程序输入、字段或交互。历史失败、返工后的结果与实际检查范围见「执行与验收」。
- 7 次真实请求产生 4 次试跑，3 次通过，首次失败单列。新版离线重放的 3 个成功包与实测相同。跨领域离线对照中，16 份有错的结果只有 1 份被当时的公开条件挡在交付前。另 15 份靠额外评分识别。给 3 份真实样例另配测试后，3 份指定错稿都在桌面控制器导出前被拦截。
- 当前仍限制命令和输入范围。没有宣称支持任意系统终端、联网安装、Unity 编辑器或所有业务规则。真实模型的托管路径使用本机兼容接口和本机登录转接，未验证收费远程供应商。

## 2026-12-16 默认直接聊天

Windows 桌面端默认进入「自动」。输入目标按 Enter，第一条消息自动创建会话。普通任务不用填表。可以在运行中补充要求，也可以在同一个输入框回答追问、补附件或改为新任务。回答保留原任务的草稿、验收条件与剩余额度。原生 Codex 的可见答复支持生成中预览。托管 API 保留按步骤反馈与最终答复。浏览器工作台继续提供原有软件流程。

- 默认每次发送最多授权 6 次托管请求或原生回合，主 Agent 与协作者共享。输入框下方提示服务与次数，API 提示可能计费。详细条件、外部工具和权限见[本轮设置说明](UNIFIED_AGENT.md)。原始目录只读，外部工具操作与正式软件开发各自确认。
- 基线 `6c56025`。全量回归 893 项通过、0 项失败、Windows 跳过 macOS 专项 1 项。本次使用本地模拟与上一版真实运行的离线重放，真实模型调用 0 次。三份交付 ZIP 与历史版本一致。详见[验证记录](VERIFICATION.md)。
- 未签名 Windows x64 便携 ZIP 共 7,909 个文件，282,423,982 字节，SHA-256 为 `65ac4f8789247a0fec6e5493784f51e9fe40ab2cb79749d4d4684648c665216e`。包内 296 个运行文件的摘要为 `15004c508ee81b769f85fdd74db5100483d2def4d3e9f0de843ece77eace33c8`。按相对路径排序后，将各路径与 SHA-256 二元组数组按紧凑 JSON 编码再计算 SHA-256，排除依赖与打包时生成的 package.json。

## 2026-12-16 通用 Agent 会话与实际交付

Windows 桌面端默认从[通用会话](UNIFIED_AGENT.md)开始，可直接对话、使用本地工具、委派候选、回读成果并继续修改。通用角色和软件步骤可以单独保存模型配置。旧的软件开发和离线资料入口继续可用。浏览器工作台的项目流程保持原状。

- 以 `2558395` 为基线。全量测试 884 项通过、0 项失败，Windows 跳过 macOS 专项 1 项。本机便携程序已复测通用会话、原有开发、离线资料和五角色模拟接口。详见[本轮验证记录](VERIFICATION.md)。
- 临时数据上使用本机登录的 GPT-6.3 Astra High，共 5 个真实原生回合。一次目录核对，一次复用该线程制作看板，一次主 Agent 加两名并行协作者处理字幕。实际调用发生在本轮开发期间，后续版本重放已记录的计算和产出，三份交付包均逐字节相同。未使用付费 API。
- Windows x64 未签名便携 ZIP 共 7,908 个文件，282,413,063 字节，SHA-256 为 `61f0141652872bebd92f739d9655f4db7a57c71319ed9fb134da462f466a2b44`。对包中 295 个运行文件按相对路径排序，将各路径与 SHA-256 组成的二元组数组按紧凑 JSON 编码后再取 SHA-256，结果为 `0d8bebfcbc4c09e0c564eb8cb4cc9df2819c7ab09e4389e80ae5938c25cae7f6`。不含依赖包与打包时生成的 package.json。便携包和测试资料留在仓库之外。

## 2026-12-16 资料创作与有验收条件的分步编排

基于 `c30656d`。Windows 桌面版可从[资料创作](WORKSPACE_AGENTS.md)选定只读目录并制作交互展览、数据报告或文献阅读页。软件项目沿用确认过的开发流程和审批顺序，经[调度层](../lib/agentic/workflow/router.mjs)记录路由理由。资料项目按目录内容、验收条件及核对结果增补任务。最多三项独立工作并行，可按角色使用本地规则、托管 API、CLI 和原生 Agent。

- 在规划前检查必需来源和对账条件。两个探索版本单独保存，待人选择。用户可按失败依据退回指定步骤、切换本地处理、检查旧交付。离线包需经过解包、逐文件核对及两种屏幕宽度的浏览器复验。不能从验收通过推断作品归属、研究结论或最终审美得到认可。
- [桌面复测](../desktop/materials-smoke.mjs)使用临时用户目录、模拟的选取框及脚本操作。原始目录运行含 22 个步骤，选择 A 并导出，返工后 B 版另存，原输入摘要和首版交付未变。模拟表格运行 `e3f99474-7225-4a8f-adb7-f5ac660317ac` 在错误合计下先停止，重新配置后可完成、恢复和返工。两项均无真实模型请求。
- [五角色接口复测](../desktop/materials-api-smoke.mjs)向本机模拟服务发起 5 次请求，由测试脚本按角色回复，运行 `b036c6a0-010c-44b2-ab9c-908f5dd42da8`，ZIP SHA-256 为 `ed052d96fc4a39749ee2f2f49017b679947bc11c6da9241d0fa42c808a48c8db`。旧客户端在滚动后把用量核对框上边缘移至窗口上方约 179 像素，键盘焦点也留在背景。改用模态对话框后，在 1440 × 920 和 880 × 660 窗口复测，五个角色可见，按 Esc 取消后请求数仍为零。该测试与真实调用分开统计。
- 真实调用 `d7e29d58-f383-4337-9406-722f4b4a9e2a` 仅使用临时模拟数据和本机登录。GPT-6.3 Astra High 规划走原生只读 app-server，编辑与评阅走托管 CLI。共 3 次角色请求，未知回执 0 次。输入 34,656 token，其中缓存 21,376，输出 439。原生回合内部计费请求数不可见，未使用付费 API 密钥。模拟 API 的覆盖不代表真实付费端点通过。
- 真实调用时的资料模块及 Router 指纹为 `5d04c2153918b7da6cf3d3f25425933f1753a72fa9f383e98846e275cdad1a1d`。增加验收条件及配图检查后，使用当前代码离线重放三步输出，运行 `95679952-ccd3-4e53-910d-50e956c89d72`。记录、来源、说明、数据脚本与首页逐字节一致，另验 9 行、按年、按组和总计 1,113。没有重复调用模型。重放包摘要为 `61d4c63b1c4f13d9620865dfb8ccc3a6ad08a8114130a0f4b20e48f1b6cc084b`。
- [资料评测](../scripts/benchmark-materials.mjs)的开发集 7/7，包含串行及并行结果对比和一例必须阻断的坏表。[留出集](../scripts/materials-holdout.mjs)首次 3/3，后续版本复测 3/3。另有两套外部文件格式样例。模拟观测正确合计 93，预期写为 94 会失败。跨目录同名图首次只有 0/6 条配图，修正后 6/6 的文件内容一致，故意调换两张图的预期会失败。这些是自有评测，不等于独立盲测或 WebTestBench 分数。
- 资料模块和 Router 当前指纹为 `2def26740feca18733509ed448f127e35651ffceebe61bb5786463e36fe87db8`。Windows x64 便携 ZIP 共 7,891 个文件，逐件比对，SHA-256 为 `7b7dc2738b89d965487de00116d7a60bfe8975e0a1ad58ed144a176cfbead2ae`。应用内的 278 个运行文件与工作区及本轮界面构建逐个核对。运行台账、输入和交付物均保留在仓库之外。

| 本地交付版本 | 运行编号 | ZIP SHA-256 |
| --- | --- | --- |
| 原始目录展览 · 本地 | `0e87b7f1-63d0-4d78-a873-295c159f0dcc` | `a37a0c142a3d43bcf6d2a7b2cb8e4450f970517fc2c62881fbb610d7e791942a` |
| 模拟借出统计 · 真实调用版 | `d7e29d58-f383-4337-9406-722f4b4a9e2a` | `50b4df74c6144f027694494ee9a5c2ad4eabc59eb926682d13e3832972fa0c14` |
| 随笔读本 · 本地 | `fb2d002c-7ba9-4181-865d-370928201e9e` | `f2752436fb3db99c6bfe7a807327640c33c8d7e296806f7438f41c883324533a` |
| 模拟观测表 · 本地 | `45f43e0a-a238-49ef-865d-b19a26857ce4` | `70056ecf1d66a0949b7451f9ab6dff8091f1542be13dc5e64d697ce403ae8271` |
| 分目录截图 · 本地 | `61e691fa-420c-445f-abe1-6c52813156ba` | `23f0eb1da7db111b659ad907cf4c3cfacc499a28b133b62bb1663a43711d7279` |

新测试在基线归档上因缺少三个入口而不能加载。配图归属和同名文件各有修正前失败、修正后通过的断言。[本次回归范围](VERIFICATION.md)另列跳过项。动态任务限已注册的资料处理能力，尚未验证任意项目自由编排、Unity 构建或跨机器协作。

## 2026-12-15 阶段一 · 需求反例与节点验收依据

基于 `dd898a5`。在原有工作流上补验收依据，原生 Agent 和 API 托管路径共用相同的放行检查。尚未启用新的 Router 或自主重排。

- [需求回归](../tests/requirements-clause-evidence.test.mjs)覆盖条件否定、操作人和服务对象、时间单位和开闭边界。复查历史约课原文的三组正反例，三条正确要求均获支持，两条相反规则判冲突，向会员扩大查询权限判缺少依据。原文没明确授权的 120 分钟边界保留给人确认。
- [节点契约](../lib/agentic/workflow/node-evidence.mjs)记录本轮产物、条款、检查、版本及审批依据。[放行检查](../lib/agentic/workflow/evidence-policy.mjs)核对当前版本和必要节点，重试作废旧证据，跳过不算通过。工作台在「执行与编排 → 执行进度 → 节点 → 验收依据」查看。详见[接口字段](API.md#节点验收依据)和[回归用例](../tests/workflow-node-evidence.test.mjs)。
- 本轮临时 Web 项目 `531aa777-a034-4634-904a-7984e1f851c8` 使用模拟模型、Windows MXC 和真实 Edge，10 个节点通过，真实模型请求 0 次。控制器重启、解包复验前后下载的 ZIP SHA-256 均为 `ac93f7955625710a065c072ea0842b1c7add58fba53f8917a069db4e975afbc4`。保留内存缓存并改写磁盘上的接口脚本后，下载、清单、重新验包均返回 409。恢复原文件后重新通过。真实冷启动返回 HTTP 200，停止后端口已关闭。未进行真实模型端到端交付。
- [WebTestBench](WEBTESTBENCH.md) 单独使用本机 Codex 登录，运行 `live-1797345928991-Kdb8UE`，三题共 12 次模型请求，未知用量 0 次。24 个场景有 14 个通过、10 个未判定，自动匹配覆盖 9/59，命中 0/15，误报 0。三题均为不完整评测。事后离线对照复现了两种界面更新延迟和重叠预约问题，未计入原始得分。后续新增的中断位置和拆分场景提示只做了离线检查。

## 2026-12-15 按步骤选择执行方

基于 `338be32`。桌面端支持[按步骤配置](DESKTOP.md#按步骤配置)，包括混合开发、全流程 Codex、独立只读角色和已有 Node.js 库的基线对照。原生模式仍使用临时线程。审批和继续从工作流检查点重建任务，结果不明的原生写入禁止自动重发。原有 API、托管 CLI 和只让 Codex 或 Antigravity 编码的选项保留。

本次使用独立的无依赖 Node.js 时间工具库，未使用实际开发项目或付费 API 密钥。先用无效环境 API 复现需求会议失败，回执为零。随后用本机 Codex 登录启动新运行 `981ff16c-392d-421f-a805-0809db441448`，在需求审批点关闭并重开临时控制器。针对分钟和秒的换算口径写入测试裁决，沿用原快照继续执行。所有启用的模型步骤都使用 `codex-app-server` 和 `gpt-6.3-astra`。本次开发中分段验证，最后的变更另以离线回归和候选重放核对。

- 23 个原生回合，分别为会议 10、规格 1、规划 4、设计评审 2、编码 1、独立测试设计 1、审查 4。输入 763912 token，其中缓存 534743，输出 19321。用量未知回执 0 条，原生回合内部的请求次数未知。
- 22 条原生工具命令中有 8 条失败，分布在规划 3、设计评审 1、最终审查 4。日志只保留计数，无法据此还原每条失败原因。仓库测试通过，基线 `db2e781` 上 27 个独立用例有 26 个失败，候选 `f452186` 上 27 个全部通过。复验时把证据指向旧提交，发布检查拒绝放行。候选分支未合并，原仓库保持干净。
- [路由与权限测试](../tests/desktop-step-models.test.mjs)覆盖本地模拟 HTTP、原生协议、只读副本、工具范围及回执恢复。[独立验证测试](../tests/independent-behavior.test.mjs)覆盖基线与候选、测试保护、中断和版本失配。混用付费 API 及全原生新建网页尚未真实调用。这个版本没有重新制作便携包。

## 2026-12-15 较早的桌面端开发版

`feat/desktop-ui-cli-upgrade` 基于 `6e6f291`，以下记录含未提交的本地改动。新版把[输入框选择](../frontend/desktop/WorkflowControls.tsx)带入启动、返工和迭代。用法及边界见[桌面指南](DESKTOP.md)和[接口约定](API.md)。托管模式继续支持 API 和分角色配置。原生模式在编码阶段通过 Codex App Server 或 Antigravity CLI 使用原生工具。Antigravity 的流式回执、托管工具、原生文件导入及桌面选择已通过离线模拟，真实模型运行未验证。项目、流程、审批、验收和交付由 Taskflow 管理。

在同一个无依赖 Node.js 仓库中，用本机 ChatGPT 登录和所选 Codex 模型验证新增时间格式化函数、保留原有函数及测试的增量任务。两个运行都在候选分支交付，原仓库的 `main` 保持干净。未对个人项目执行模型调用。真实运行覆盖已有 Git 仓库，网页新项目和 API 另用离线测试验证。

| 入口 | 运行编号 | 候选提交 | 调用回执 | 已知输入 / 输出 | 其中缓存输入 | 用量未知 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 本地控制器 | `44b83da7-0ee9-4b3b-842f-a4d743278a5a` | `3ce1dab` | 25 | 341118 / 29890 | 216773 | 0 |
| 桌面便携包 | `e1a6f652-f79c-420c-8696-f79a0177c3f0` | `810e336` | 34 | 424365 / 31597 | 263992 | 1 |

两轮均为 9 个启用节点通过，独立网页测试节点不适用于这个工具库。每轮含 1 次原生编码回合，回合内部请求数不可见。桌面运行在开发过程中分次续跑，保留首次审批故障前的 10 次会议调用、1 次规格失败和首次 4 席审查记录。规格失败缺少用量，未按零用量处理。最终便携版补齐 ESLint 运行依赖后在同一个候选提交上重新通过 4 席审查。仓库审查使用差异作为输入，内置网页源码扫描计数不覆盖此仓库根目录的两个文件，已另用包内 ESLint 检查两份实际源码。

Windows x64 便携包 `Taskflow-Windows-x64.zip` 的 SHA-256 为 `e6f637b9fc3a0b55e5c7e0d85b46125291c50cdb279ba817ca0d352c02124ee8`。从桌面候选提交另行导出的 `mini-clock.zip` 的 SHA-256 为 `c222d7697b7029d6915a5af259a5c6fbe7f961c6779ea35074472f0472a622c9`。该示例解压后 `npm test` 通过 3 项，并通过 20002 个整数输入、负零及 18 个非法输入的独立检查。

## 历史基线（feat/root-context-report-governance）

历史分支 `feat/root-context-report-governance` 从 `main` 的 `0fe787b` 开始，围绕上下文治理、语义保真压缩、报告一致性、存储瘦身与事实库统一进行了根因治理：
- **报告投影与终态一致性**：新增统一投影层 [reports/projector.mjs](../lib/agentic/reports/projector.mjs)，归档复验（[preview-service.mjs](../lib/agentic/delivery/preview-service.mjs)）失败或通过后同步刷新 `DELIVERY-SUMMARY.md`、`integration-test-report.md`、`appendix-verification-rtm.md`、`RELEASE-RECEIPT.json` 及 SQLite 事实台账；存量模式发布（[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs)）补齐 1+3 附录与 `RELEASE-RECEIPT.json`。
- **语义保真需求压缩与原始条款覆盖检查**：新增 [requirement-compaction.mjs](../lib/agentic/requirement-compaction.mjs) 与 [requirement-coverage.mjs](../lib/agentic/requirement-coverage.mjs)，识别强制规则与普通自然语言业务条件（如超时自动关单、默认筛选导出等），压缩时保真保留中部条款，并在规格生成后核对原始条款对 `spec.requirements` / `prd.inScope` 的语义与数值覆盖率，未覆盖条款透出到 `spec.md`、`DELIVERY-SUMMARY.md`、SQLite `project_facts` 及研发/验收提示词；全链路接入全部 9 档 `CONTEXT_BUDGETS` 与存量预算守卫。
- **Prompt Caching、工具窗控、进展止损与跨进程增量审查**：[llm.mjs](../lib/agentic/llm.mjs) 与 [context-budget.mjs](../lib/agentic/context-budget.mjs) 采集 `cachedInputTokens` / `cacheHitRatio` 并透出到 `DELIVERY-SUMMARY.md` 与工作台；编码循环保持 `[system, initialUser]` 前缀不可变，[tool-handlers.mjs](../lib/agentic/coder/tool-handlers.mjs) 为 `read_file` 施加 240 行 / 14K 字符窗口上限并新增 `grep_search` 与 `query_facts`；编码与 Playwright 自愈循环接入进展感知止损；默认单审查员在较大仓库（≥ 4,000 tokens）的第 2+ 轮自动切换增量审查并附带直接依赖 `relatedContracts`，新增 [snapshot-store.mjs](../lib/agentic/review/snapshot-store.mjs) 持久化内容寻址审查快照以支持跨进程恢复与 `parentRunId` 迭代复用。
- **内容寻址 Blob 存储、报告与交付包去重、节点追踪按需加载与统一事实表**：新增 [artifact-blobs.mjs](../lib/core/artifact-blobs.mjs)、[run-projection.mjs](../lib/core/run-projection.mjs) 与 [fact-store.mjs](../lib/agentic/fact-store.mjs)；持久化 `runs/<runId>.json` 脱水大产物并去除 `nodeTraces` 冗余正文；交付 ZIP（[archive.mjs](../lib/agentic/delivery/archive.mjs)）中 `docs/appendix-*.md` 改为 SHA-256 跨链索引避免重复打包同类正文；SQLite 升级至 schema v2 新增 `project_facts` 事实表；新增 `GET /api/projects/:id?compact=1`、`GET /api/projects/:id/runs/:runId?compactArtifacts=1&compactTraces=1`、`GET /api/projects/:id/runs/:runId/nodes/:nodeId` 及 `GET /api/projects/:id/runs/:runId/facts`，工作台前端（[useArtifactContent.ts](../frontend/studio/useArtifactContent.ts)、[useNodeTrace.ts](../frontend/studio/useNodeTrace.ts)）按需拉取正文与节点详情。

此前 `main` 基线为 `0fe787b`（更早为 `fc344a6`），下节保留历史验证记录。可在无模型凭据的干净检出中运行 `npm run check`、`npm run lint` 和 `npm test`，按提交号记录构建、测试和跳过项。离线回放只能验证流程和证据处理。历史包复验不代表本版本已完成新的真实模型交付。

### 本分支真实模型端到端验证记录（`feat/root-context-report-governance`，同需求“活动报名系统” + 真实 Windows MXC 沙盒）

- **对比基线（改前 `0816a758`，2026-12-13）**：`spec`/`engineering`=`gpt-5.4-mini`，`coding`/`verification`/`review`=`gpt-5.4`；`status=completed`，调用 `253` 次（未知用量 `3` 次），总输入 `2,853,949` tokens（其中 `coding` `1,655,009`，未采集缓存命中），总输出 `149,621` tokens，2 轮尝试（返工 1 轮），耗时 `42m 25s`，落盘 `run.json` `1,539,149 B`，交付 ZIP `433,375 B`（`SHA-256 e65693d11092…`）。
- **GPT 试跑 A（`0a6318c9`，提交 `88f334a`）**：累计 `80` 次调用（未知用量 `0` 次），总输入 `806,146` tokens，**真实 Prompt Cache 命中 `547,072` tokens（整体 `67.9%` / coding `71.9%`）**，单次峰值 `19,604` tokens，压缩 `44` 次，落盘 `run.json` `520,970 B`（`blobs/` 17 文件 `194 KB`），compact API `225 KB` vs 全量 `773 KB`（-70.9%）；暴露 `compactCoderMessages` 34K 前缀挤占 `allowance` 导致连续读文件 10 轮止损（`status=failed`）及分号条款未拆分问题，均已于 `7b10e4b` 修复。
- **GPT 试跑 B（`8bfc0605`，提交 `7b10e4b`）**：累计 `67` 次调用（未知用量 `1` 次，为终态 429），总输入 `717,881` tokens，**真实缓存命中 `464,896` tokens（整体 `64.8%` / coding `68.4%`）**，单次峰值 `21,013` tokens，压缩降至 `26` 次（0 次读止损），`requirementCoverage` `2/2 = 100%`，落盘 `run.json` `471,639 B`（较基线 -69.4%），compact API `199 KB` vs 全量 `668 KB`（-70.2%），SQLite `project_facts` `55` 条；在 `coding` 第 53 轮因 OpenAI 账户额度耗尽返回 `HTTP 429` 中断（已于 `402739d` 补齐 `llm.mjs` 瞬时 `429/5xx` `Retry-After` 退避重试且对 `insufficient_quota` 快速失败）。
- **Gemini 试跑 1（`e5b0c6af`，提交 `402739d`，全角色 `gemini-3.5-flash`）**：累计 `64` 次调用（未知用量 `0` 次），总输入 `596,251` tokens，缓存命中 `239,964`（`40.2%` / coding `53.2%`），单次峰值 `19,334` tokens，`requirementCoverage` `2/2 = 100%`，L1 单测 4/4 与 L2 接口 17/17 一次性全过；在 `e2e_test` 触发 `c8d3044` 新增的浏览器防放宽硬拦截中断。按用户指令于 `dca8a34` 移除 Playwright 与 HTTP 运行时防放宽拦截（保留沙箱安全与语法隔离边界）。
- **Gemini 端到端交付完成（`c93cea70`，代码提交 `dca8a34` → 行首矩阵前缀修复 `2c1de25` 断点续跑 `review` → NFR 不可测免责门禁死锁修复 `7b01ad1` 断点续跑 `release`，全角色 `gemini-3.5-flash`）**：
  - **交付结论**：**`status=completed`**（`overallPassed=true`，1 轮编码一次性通过、0 次代码返工），候选提交 `a581479f0d5aac4c9f83ce63bed9f8bacce189a1`；L1 自检通过（10 文件 1,399 SLOC，单测 4/4）、L2 接口测试 **19/19 通过**、L3 真实桌面 Edge E2E **6/6 通过**、独立审查 `pass`（0 阻塞）、**L4 空目录 ZIP 冷启动复验通过**（`npm start` HTTP 200，`exitCode=0`，空目录复跑 HTTP 19/19 + E2E 6/6 全过）。
  - **交付包与去重实测**：`delivery.zip` 大小 `430,974 B`（51 个条目），**`SHA-256 = dd8638d84f436f36ae249aa98502b5e6b2635e64486bed23ff97f03a11cb7f6b`**；ZIP 内 `delivery/prd.md`（`12,733 B`）、`delivery/spec.md`（`5,549 B`）、`docs/rtm-matrix.md`（`3,827 B`）完整保留，三份附录成功收敛为 SHA-256 跨链索引（`appendix-requirements-design.md` `1,046 B`、`appendix-verification-rtm.md` `625 B`、`appendix-review-metrics.md` `952 B`）。
  - **成本、缓存、快照与存储实测**：累计调用 **`162` 次（未知用量 `0` 次，较基线 -36.0%）**，总输入 **`1,439,609` tokens（较基线 -49.6%；`coding` `721,389`，较基线 -56.4%）**，总输出 **`68,032` tokens（-54.5%）**，实际缓存命中 **`492,023` tokens（整体 `34.2%` / coding `58.0%`）**，单次峰值 `21,062` tokens，总耗时 `15m 41s`（较基线 -63.0%）；持久化审查快照 `_review-store/review-snapshots` 实盘落盘 `14` 文件（`114 KB`），跨进程从 `review` 续跑仅用 1 次调用 / 13K tokens；落盘 `run.json` `904,830 B`（-41.2%，正文外置 44 个 Blob `407 KB`），compact API `335 KB` vs 全量 `1,333 KB`（**-74.9%**），SQLite `project_facts` 写入 `76` 条。
  - **诚实说明**：本轮 `completed` 为 Gemini（`gemini-3.5-flash`）完成，且在跨进程断点续跑期间修复了两处真实门禁缺陷（[matrix-verification.mjs](../lib/agentic/reports/matrix-verification.mjs) 识别行首结构化 `TM-xxx` 前缀、[rtm.mjs](../lib/agentic/reports/rtm.mjs) 解除已通过 NFR 不可测免责说明对 `p0_verified` 的死锁）；GPT 同配置全量端到端 `completed` 因用户 OpenAI 额度耗尽未再续跑。

| 当前入口 | 实现位置 |
| --- | --- |
| 本机服务和路由装配 | [服务入口](../server.mjs)、[交付路由](../lib/server/routes-agentic.mjs) |
| 需求证据语义与审批绑定 | [证据核验](../lib/agentic/evidence-grounding.mjs)、[语义提取](../lib/agentic/evidence-semantics.mjs)、[需求上下文](../lib/agentic/requirements-context.mjs)、[审批绑定](../lib/agentic/delivery/approval-guard.mjs)、[PRD 与门禁审批](../lib/agentic/delivery/prd-approval.mjs) |
| 可执行工作流、节点注册表与自定义门禁 | [节点注册表](../lib/agentic/workflow/node-registry.mjs)、[绿地编译器](../lib/agentic/workflow/greenfield-compiler.mjs)、[自定义门禁节点](../lib/agentic/nodes/human-gate.mjs)、[编排](../lib/agentic/delivery.mjs)、[工作流引擎](../lib/agentic/workflow-engine.mjs) |
| 存量回滚与验证证据绑定 | [存量验证绑定](../lib/agentic/workflow/brownfield-verification.mjs)、[运行控制与回滚](../lib/agentic/workflow/controls.mjs) |
| 预算恢复、语义压缩、覆盖核对、增量快照与事实库 | [上下文预算](../lib/agentic/context-budget.mjs)、[语义保真压缩](../lib/agentic/requirement-compaction.mjs)、[原始条款覆盖核对](../lib/agentic/requirement-coverage.mjs)、[运行事实库](../lib/agentic/fact-store.mjs)、[审查快照存储](../lib/agentic/review/snapshot-store.mjs)、[用量日志恢复](../lib/agentic/delivery/usage-journal.mjs)、[审查分片](../lib/agentic/review/sharding.mjs)、[仓库接口映射](../lib/agentic/coder/interface-index.mjs) |
| 1+3 交付汇总、统一投影与过程报告 | [报告门面](../lib/agentic/reports.mjs)、[报告投影器](../lib/agentic/reports/projector.mjs)、[总览与诊断](../lib/agentic/reports/summary.mjs)、[RTM](../lib/agentic/reports/rtm.mjs)、[矩阵核验](../lib/agentic/reports/matrix-verification.mjs)、[PSP](../lib/agentic/reports/psp.mjs) |
| 项目存储、Blob 脱水、SQLite 台账与角色凭据 | [项目存储](../lib/core/store.mjs)、[产物 Blob 存储](../lib/core/artifact-blobs.mjs)、[运行投影](../lib/core/run-projection.mjs)、[SQLite 台账](../lib/core/sqlite-store.mjs)、[角色设置](../lib/core/agent-settings.mjs) |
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
