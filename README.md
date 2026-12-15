# Taskflow 软件工程白盒研发工作台

Taskflow 是一个用于零依赖 Node 小型 Web 应用的本地多角色研发工作台：输入 `.md` / `.txt` / `.docx` 需求文档，查看从需求讨论、规格、规划到编码、验收和发布的节点状态。报告、复验结果及源码包的可用性取决于该次运行的记录。

## Windows 桌面客户端

解压便携包后双击 `Taskflow.exe`。从源码使用时，在仓库根目录执行 `npm ci` 和 `npm run desktop`。桌面端有独立的项目与模型设置，左侧「完整工作台」可以打开同一项目的详细视图。浏览器版仍使用 `npm start`。

在「本机 CLI」选择目录并确认启动，即可与本地安装的 Codex、Claude Code、Gemini CLI 等 17 款工具交互。选择「分配角色」可把其中 5 款接入研发流程，支持为各角色分别选择 CLI 或 API。工具需自行安装并登录，咨询或开发可能消耗账户额度。

[桌面端使用、离线验证与打包](docs/DESKTOP.md)涵盖会话、已有 Git 仓库开发、返工范围、模型授权和本地数据位置。

## 10 节点白盒流水线架构

```text
intake (需求解析与项目初始化)
  │
  ▼
meeting (产品、架构、测试三席并行提案，主持人收敛 PRD，程序导出需求规格 srs.json)
  │  └─ [可选人工确认门禁 requirePrdApproval=true → awaiting_prd_approval：批准或带意见重开最多 3 轮]
  ▼
spec (程序读取 srs.json 生成逻辑设计 design-base.json，模型细化为 spec.md 和 spec.json)
  │
  ▼
planning (PM 任务拆解 DAG + 零 LLM 确定性 PERT 三点估算 & CPM 关键路径 ES/EF/LS/LF/TF/FF + schedule-plan.md)
  │
  ▼
design_review (standard 模式：前置设计评审 Checklist + 测试计划左移 test-plan.md + RMMM 风险表 risk-register.md；阻塞时有界 1 轮自动修订)
  │
  ▼
coding (按 DAG 逐项增量编码，开发 Agent 提交摘要，程序检查实际改动、语法和可运行的单测并逐项提交。最终集成与返工检查最新源码及运行结果)
  │
  ▼
api_test (HTTP 测试按需求分批生成，合并后执行接口与 SQLite 重启测试并统计响应延迟)
  │
  ▼
e2e_test (Playwright Test Agents 逐场景生成和调试，Playwright Test 在 Edge 桌面 1280×800 独立验收)
  │
  ▼
review (一名独立审查员对照需求、源码、测试脚本与执行结果，区分代码缺陷、测试缺口和文档建议)
  │
  ▼
release (零 LLM 生成 1+3 交付金字塔：DELIVERY-SUMMARY.md + 3 份专题附录 + RTM/PSP/集成报告 → 封存 SHA-256 ZIP → 干净目录 npm start 冷启与冻结脚本复验)
```

> 平台提供两种工作流模板：
> - **`standard`（默认 · 完整 SE 工作流）**：配置上述 10 个节点，包含多角色需求会议、PM 规划、设计评审、单 Dev 增量开发和独立审查。运行结果及实际归档文件按该次记录查看。
> - **`fast`（快速流程）** 默认直接登记输入条款，跳过多角色会议、PM 模型拆解与前置设计评审。该模式标明条款来源，仍执行开发、独立验收、审查与交付包复验。锁定工作流版本时以图中启用的步骤和审批设置为准。

### 从需求规格直接生成设计规格

1. 打开「任务编排图」中的「全流程执行图」。需求会议和设计规格之间的「需求规格」是带轮次的文档。它与 PRD 共用确认记录，十个执行节点的计数不变。
2. 进入「需求规格」，可展开功能条款核对原文与设计编号。点击「生成设计规格」，选择用户场景查看发起角色、应用服务、依赖模块和交互结果。待确认版本可在本机预览，正式流程仍按审批设置继续。旧项目可从会议记录还原预览，不补写历史归档。
3. 下载 `srs.json`，放在项目根目录，即可用 Node 在本地独立生成两种格式。下列命令把结果写到当前目录，同名文件会被覆盖。

```sh
node scripts/derive-design.mjs srs.json --json > design-base.json
node scripts/derive-design.mjs srs.json --markdown > design-base.md
```

