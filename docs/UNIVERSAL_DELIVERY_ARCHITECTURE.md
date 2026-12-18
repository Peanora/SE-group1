# Taskflow 通用工程接管与分级验收架构（Wave 0–Wave 7）

本文档记录 `feat/universal-delivery-waves` 分支围绕**诚实验收分级、通用项目接管、Playwright 通用化、动态主 Router 与双层持久记忆、统一执行器边界、以及单 Dev MVP 极简工作流接线**完成的实现与验证范围。

> [!NOTE]
> Wave 0–6 全部核心模块已完成离线回归与类型/语法/Lint 门禁检查，并在获得显式授权后，使用本机 Antigravity CLI（`cli-agy` / `gemini-4-neon-medium`）完成了 Bench B/C/A 三道异构基准题以及「Taskflow 最初最简易版单 Dev MVP」自举实测。

## 一、五阶段能力与实现映射

| 阶段 | 核心能力 | 主要实现文件 | 离线验证测试 |
| --- | --- | --- | --- |
| **Wave 0** | L1/L2/L3 诚实验收分级、消除首页探活假 `REQ` 标签与假 E2E 标题、19 技术栈一致性审计、本机 `http-process` 运行器 | [contracts.mjs](../lib/core/contracts.mjs)、[verification-level.mjs](../lib/agentic/workflow/verification-level.mjs)、[capability-audit.mjs](../lib/stacks/capability-audit.mjs)、[native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs)、[multi-stack-acceptance.mjs](../lib/agentic/acceptance/multi-stack-acceptance.mjs)、[rtm.mjs](../lib/agentic/reports/rtm.mjs) | [wave0-honest-verification.test.mjs](../tests/wave0-honest-verification.test.mjs) |
| **Wave 1** | 声明式 `.taskflow/project.json` 清单、`ProjectOnboarder` 自动摸底与干跑校验、统一 `ProjectAdapter` 接口、多工具链安全命令解析 | [project-manifest.mjs](../lib/runtime/project-manifest.mjs)、[project-onboarder.mjs](../lib/runtime/project-onboarder.mjs)、[project-adapter.mjs](../lib/runtime/project-adapter.mjs)、[brownfield-verification.mjs](../lib/agentic/workflow/brownfield-verification.mjs)、[routes-agentic.mjs](../lib/server/routes-agentic.mjs) | [wave1-onboarding-and-adapter.test.mjs](../tests/wave1-onboarding-and-adapter.test.mjs) |
| **Wave 2** | 通用 Playwright 桥接与白屏崩溃检测、本地多端口白名单、解除分阶段调度单栈锁死、可执行公共契约冻结闸门、跨阶段断言生命周期与独立裁决 | [playwright-universal.mjs](../lib/agentic/acceptance/playwright-universal.mjs)、[playwright-native.mjs](../lib/agentic/acceptance/playwright-native.mjs)、[StageEditor.tsx](../frontend/studio/stages/StageEditor.tsx)、[context.mjs](../lib/agentic/nodes/context.mjs)、[contract-freeze.mjs](../lib/agentic/workflow/contract-freeze.mjs)、[assertion-lifecycle.mjs](../lib/agentic/acceptance/assertion-lifecycle.mjs) | [wave2-universal-playwright-and-contracts.test.mjs](../tests/wave2-universal-playwright-and-contracts.test.mjs) |
| **Wave 3** | 全栈/存量仓通用策略入口、动态执行拓扑主 Router（含成本止损与根因驱动）、基于证据的 Worker 监督器、SQLite 双层持久项目与岗位记忆 + 主管中转协作账本 | [strategy.mjs](../lib/agentic/workflow/strategy.mjs)、[topology-router.mjs](../lib/agentic/workflow/topology-router.mjs)、[worker-supervisor.mjs](../lib/agentic/workflow/worker-supervisor.mjs)、[project-memory-store.mjs](../lib/agentic/memory/project-memory-store.mjs) | [wave3-router-supervision-memory.test.mjs](../tests/wave3-router-supervision-memory.test.mjs) |
| **Wave 4** | 统一 `AgentExecutor` 协议（原生编码优先、API Agent 清晰边界）、环境变量凭据剥离与事后边界核查、跨项目异构基准矩阵（Bench A/B/C）与假通过率记分卡 | [executor-protocol.mjs](../lib/agentic/executors/executor-protocol.mjs)、[universal-suite.mjs](../lib/agentic/benchmarks/universal-suite.mjs) | [wave4-executor-and-benchmarks.test.mjs](../tests/wave4-executor-and-benchmarks.test.mjs) |
| **Wave 5** | 主链路接线（`multi-stack-acceptance` 真实通用 Playwright、`stage-verification` 非零依赖隔离、`native-coder` 跨运行持久化记忆、`brownfield-nodes` 摸底/监督/通用浏览器验收）与实测脚本 | [native-coder.mjs](../desktop/cli/native-coder.mjs)、[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs)、[run-universal-benchmarks.mjs](../scripts/run-universal-benchmarks.mjs) | [wave5-main-loop-wiring.test.mjs](../tests/wave5-main-loop-wiring.test.mjs) |
| **Wave 6** | 正式入口默认挂载持久记忆（`server.mjs` / `desktop/host.mjs`）、`single_dev_mvp` 一等预设与动态拓扑接线、存量 `e2e_test` 证据与干净提交临时副本隔离验证、Windows CPython FastAPI/pytest 运行支持 | [server.mjs](../server.mjs)、[host.mjs](../desktop/host.mjs)、[contracts.mjs](../lib/core/contracts.mjs)、[brownfield.mjs](../lib/agentic/brownfield.mjs)、[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs)、[project-adapter.mjs](../lib/runtime/project-adapter.mjs)、[native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs) | [wave6-single-dev-mvp-wiring.test.mjs](../tests/wave6-single-dev-mvp-wiring.test.mjs) |
| **Wave 7** | `.taskflow/project.json` 命令指纹信任授权、`mcpStore` / `mcp-client` 接入 `ProjectAdapter` 独立验收与 L2/L3 分级、存量有界自动返工（含成本止损）与仓库 `commands.e2e` 执行、Studio 前端 `single_dev_mvp` 入口/指纹授权/L1-L3/长期记忆面板 | [command-trust.mjs](../lib/runtime/command-trust.mjs)、[mcp-verifier.mjs](../lib/runtime/mcp-verifier.mjs)、[brownfield-runner.mjs](../lib/agentic/workflow/brownfield-runner.mjs)、[Modals.tsx](../frontend/studio/Modals.tsx)、[UniversalDeliveryCard.tsx](../frontend/studio/UniversalDeliveryCard.tsx) | [wave7-universal-bridges-and-rework.test.mjs](../tests/wave7-universal-bridges-and-rework.test.mjs) |
| **P0–P2 深化** | 诚实验收分级修复（探针降 L2、MCP fail-closed、跨栈交互式真 L3）、动态拓扑/监督器/契约冻结主链路实接、Codex `thread/resume` 与 `thread/fork`、项目常驻 Bot 班底 + 换班蒸馏 + 主管中转协作台及桌面端面板 | [verification-level.mjs](../lib/agentic/workflow/verification-level.mjs)、[playwright-universal.mjs](../lib/agentic/acceptance/playwright-universal.mjs)、[app-server.mjs](../desktop/cli/app-server.mjs)、[resident-bots.mjs](../lib/agentic/roster/resident-bots.mjs)、[routes-roster.mjs](../lib/server/routes-roster.mjs)、[ResidentBotsPanel.tsx](../frontend/desktop/ResidentBotsPanel.tsx) | [p0-p2-reliability-and-resident-bots.test.mjs](../tests/p0-p2-reliability-and-resident-bots.test.mjs) |

