# Taskflow 软件工程白盒研发工作台

Taskflow 是一个面向受控 Node.js Web 应用与本地 Git 存量仓库的多角色白盒研发工作台：输入 `.md` / `.txt` / `.docx` 需求文档，可视化追踪从需求评审、规格、任务编排、设计评审、并行/分层编码到独立验收、四席代码审查与交付复验的完整链路。所有通过/跳过/未验证状态均按真实执行记录输出，绝不以兜底默认值伪装通过。

## 10 节点白盒流水线架构

```text
intake (需求解析与项目冻结快照)
  │
  ▼
meeting (三席并发需求评审：产品 / 架构 / 测试 + 主持人收敛 PRD：NABCD / Persona / Scenario / NFR)
  │  └─ [可选人工确认门禁 requirePrdApproval=true → awaiting_prd_approval：批准或带意见重开最多 3 轮]
  ▼
spec (基于 PRD 基线生成结构化设计规格 spec.md / spec.json)
  │
  ▼
planning (PM 任务 DAG 拆解 + 零 LLM PERT/CPM + 真实无环与全覆盖结构门禁 + 工程级 task.md / schedule-plan.md)
  │
  ▼
design_review (前置设计评审 Checklist + 测试左移冻结 test-cases.json / test-plan.md + RMMM 风险登记册；阻塞时有界 1 轮修订)
  │
  ▼
change_impact (迭代模式自动激活：变更影响范围分析 + 锁定上一版回归基线)
  │
  ▼
coding (Layer 0 契约冻结 → Layer 1+ 互不重叠任务按独立 Git Worktree 并发运行单 Dev 子工作流 + 写白名单强校验 + 确定性合并与自检)
  │
  ├─► api_test (一等节点：基于 Repo Map 分片生成 + node:test HTTP/SQLite 重启持久化与 JUnit XML；行为失败 L1 短路直接打回 coding)
  │
  ├─► e2e_test (一等节点：真实 Microsoft Edge 桌面 1280×800 / 窄屏 390×844 验收 + 失败自动截图 PNG + JUnit XML；失败 L2 短路打回 coding)
  │
  ├─► review (一等节点：Acorn AST 静态安全审计 + ESLint + 四席并行证据审查、缺陷密度/KLOC、Bug 生命周期 + L3 定向返工/验证缺口隔离)
  │
  ▼
release (零 LLM 生成一页式 executive-summary.md / RTM / 集成测试总报告 / PSP 度量复盘 → 封存 SHA-256 ZIP → 干净目录冷启与冻结脚本复验 + 诚实 releaseGate 准出)
```

> 平台提供两种工作流模板与两种受控规模档位（`ProjectProfile`：`small-zero-dep` 默认 / `medium-modular` 中型多模块）：
> - **`standard`（默认 · 完整 SE 工作流）**：启用上述完整节点链路，支持工作流画布自定义节点开关（禁用节点真跳过并如实计入 `conditional_passed`）。
> - **`fast`（轻量快速工作流）**：跳过重型前置会议与设计评审，保留编码、独立验收、正式报告与 ZIP 复验，并显式标注降级兜底来源。

## 快速开始

环境要求：Windows、Node.js `>= 22.21.0`（含内置 `node:sqlite`）、Microsoft Edge；使用模型能力需在本地 `.env` 或页面「API 服务」配置兼容 Chat Completions 的服务（参考 [.env.example](.env.example)），沙盒冷启动复验需配置 `EXECUTION_SANDBOX_EXE`。

