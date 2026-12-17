# Taskflow 通用工程接管与分级验收架构（Wave 0–Wave 4）

本文档记录 `feat/universal-delivery-waves` 分支围绕**诚实验收分级、通用项目接管、Playwright 通用化、动态主 Router 与双层持久记忆、统一执行器边界**完成的五阶段实现与离线验证范围。

> [!NOTE]
> Wave 0–5 全部核心模块已完成离线回归（`npm test` 1,259 项全绿），并在获得显式授权后，使用本机 Antigravity CLI（`cli-agy` / `gemini-4-neon-medium`）完成了 Bench B、Bench C、Bench A 三道异构基准题的真实模型端到端实测。

## 一、五阶段能力与实现映射

| 阶段 | 核心能力 | 主要实现文件 | 离线验证测试 |
| --- | --- | --- | --- |
| **Wave 0** | L1/L2/L3 诚实验收分级、消除首页探活假 `REQ` 标签与假 E2E 标题、19 技术栈一致性审计、本机 `http-process` 运行器 | [contracts.mjs](../lib/core/contracts.mjs)、[verification-level.mjs](../lib/agentic/workflow/verification-level.mjs)、[capability-audit.mjs](../lib/stacks/capability-audit.mjs)、[native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs)、[multi-stack-acceptance.mjs](../lib/agentic/acceptance/multi-stack-acceptance.mjs)、[rtm.mjs](../lib/agentic/reports/rtm.mjs) | [wave0-honest-verification.test.mjs](../tests/wave0-honest-verification.test.mjs) |
| **Wave 1** | 声明式 `.taskflow/project.json` 清单、`ProjectOnboarder` 自动摸底与干跑校验、统一 `ProjectAdapter` 接口、多工具链安全命令解析 | [project-manifest.mjs](../lib/runtime/project-manifest.mjs)、[project-onboarder.mjs](../lib/runtime/project-onboarder.mjs)、[project-adapter.mjs](../lib/runtime/project-adapter.mjs)、[brownfield-verification.mjs](../lib/agentic/workflow/brownfield-verification.mjs)、[routes-agentic.mjs](../lib/server/routes-agentic.mjs) | [wave1-onboarding-and-adapter.test.mjs](../tests/wave1-onboarding-and-adapter.test.mjs) |
| **Wave 2** | 通用 Playwright 桥接与白屏崩溃检测、本地多端口白名单、解除分阶段调度单栈锁死、可执行公共契约冻结闸门、跨阶段断言生命周期与独立裁决 | [playwright-universal.mjs](../lib/agentic/acceptance/playwright-universal.mjs)、[playwright-native.mjs](../lib/agentic/acceptance/playwright-native.mjs)、[StageEditor.tsx](../frontend/studio/stages/StageEditor.tsx)、[context.mjs](../lib/agentic/nodes/context.mjs)、[contract-freeze.mjs](../lib/agentic/workflow/contract-freeze.mjs)、[assertion-lifecycle.mjs](../lib/agentic/acceptance/assertion-lifecycle.mjs) | [wave2-universal-playwright-and-contracts.test.mjs](../tests/wave2-universal-playwright-and-contracts.test.mjs) |
| **Wave 3** | 全栈/存量仓通用策略入口、动态执行拓扑主 Router（含成本止损与根因驱动）、基于证据的 Worker 监督器、SQLite 双层持久项目与岗位记忆 + 主管中转协作账本 | [strategy.mjs](../lib/agentic/workflow/strategy.mjs)、[topology-router.mjs](../lib/agentic/workflow/topology-router.mjs)、[worker-supervisor.mjs](../lib/agentic/workflow/worker-supervisor.mjs)、[project-memory-store.mjs](../lib/agentic/memory/project-memory-store.mjs) | [wave3-router-supervision-memory.test.mjs](../tests/wave3-router-supervision-memory.test.mjs) |
| **Wave 4** | 统一 `AgentExecutor` 协议（原生编码优先、API Agent 清晰边界）、环境变量凭据剥离与事后边界核查、跨项目异构基准矩阵（Bench A/B/C）与假通过率记分卡 | [executor-protocol.mjs](../lib/agentic/executors/executor-protocol.mjs)、[universal-suite.mjs](../lib/agentic/benchmarks/universal-suite.mjs) | [wave4-executor-and-benchmarks.test.mjs](../tests/wave4-executor-and-benchmarks.test.mjs) |
| **Wave 5** | 主链路接线（`multi-stack-acceptance` 真实通用 Playwright、`stage-verification` 非零依赖隔离、`native-coder` 跨运行持久化记忆、`brownfield-nodes` 摸底/监督/通用浏览器验收）与实测脚本 | [native-coder.mjs](../desktop/cli/native-coder.mjs)、[brownfield-nodes.mjs](../lib/agentic/workflow/brownfield-nodes.mjs)、[run-universal-benchmarks.mjs](../scripts/run-universal-benchmarks.mjs) | [wave5-main-loop-wiring.test.mjs](../tests/wave5-main-loop-wiring.test.mjs) |