没有运行记录时，可以直接用[校园期刊投稿示例](examples/periodical.srs.json)演示。在项目根目录运行 `node scripts/derive-design.mjs examples/periodical.srs.json --markdown`。复制示例，在 `SCN-002` 的 `relatedPrdIds` 中加上 `PRD-012`，再转换副本。修改稿服务将新增回执模块，初稿与修改稿会共用该模块。

[转换程序](lib/agentic/spec/requirements.mjs)依据显式引用生成模块、服务依赖、行为契约和质量约束。它无需模型或服务端。正式设计阶段再由现有模型补全数据表、接口与页面，保留需求到设计条款的对照。新建项目的交付 ZIP 在 `delivery/` 下收录本轮的需求规格、逻辑设计与详细设计。

「开发依赖 DAG」展示任务的先后约束。同层任务在计划上可并行，新建项目实际由单 Dev 逐项开发。「全流程执行图」的增量节点按提交记录编号，点开任务可核对关联用例。接口集成测试、浏览器端到端测试、代码审查和交付包复验各有独立记录。

### E2E 脚本如何生成与复验

工作台使用同版本的 `@playwright/test` 和 `playwright-core`。配置的模型加载 [Playwright Test Agents](https://playwright.dev/docs/test-agents) 角色定义，通过本地 `run-test-mcp-server` 操作真实 Edge。模型用量沿用本次运行的授权。

工作台负责打开初始页面、运行用例和暂停调试。每个角色只接收当前阶段已完成的操作结果。再次请求初始化或调试时，工具返回这次操作的原始记录，保留当前页面和数据库。需要查看最新页面时使用 `browser_snapshot`。

1. Planner 读取当前页面、业务需求和分配给界面的测试矩阵，用 `planner_save_plan` 保存场景。
2. Generator 针对每个场景打开干净页面，操作界面、读取操作日志并写入原生 Playwright 用例。工作台按计划给独立脚本分配编号，冻结时每条占一个代码块。Playwright 只运行桌面项目，视口固定为 1280×800。
3. 调试时使用 `test_list`、`test_run` 与 `test_debug`。Healer 只修改当前场景，再由 Playwright 实跑。修订记录含原始错误摘要和脚本指纹，供独立审查核对。出现页面异常时会保留失败证据，后续重跑成功也不能自动抹掉同一候选上的应用错误。
4. 正式验收使用 `playwright test`，单进程串行执行，关闭自动重试，首错停止。工作台根据 Playwright 的 JSON 报告和运行步骤核对计划中的场景、桌面结果、隔离页面和用例自身实际执行的检查。漏跑、跳过和空用例不能算通过。运行记录只能说明执行了哪些检查，无法证明检查覆盖了全部业务需求。
5. 工作台按 Playwright 报告的源码行号找回场景编号，按 Playwright 测试 ID 核对执行步骤。用例标题仅用于展示，断点续跑和解压复验都保留原计划顺序。
6. 交付包带有原生测试、夹具和项目配置。解压复验使用平台受信任的夹具，对照封包时的场景重新执行 HTTP 和 E2E，不调用模型。

宿主可将同一候选版本的已通过 API 与失败 E2E 节点记录作为 `resumeE2E`、原测试脚本作为 `previousScripts` 传给 `runAgenticAcceptance`。程序核对提交、源码、两份脚本哈希与逐项结果。原生用例续跑只调试失败项，最后执行完整浏览器验收。历史 `node:test` 浏览器脚本只提供迁移证据，需重新生成原生用例。缺少对应 Playwright 夹具的旧 ZIP 无法直接进行新版浏览器复验。

## 快速开始

环境要求：Windows、Node.js `>= 22.21.0`（含内置 `node:sqlite`）、Microsoft Edge；使用模型能力需在本地 `.env` 或页面「API 服务」配置兼容 Chat Completions 的服务（参考 [.env.example](.env.example)），隔离沙盒需配置 `EXECUTION_SANDBOX_EXE`。

```powershell
npm ci
npm start
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)：

1. 点击「新建项目」，粘贴或上传 `.md` / `.txt` / `.docx` 需求文档并创建项目。
2. 点击「启动工作流」，选择标准流程，确认模型用量。工作台默认要求人工确认 PRD。选择自动继续时，空范围、席位解析失败、缺票/反对票或存在未核实/冲突的需求依据时仍会暂停。
3. 在「需求与设计」工作区查看原始需求、三席需求会议（提案、质疑、表决、原文出处与待定决定）、需求规格（PRD）和设计规格。批准后进入设计，填写具体意见可以重新讨论，切换视图时草稿意见自动保留。
4. 在「执行与编排」工作区切换「执行进度」（10 节点诚实进度条 + 失败诊断与语义重试卡）、「任务编排图」（语义缩放 DAG + 甘特排期）或顶层「工作流配置」（可视化拖拽编排与锁版）。
5. 在「测试与审查」工作区分别查看 HTTP 用例（含 AST 空断言护栏）、请求耗时、Edge 场景、脚本、执行日志与独立代码审查结论。
6. 四层检查、核心需求和独立审查都通过后，在「交付与复盘」工作区查看 `1+3` 交付金字塔（`DELIVERY-SUMMARY.md` 统一门禁 + 上下文治理指标 + 3 份专题附录 + 按需展开的原始过程证据）、预览应用、浏览源码、下载 ZIP 或核对 RTM/PSP 复盘度量。

### 从失败处继续

| 情况 | 建议操作 | 保留的证据 |
| --- | --- | --- |
| 开发任务中断 | 在开发自测节点重试 | 已验证的增量提交和可用草稿 |
| 接口运行环境异常 | 在接口测试节点重试 | 候选源码与已生成脚本，重新执行 HTTP 和浏览器验收 |
| 某个浏览器场景未完成 | 在端到端节点重试 | 同一版本的 HTTP 结果、已完成场景和最近保存的脚本草稿 |
| 审查服务中断 | 在代码审查节点重试 | 冻结源码、测试脚本和两类执行记录 |
| 已打包，冷启动或解压复验失败 | 在版本交付中重新复验 | 先核验已封存的 ZIP，再独立执行，不调用模型 |
| 已经交付，需要修改 | 从版本交付发起增量迭代 | 原版本保持只读，新运行记录父版本 |

重新执行某一步会让相关下游结论及审批失效。历史文件按版本保留。检查点校验不通过时应退回更早的有效节点。存量仓库的 Git 检查点回滚与新建项目的节点重试分开处理。

### 常用脚本命令

| 命令 | 说明 |
| --- | --- |
| `npm start` | 构建 Studio 前端并在本机启动服务（默认 `http://127.0.0.1:4317`） |
| `npm run dev` | 构建前端并以 `node --watch server.mjs` 监视服务端变更 |
| `npm run ui:build` | 使用 Vite 构建 `frontend/` 到 `public/ui/` |
| `npm run ui:watch` | 监视模式构建前端资源 |
| `npm run ui:typecheck` | 运行 `tsc --noEmit` 检查前端 TypeScript 类型 |
| `npm run check` | 运行 TypeScript 类型检查 + 全部 `.mjs`/`.cjs` 脚本语法检查 + 文档路径校验 |
| `npm run lint` | 运行 ESLint 门禁检查（变更文件强制零警告） |
| `npm run test:unit` | 运行快速纯单元测试层（上下文预算、1+3 报告金字塔、诚实性护栏、前端纯逻辑、排期/RTM/PSP 等） |
| `npm run test:integration` | 运行 HTTP 服务、SQLite/SSE、Worktree、编码/验收循环与沙盒集成测试层 |
| `npm run test:e2e` | 构建前端并运行真实 Microsoft Edge 桌面 + 390px 窄屏浏览器端到端测试 |
| `npm test` | 构建前端并运行全量自动化测试（单元 + 集成 + Edge E2E，零付费模型调用） |
| `npm run agentic:test` | 运行核心 Agentic 编码、验收、HTTP 与浏览器集成测试子集 |
| `npm run model:check` | 使用本地 `.env` 发送一条简短真实模型连通性与结构检查（会产生正常 API 用量） |
| `npm run factory:install` | 安装可选的本机 Factory 运行环境（详见 [FACTORY_WORKBENCH.md](docs/FACTORY_WORKBENCH.md)） |

## 项目结构导航

```text
server.mjs                             HTTP 入口、静态资源与模块化路由装配
lib/
  agentic/
    context.mjs                        10 节点流水线定义（PIPELINE_NODES）、产物分层（summary/appendix/evidence）与白盒追踪
    context-budget.mjs                 统一 Token 预算引擎、分片规划、头尾截断与上下文治理遥测
    llm.mjs                            OpenAI 兼容 Chat Completions / 工具调用封装、单层受控重试、真实用量记账与凭据防泄漏
    meeting.mjs                        三席并发需求评审会议（产品/架构/测试）+ 主持人收敛 PRD（NABCD/Persona/Scenario/NFR）
    planning.mjs                       结构化设计规格、PM 任务 DAG 规划、覆盖核对与文档渲染
    schedule.mjs                       零 LLM 确定性 PERT 三点估算 + CPM 关键路径算法与 schedule-plan.md 渲染
    design-review.mjs                  前置设计评审 Checklist、测试计划左移（Test Matrix）与 RMMM 风险登记表
    coder.mjs                          DAG 拓扑分层增量编码主循环与多轮返工调度
    coder/
      workspace.mjs                    受控工作区路径校验、脱敏、上下文压缩与增量 Git 提交
      self-check.mjs                   受控单测与无头 Edge 桌面冒烟自检
      browser-probe.mjs                声明式受控浏览器交互探测工具（probe_browser）
    static-audit.mjs                   零 LLM 静态安全/规范扫描器（SQL 拼接、CSP、危险调用、SLOC/WPS 度量）
    acceptance.mjs                     独立测试生成与端到端验收编排
    acceptance/
      harness-source.mjs               内置独立验收测试运行时（HTTP/Cookie/SQLite 隔离与延迟采集）
      runner.mjs                       独立 HTTP + 桌面 Microsoft Edge 测试执行器
      validation.mjs                   HTTP 脚本校验、AST 空断言拦截（http-ast-guard.mjs）与防弱化修订检查
      http-ast-guard.mjs               基于 Acorn AST 的 HTTP 验收脚本静态护栏（拦截恒真断言、零断言与空壳请求）
      playwright-source.mjs            浏览器模块隔离与断点定位
      playwright-native.mjs            Playwright Test 运行环境与执行证据
      review.mjs                       独立代码审查（支持单次有界与多片分片审查）、缺陷分流与跨轮次追踪
    reports.mjs                        零 LLM 报告门面（按职责拆分为 reports/{shared,rtm,psp,summary}.mjs，输出 1+3 交付金字塔）
    workflow/node-registry.mjs         绿地与存量模式单一节点注册表（阶段边界、校验与默认图唯一真源）
    delivery.mjs                       10 节点全流程编排器（含 PRD 门禁断点续跑、设计评审有界返工与三分类审查返工）
    delivery/
      service.mjs                      持久化状态机、PRD 审批接口服务、在线预览与基于成品增量迭代
      archive.mjs                      SHA-256 ZIP 封存、受保护外壳校验与干净目录 npm start 冷启复验
      preview.mjs                      隔离临时目录在线预览会话管理与自动回收
    prompts/                           各阶段结构化提示词模板（contract/meeting/spec/planning/design-review/coder/acceptance/review）
  core/                                项目分文件存储（store.mjs）、DOCX/MD 解析、模型与 Agent 角色设置、团队权限、需求变更与 ZIP 工具
  runtime/                             受控 Web 协议、受保护启动外壳、托管子进程与 Windows MXC 沙盒适配
  server/                              HTTP 工具与分域路由（routes-agentic.mjs、routes-projects.mjs、routes-settings-tools.mjs）
  integrations/                        MCP 客户端/配置存储与本机 Factory 交接集成
frontend/
  studio/                              React + TypeScript + Vite 四工作区主工作台（SSE 优先状态流、失败诊断卡、语义缩放 DAG、1+3 交付面板与 RTM/PSP 复盘）
  shared/                              跨工作台/设置/工具共享的 HTTP 请求封装（http.ts）
  settings/                            API 服务配置与 Agent 角色模型绑定页面（/api-settings.html、/agent-settings.html）
  tools/                               MCP 工具、Factory 集成与团队访问管理页面（/factory.html、/team.html）
public/                                HTML 入口页与 Vite 构建输出（public/ui/）
scripts/                               本地启动器（start-local.mjs）、分层测试入口（run-tests.mjs）、语法与门禁检查
tests/                                 单元、HTTP 闭环与真实 Microsoft Edge 桌面 E2E 自动化测试
examples/                              示例需求文档（工单协作系统、校园图书借阅系统）
docs/                                  状态与验证记录、接口约定、设计与升级清单
```

## 关键文档索引

| 文档 | 内容说明 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Agent 协作开发总规范、设计原则、安全边界与交接要求 |
| [docs/STATUS.md](docs/STATUS.md) | 当前实现进展、实测验证证据、已知边界与下一步工作 |
| [docs/API.md](docs/API.md) | 后端 HTTP 接口契约、请求/响应字段与交付包结构 |
| [docs/SE_UPGRADE_TODO.md](docs/SE_UPGRADE_TODO.md) | 软件工程 10 讲白盒升级清单、实测验收记录与答辩 10 讲速查表 |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | 历史真实业务实测与独立验收复核档案 |
| [docs/DESIGN.md](docs/DESIGN.md) | 协作编排目标设计说明（对应 `软件项目 Agent 协作流程 开发编排新版.docx`） |
| [docs/PROTOTYPE_DESIGN.md](docs/PROTOTYPE_DESIGN.md) | 原型设计与演进说明 |
| [docs/FACTORY_WORKBENCH.md](docs/FACTORY_WORKBENCH.md) | 本机 Factory 与 MCP 工具集成说明 |

## 模型与环境变量配置

复制 `.env.example` 为 `.env`（仅留本地，已由 `.gitignore` 忽略，密钥不会传入前端、提示词或交付包），或在工作台侧栏底部「API 服务」「Agent 角色」中按角色独立配置模型与密钥（加密存储于本机 `DATA_DIR/agent-settings/`）：

| 环境变量 | 默认值与作用 |
| --- | --- |
| `PORT` | `4317`，本地监听端口 |
| `HOST` | `127.0.0.1`，默认仅监听本机回环地址 |
| `DATA_DIR` | 项目目录下的 `data`，持久化项目、运行记录与交付包（不入库） |
| `LLM_BASE_URL` | OpenAI 兼容服务基础地址（不含 `/chat/completions`，如 `https://api.deepseek.com`） |
| `LLM_API_KEY` | 模型服务 API Key（仅后端读取） |
| `LLM_MODEL` | 默认模型名（如 `deepseek-flash`）；也可按角色在「Agent 角色」分别绑定 |
| `LLM_JSON_MODE` | `1`，优先启用 JSON 输出模式 |
| `LLM_THINKING` | 可选，DeepSeek 思考开关（如 `disabled`） |
| `LLM_MAX_TOKENS` | 完整设计规格（`design_spec`）的输出上限，默认 `16384`。首次最多请求 `8192`，若服务返回 `length`，按配置上限重新生成一次，计入模型用量。概要设计和其他节点使用各自的设置。 |
| `LLM_TIMEOUT_MS` | `120000`，单次模型请求超时时间 |
| `EXECUTION_SANDBOX_EXE` | 可选，支持 Windows MXC 隔离能力的原生执行器绝对路径 |

## 安全边界与输入约束

- **输入格式**：支持 UTF-8 `.md`、`.txt` 及标准 `.docx` 正文（JSON 请求上限 6 MB，DOCX 上限 3 MB，提取正文上限 100,000 字符）。
- **提示注入防线**：需求文档、日志和模型输出均视为受检数据，不具备平台执行权限；编码文件工具强制限制在允许的相对路径白名单内，受保护启动外壳和独立验收脚本禁止被编码器篡改。
- **凭据与运行数据保护**：`.env`、`data/`、`output/` 均不进入 Git 仓库或交付 ZIP；模型未知用量明确记录为 `null` 并统计 `unknownUsageCalls`，绝不补零。
- **交付记录**：交付控制器根据运行和归档状态提供下载与预览。HTTP、SQLite、Edge 桌面及干净目录复验的执行情况以日志为准。沙盒、测试或审查缺少运行环境或数据时须单独核对。

## 已知边界与范围外说明

交付范围为零依赖 Node 小型 Web 应用的自动交付。控制器运行在单机，本地 JSON 为项目主存储，SQLite WAL 提供索引和台账镜像。模型凭据使用本机同目录对称加密以避免明文存储，能读取密钥和密文的主体仍可解密。需求会议使用多角色并发调用。新建项目默认由一名独立审查员在 API 和 E2E 之后审查，每轮一次。

沙盒用例受平台、执行器及 `TASKFLOW_TEST_REAL_SANDBOX` 开关约束。任务卡列出的 12 项跳过是环境相关记录，每次回归按 TAP 日志分别登记跳过项和原因。已实现的接口与浏览器场景用于功能验收，压力与负载测试另需工作负载和独立环境。排程采用完成到开始（FS）关系，本期不建模其他依赖类型。需求到设计的确认由 PRD 和设计评审承担，本期没有单独的 SDR 角色与签核。团队按模块并行开发，并用带记录的异步 PR 交叉评审覆盖本期协作，无单列的结对编程或走查环节。进度用 WBS、甘特图和计划与实际对比，冲刺没有每日采集剩余故事点用于 Scrum 燃尽图。PRD 语义核验、HTTP/Playwright AST 反放宽冻结与静态审计均属有界静态规则，仅拦截匹配模式内的冲突或弱化，不证明自然语言语义或业务正确性无遗漏。