```powershell
npm ci
npm start
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)：

1. 点击「新建项目」，粘贴或上传 `.md` / `.txt` / `.docx` 需求文档并创建项目。
2. 点击「自动开发并交付」，选择工作流模板（默认 `standard`），可按需启用 PRD 人工确认门禁或在画布编辑节点依赖与开关，确认模型用量授权后启动。
3. 运行中和完成后可在顶部 4 个工作台视图查看白盒过程与产物：
   - **需求与规格**：需求原文、需求变更草稿与差异、PRD 基线与设计规格；
   - **任务编排图**：交互式 DAG（高亮 CPM 关键路径、展示 PERT/ES-EF/TF 与分层/并行 Git Commit SHA）、工程级任务清单、**甘特图（Gantt）**；
   - **开发与验收**：白盒节点检查器（提示词、紧凑 JSON 交接契约、轮次防覆盖日志、E2E 失败 PNG 截图预览、PRD 审批门禁、四席审查与 Bug 生命周期）、在线预览、源码包文件树与带回归基线保护的增量迭代；
   - **运行与追溯**：默认首屏展示**一页决策摘要（`executive-summary.md`）**，支持切换 RTM 追踪矩阵、集成测试报告、PSP 复盘报告与完整事件时间线；如存在跳过项或未测需求，顶部醒目展示有条件交付告警。
4. 验收通过且干净目录 ZIP 复验满足准出条件后，可在线预览、浏览源码与独立验收脚本、下载正式源码 ZIP，或在保留原版本只读的前提下发起定向增量迭代。

### 常用脚本命令

| 命令 | 说明 |
| --- | --- |
| `npm start` | 构建 Studio 前端并在本机启动服务（默认 `http://127.0.0.1:4317`） |
| `npm run dev` | 构建前端并以 `node --watch server.mjs` 监视服务端变更 |
| `npm run ui:build` | 使用 Vite 构建 `frontend/` 到 `public/ui/` |
| `npm run ui:watch` | 监视模式构建前端资源 |
| `npm run ui:typecheck` | 运行 `tsc --noEmit` 检查前端 TypeScript 类型 |
| `npm run check` | 运行双端 TypeScript 类型检查 + 全量 `.mjs`/`.cjs` 语法检查 + Markdown 断链及禁止 `file://` 检查 |
| `npm run lint` | 运行 ESLint 基线门禁（改动与新增文件必须 0 警告） |
| `npm test` | 构建前端并运行全量自动化单测、HTTP 集成测试与真实 Edge 双视口 E2E 测试（零付费模型调用） |
| `npm run agentic:test` | 运行核心 Agentic 编码、验收、HTTP 与浏览器集成测试子集 |
| `npm run model:check` | 使用本地 `.env` 发送一条简短真实模型连通性检查（会产生正常 API 用量） |
| `npm run factory:install` | 安装可选的本机 Factory 运行环境（详见 [FACTORY_WORKBENCH.md](docs/FACTORY_WORKBENCH.md)） |

## 项目结构导航