## 二、已授权真实模型实测记录（`cli-agy` / `gemini-4-neon-medium`）

- **首轮试跑（基线 `056678c`，2026-12-18）**：共发起 `2` 次原生回合（未知用量 `0` 次），3 题均失败（0/3），暴露并定位两处真实环境与脚本问题：① Windows 下 `python` 命中 Microsoft Store 占位别名返回退出码 `9009`（已在 `f0035e8` 让 [native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs) 通过 [python-installation.mjs](../lib/runtime/python-installation.mjs) 解析真实 CPython）；② 基准脚本传入 `project.source.content` 与 `resolveLlm` 三参签名缺失。
- **第二轮实测（基线 `f0035e8`，2026-12-18）**：使用本机 `cli-agy`（`gemini-4-neon-medium`），在临时目录跑通全部 3 道异构题及隐藏独立验收集，**一次性通过率 3/3（100%）、零人工干预率 100%、假通过率 0%、累计原生回合 8 次、未知用量 0 次**（注：原生回合内部子调用次数不可见）：

| 基准题 | 运行编号 / 候选提交 | 平台结论 | 隐藏独立验收 | 原生回合 | 已知输入 / 输出 token | 耗时 |
| --- | --- | --- | --- | ---: | ---: | ---: |
| **Bench B（存量 Node Git 仓库）** | `20334195-d3c7-46ef-b79d-45d66706452a` / `d5ce8e37` | `completed` | 通过（4/4 隐藏行为与回归全过，持久化记忆 +1） | 6 | 145,822 / 22,097 | 156.2s |
| **Bench C（Python 3.13 CLI 工具）** | `run-c-1` | `completed` | 通过（`unittest` + 6 项隐藏黑盒 CLI 契约全过） | 1 | 39,874 / 12,581 | 133.9s |
| **Bench A（Python HTTP+SQLite + 原生前端全栈）** | `run-a-1`（契约 `7d611607`） | `completed` | 通过（`unittest` + 通用 Playwright 探针 + 隐藏 Edge 交互/409/400/重启持久化全过） | 1 | 62,432 / 20,066 | 234.0s |

### 单 Dev MVP 自举实测记录（`single_dev_mvp` 预设，`cli-agy` / `gemini-4-neon-medium`，2026-12-18）