## 二、已授权真实模型实测记录（`cli-agy` / `gemini-4-neon-medium`）

- **首轮试跑（基线 `056678c`，2026-12-18）**：共发起 `2` 次原生回合（未知用量 `0` 次），3 题均失败（0/3），暴露并定位两处真实环境与脚本问题：① Windows 下 `python` 命中 Microsoft Store 占位别名返回退出码 `9009`（已在 `f0035e8` 让 [native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs) 通过 [python-installation.mjs](../lib/runtime/python-installation.mjs) 解析真实 CPython）；② 基准脚本传入 `project.source.content` 与 `resolveLlm` 三参签名缺失。
- **第二轮实测（基线 `f0035e8`，2026-12-18）**：使用本机 `cli-agy`（`gemini-4-neon-medium`），在临时目录跑通全部 3 道异构题及隐藏独立验收集，**一次性通过率 3/3（100%）、零人工干预率 100%、假通过率 0%、累计原生回合 8 次、未知用量 0 次**（注：原生回合内部子调用次数不可见）：

| 基准题 | 运行编号 / 候选提交 | 平台结论 | 隐藏独立验收 | 原生回合 | 已知输入 / 输出 token | 耗时 |
| --- | --- | --- | --- | ---: | ---: | ---: |
| **Bench B（存量 Node Git 仓库）** | `20334195-d3c7-46ef-b79d-45d66706452a` / `d5ce8e37` | `completed` | 通过（4/4 隐藏行为与回归全过，持久化记忆 +1） | 6 | 145,822 / 22,097 | 156.2s |
| **Bench C（Python 3.13 CLI 工具）** | `run-c-1` | `completed` | 通过（`unittest` + 6 项隐藏黑盒 CLI 契约全过） | 1 | 39,874 / 12,581 | 133.9s |
| **Bench A（Python HTTP+SQLite + 原生前端全栈）** | `run-a-1`（契约 `7d611607`） | `completed` | 通过（`unittest` + 通用 Playwright 探针 + 隐藏 Edge 交互/409/400/重启持久化全过） | 1 | 62,432 / 20,066 | 234.0s |

## 三、已知边界与待验证项

- 本次 Bench A 与 Bench C 使用本机 Python 3.13 标准库（当前宿主未安装 Docker、`fastapi` 或 `pytest`）；依赖第三方包与 Docker 容器的 React/Vite + FastAPI、Go、Spring Boot 仍需在开启 Docker Desktop 环境下实测。
- Bench B 实测中还发现 [verification-level.mjs](../lib/agentic/workflow/verification-level.mjs) 未读取嵌套的 `brownfieldState.brownfield.testResult.ok`（导致报告保守标为 `L1_EXECUTION`），已在同分支后续提交修复并补齐单测。
- Electron、Android、Unity 等专用桌面/移动端/引擎运行时仍停留在 `L1_EXECUTION` / `L2_ENGINEERING`，交付报告会将其未验证范围显式透出在 `unverifiedScopes`。