```text
server.mjs                                    HTTP 入口、静态资源与模块化路由装配
lib/
  agentic/
    context.mjs                               流水线节点定义、白盒追踪器与紧凑机器 JSON 交接契约
    llm.mjs                                   OpenAI 兼容 Chat Completions / 工具调用封装、真实用量记账与凭据防泄漏
    meeting.mjs                               三席并发需求评审会议 + 主持人收敛 PRD（NABCD/Persona/Scenario/NFR）
    planning.mjs                              设计规格、PM 任务 DAG 规划、真实结构/覆盖门禁与工程级 task.md 渲染
    schedule.mjs                              零 LLM 确定性 PERT 三点估算 + CPM 关键路径算法与 schedule-plan.md
    design-review.mjs                         前置设计评审 Checklist、测试左移（test-cases.json / test-plan.md）与 RMMM 风险表
    risk.mjs                                  动态 RMMM 风险登记册演进引擎
    coder.mjs                                 单 Dev 子工作流与拓扑分层编码主调度
    coder/
      parallel-subworkflow.mjs                绿地多 Worktree 真并行单 Dev 子工作流扇出与确定性集成合并
      write-scope.mjs                         编码写权限路径白名单强校验
      repo-map.mjs                            轻量静态 Repo Map 摘要器（导出、路由、SQL 表、DOM testid）
      stage-loop.mjs                          受控工具循环与单层/终层自检
      tool-handlers.mjs                       受控文件/检索/探测/提交工具分发器
      workspace.mjs                           工作区路径安全、脱敏、上下文压缩与增量 Git 提交
      self-check.mjs                          受控单测与无头 Edge 双视口冒烟自检
      browser-probe.mjs                       声明式受控浏览器交互探测工具（probe_browser）
    brownfield.mjs                            本地存量 Git 仓库隔离 Worktree 增量编码与最小白名单环境测试执行
    parallel-coder.mjs                        存量模式多 Worktree 并行任务选择与集成引擎
    static-audit.mjs                          Acorn AST 静态安全/规范审计器 + ESLint 联动
    acceptance.mjs                            独立分片测试生成、脚本校验与证据索引
    acceptance/
      generation-context.mjs                  基于 Repo Map 与路由/DOM 索引的紧凑测试生成上下文
      harness-source.mjs                      内置独立验收运行时（HTTP/Cookie/SQLite 隔离与 E2E 失败自动截屏）
      junit.mjs                               零 LLM 标准 JUnit XML 报告渲染器
      runner.mjs                              独立 HTTP + 桌面/窄屏 Microsoft Edge 测试执行器
      validation.mjs                          基于 Acorn AST 的严格测试校验与反放宽守卫
      review.mjs                              四席并行证据代码审查、缺陷密度/KLOC 与跨轮次 Bug 生命周期
    review/                                   审查决策、Checklist、ESLint、证据校验、Bug 状态机与知识库子模块
    reports.mjs                               零 LLM 聚合引擎：一页决策摘要、RTM、集成测试总报告与 PSP 复盘
    delivery.mjs                              绿地工作流编排入口（按拓扑调度执行一等节点与有界返工循环）
    delivery/                                 服务状态机、检查点制品引用化、PRD 审批、迭代回归、ZIP 封存冷启复验与在线预览
    nodes/                                    一等节点处理器（intake/meeting/spec/planning/design-review/change-impact/coding/api-test/e2e-test/review/release）
    workflow-engine.mjs                       可编辑工作流草稿/锁版与存量模式可控状态机
    workflow-validator.mjs                    三层静态图校验与变更影响面分析
    workflow/                                 共享拓扑调度器（scheduler.mjs）、共享前置阶段（shared-stages.mjs）、存量节点与控制句柄
    prompts/                                  各阶段结构化提示词模板
  core/                                       项目分文件存储（store.mjs）、SQLite WAL 台账（sqlite-store.mjs）、契约、角色设置与团队权限
  runtime/                                    受控 Web 协议与运行时、ProjectProfile 规模档位、Git Worktree 与沙盒适配
  server/                                     HTTP 工具、SSE 广播与分域路由（routes-agentic / routes-projects / routes-settings-tools）
  integrations/                               MCP 客户端/配置存储与本机 Factory 交接集成
frontend/
  studio/                                     React + TypeScript + Vite 主工作台（白盒节点检查器、DAG/甘特图、一页决策摘要、截图预览）
  settings/                                   API 服务配置与 Agent 角色模型绑定页面
  tools/                                      MCP 工具、Factory 集成与团队访问管理页面
  components/                                 共享基础 UI 组件
public/                                       HTML 入口页与 Vite 构建输出（public/ui/）
scripts/                                      本地启动器、语法检查、ESLint 门禁、断链与绝对路径守卫、多项目消融评测脚本
tests/                                        单元、HTTP 闭环、取消路径、并行子工作流、AST 校验与真实 Edge E2E 自动化测试
examples/                                     示例需求与 3 档梯度评测基准（eval-benchmarks/）
docs/                                         架构实现说明、接口契约、状态与验证记录、团队文档与历史归档
```

## 关键文档索引