通过真实 `createApp` + 默认 SQLite 持久记忆 + `single_dev_mvp` 预设，对「Taskflow Mini 最初最简易版单 Dev MVP（Node 22 HTTP + `node:sqlite` + 单页 UI + 单 Dev 执行器）」进行实测，累计暴露并修复两处工作区污染缺陷和一处成本退化：

- **Run #1（基线 `3291538`）**：`coding`、`api_test`、`e2e_test`、`review` 全部一次通过（5 原生回合，未知用量 0），但 `release` 因 `e2e_test` 原地起服务生成未跟踪 `data.sqlite` 触发 fail-closed 拦截 → 已在 `be10563` 修复为临时隔离副本运行 `e2e_test`。
- **Run #2（基线 `be10563`）**：工作流端到端 `completed`，隐藏验收 API 与 SQLite 重启持久化通过，仅脚本调用 `launchEdgeBrowser` 返回值错误。
- **Run #3（基线 `be10563`）**：`coding` 1 回合通过（未知用量 0），但 `api_test` 暴露 `runRepoVerifyCommand` 原地跑单测写出的临时数据库污染 worktree → 已在 `5d9772b` 将干净提交的仓库验证同样隔离至临时副本。
- **Run #4（基线 `5d9772b`）**：`coding`、`api_test`、`e2e_test` 全绿（5 原生回合，未知用量 0），但 `review` 仍默认 4 席并发占 78.7% Token 且 1 席截断导致 `incomplete` → 已在 `9fcbf11` 为 `single_dev_mvp` 预设切换单席独立审查。
- **Run #5（基线 `9fcbf11`，运行编号 `645030c1-51f1-4e98-88f4-94a3f070f7cb`，提交 `9e2d8408`）**：
  - 全链路状态：`completed`（`meeting`/`spec`/`planning`/`design_review` 均跳过，`coding`/`api_test`/`e2e_test`/`review`/`release` 全通过），验证等级 `L3_DOMAIN_ACCEPTANCE`（`realBrowserExecuted: true`）。
  - 模型消耗：**仅 2 次原生回合**（编码 1 次 + 单席独立审查 1 次，未知用量 0 次，111,023 输入 / 28,089 输出 token，总耗时 242.7s）。
  - 持久记忆核验：Layer 1 记忆条目 `2` 条（预置规范注入编码提示词 + 完成后自动写入 ADR），Layer 2 原生岗位句柄 `codingSeatPersisted: true`。
  - 隐藏独立验收：`health_200`、`empty_project_400`、`create_project_201`、`trigger_single_dev_run`（`logs: 3`、`artifacts: 3`、`verifyOk: true`）、`sqlite_restart_persistence`（重启后保留项目与运行记录）5/5 通过；真实 Edge 浏览器成功渲染重启后的项目与完整 UI 且零 JS/页面异常，仅控制台记录 1 条浏览器默认 `/favicon.ico` 404。

- **P3 冻结平台真实模型实测（2026-12-18，`cli-agy` / `gemini-4-neon-medium`，[run-p3-benchmark.mjs](../scripts/run-p3-benchmark.mjs)）**：
  - **Track 1（真实 React 19 + Vite 8 + FastAPI + SQLite，走 `workflowEngine.startBrownfieldRun`，连续 3 次重复）**：`52f322e6`、`63886e6b`、`350fae27` 全部 `completed`，**Pass@1 = 3/3（100%）**，均通过契约冻结、真实交互式 Edge Playwright（8 次交互 + 重启持久化，真 `L3_DOMAIN_ACCEPTANCE`）与独立隐藏验收，假通过率 `0%`，累计 6 次原生回合（未知用量 0 次），单次平均 `202.3s`。
  - **Track 2（连续 V1→V2→V3 演进 + 主管中转裁决 + 换班蒸馏）**：`ae699acc` → `51ba1807` → `dafa6894` 三轮均一次通过，V1+V2+V3 联合隐藏防回归通过（累计 6 次原生回合，未知用量 0 次，耗时 `263.5s`，沉淀记忆 6 条、裁决工单 1 条）。

## 三、已知边界与待验证项

- 本机 Python 3.13 环境已安装 `fastapi`、`uvicorn`、`pytest`、`httpx`，并已通过 [wave6-single-dev-mvp-wiring.test.mjs](../tests/wave6-single-dev-mvp-wiring.test.mjs) 实测验证 `python -m pytest` + `uvicorn` + 真实 Edge Playwright 探针；但宿主仍未安装 Docker Desktop，需要 Docker 容器的跨栈（Go、Spring Boot、容器化全栈）尚未在容器中实测。
- Bench B 实测中还发现 [verification-level.mjs](../lib/agentic/workflow/verification-level.mjs) 未读取嵌套的 `brownfieldState.brownfield.testResult.ok`（导致报告保守标为 `L1_EXECUTION`），已在同分支后续提交修复并补齐单测。
- Electron、Android、Unity 等专用桌面/移动端/引擎运行时仍停留在 `L1_EXECUTION` / `L2_ENGINEERING`，交付报告会将其未验证范围显式透出在 `unverifiedScopes`。