| 文档 | 内容说明 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 仓库协作开发总规范、质量门禁、安全边界与交接要求 |
| [docs/PROTOTYPE_DESIGN.md](docs/PROTOTYPE_DESIGN.md) | 当前真实实现结构、数据流图、并行子工作流与安全边界说明 |
| [docs/STATUS.md](docs/STATUS.md) | 当前基线状态、全量实测证据、已知边界与待办项 |
| [docs/API.md](docs/API.md) | 完整后端 HTTP 接口契约（交付、工作流、项目/变更、团队权限、模型配置、MCP、Factory） |
| [docs/team/architecture-evolution-plan.md](docs/team/architecture-evolution-plan.md) | 架构缺陷总账（D-01～D-10）与分步演进验收清单 |
| [docs/team/team_division_plan.md](docs/team/team_division_plan.md) | 6 人模块分工、协作门禁与验收方案 |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | 历史真实业务实测与独立验收复核档案 |
| [docs/FACTORY_WORKBENCH.md](docs/FACTORY_WORKBENCH.md) | 本机 Factory 与 MCP 工具集成说明 |

## 模型与环境变量配置

复制 `.env.example` 为 `.env`（仅留本地，已由 `.gitignore` 忽略，密钥不会传入前端、提示词、子进程白名单环境或交付包），或在网页顶栏「API 服务」「Agent 角色」中按角色独立配置模型与密钥：

| 环境变量 | 默认值与作用 |
| --- | --- |
| `PORT` | `4317`，本地监听端口 |
| `HOST` | `127.0.0.1`，默认仅监听本机回环地址 |
| `DATA_DIR` | 项目目录下的 `data`，持久化项目、运行记录与交付包（不入库） |
| `LLM_BASE_URL` | OpenAI 兼容服务基础地址（不含 `/chat/completions`） |
| `LLM_API_KEY` | 模型服务 API Key（仅后端读取，存量测试子进程严格剥离） |
| `LLM_MODEL` | 默认模型名；也可按角色在「Agent 角色」分别绑定 |
| `LLM_JSON_MODE` | `1`，优先启用 JSON 输出模式 |
| `LLM_THINKING` | 可选，思考开关（如 `disabled`） |
| `LLM_MAX_TOKENS` | 可选，单次最大输出 Token 数（建议 `16384`） |
| `LLM_TIMEOUT_MS` | `120000`，单次模型请求超时时间 |
| `EXECUTION_SANDBOX_EXE` | 可选，支持 Windows MXC 隔离能力的原生执行器绝对路径 |

## 安全边界与已知范围说明

- **输入与路径保护**：支持 UTF-8 `.md`、`.txt` 及标准 `.docx` 正文；需求文档、日志与模型输出均视为受检数据；编码写工具强制受 `writePaths` 白名单与相对路径边界约束，受保护启动外壳与独立验收脚本禁止被编码器篡改。
- **凭据与运行隔离**：`.env`、`data/`、`output/` 均不入库或进交付 ZIP；模型未知用量明确记录为 `null` 并统计 `unknownUsageCalls`；存量测试命令以严格白名单环境运行，彻底阻断 `LLM_API_KEY` 等密钥向测试子进程泄露。
- **诚实准出原则**：沙盒冷启动在未配置 `EXECUTION_SANDBOX_EXE` 时显式记为 `skipped`（`passed: null`、`checks_passed_cold_start_skipped`）；任一测试/审查节点被跳过或 RTM 存在未测需求时，`releaseGate` 如实标为 `conditional_passed` 并列出告警，绝不伪装全绿。
- **范围外说明**：绿地默认交付范围为零依赖原生 Node.js Web 应用（支持 `small-zero-dep` / `medium-modular` 档位）；存量模式支持对本地多技术栈仓库进行隔离 Worktree 增量改造；压力/负载测试与每日故事点燃尽图不在本期范围内。
