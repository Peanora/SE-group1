# Taskflow 通用工程接管与分级验收架构（Wave 0–Wave 4）

本文档记录 `feat/universal-delivery-waves` 分支围绕**诚实验收分级、通用项目接管、Playwright 通用化、动态主 Router 与双层持久记忆、统一执行器边界**完成的五阶段实现与离线验证范围。

> [!NOTE]
> 本轮全部验证均为本地离线确定性测试（真实模型调用 **0 次**）。跨项目真实模型交付成功率仍需在明确用量授权后运行基准题实测。

## 一、五阶段能力与实现映射

| 阶段 | 核心能力 | 主要实现文件 | 离线验证测试 |
| --- | --- | --- | --- |
| **Wave 0** | L1/L2/L3 诚实验收分级、消除首页探活假 `REQ` 标签与假 E2E 标题、19 技术栈一致性审计、本机 `http-process` 运行器 | [contracts.mjs](../lib/core/contracts.mjs)、[verification-level.mjs](../lib/agentic/workflow/verification-level.mjs)、[capability-audit.mjs](../lib/stacks/capability-audit.mjs)、[native-http-runtime.mjs](../lib/runtime/native-http-runtime.mjs)、[multi-stack-acceptance.mjs](../lib/agentic/acceptance/multi-stack-acceptance.mjs)、[rtm.mjs](../lib/agentic/reports/rtm.mjs) | [wave0-honest-verification.test.mjs](../tests/wave0-honest-verification.test.mjs) |
| **Wave 1** | 声明式 `.taskflow/project.json` 清单、`ProjectOnboarder` 自动摸底与干跑校验、统一 `ProjectAdapter` 接口、多工具链安全命令解析 | [project-manifest.mjs](../lib/runtime/project-manifest.mjs)、[project-onboarder.mjs](../lib/runtime/project-onboarder.mjs)、[project-adapter.mjs](../lib/runtime/project-adapter.mjs)、[brownfield-verification.mjs](../lib/agentic/workflow/brownfield-verification.mjs)、[routes-agentic.mjs](../lib/server/routes-agentic.mjs) | [wave1-onboarding-and-adapter.test.mjs](../tests/wave1-onboarding-and-adapter.test.mjs) |
| **Wave 2** | 通用 Playwright 桥接与白屏崩溃检测、本地多端口白名单、解除分阶段调度单栈锁死、可执行公共契约冻结闸门、跨阶段断言生命周期与独立裁决 | [playwright-universal.mjs](../lib/agentic/acceptance/playwright-universal.mjs)、[playwright-native.mjs](../lib/agentic/acceptance/playwright-native.mjs)、[StageEditor.tsx](../frontend/studio/stages/StageEditor.tsx)、[context.mjs](../lib/agentic/nodes/context.mjs)、[contract-freeze.mjs](../lib/agentic/workflow/contract-freeze.mjs)、[assertion-lifecycle.mjs](../lib/agentic/acceptance/assertion-lifecycle.mjs) | [wave2-universal-playwright-and-contracts.test.mjs](../tests/wave2-universal-playwright-and-contracts.test.mjs) |
| **Wave 3** | 全栈/存量仓通用策略入口、动态执行拓扑主 Router（含成本止损与根因驱动）、基于证据的 Worker 监督器、SQLite 双层持久项目与岗位记忆 + 主管中转协作账本 | [strategy.mjs](../lib/agentic/workflow/strategy.mjs)、[topology-router.mjs](../lib/agentic/workflow/topology-router.mjs)、[worker-supervisor.mjs](../lib/agentic/workflow/worker-supervisor.mjs)、[project-memory-store.mjs](../lib/agentic/memory/project-memory-store.mjs) | [wave3-router-supervision-memory.test.mjs](../tests/wave3-router-supervision-memory.test.mjs) |
| **Wave 4** | 统一 `AgentExecutor` 协议（原生编码优先、API Agent 清晰边界）、环境变量凭据剥离与事后边界核查、跨项目异构基准矩阵（Bench A/B/C）与假通过率记分卡 | [executor-protocol.mjs](../lib/agentic/executors/executor-protocol.mjs)、[universal-suite.mjs](../lib/agentic/benchmarks/universal-suite.mjs) | [wave4-executor-and-benchmarks.test.mjs](../tests/wave4-executor-and-benchmarks.test.mjs) |

## 二、未验证与待授权项

- 真实模型端到端运行 Bench A（React + FastAPI）、Bench B（存量 Git 仓库）与 Bench C（Python CLI）尚未执行（需显式用量授权）。
- Electron、Android、Unity 等专用桌面/移动端/引擎运行时仍停留在 `L1_EXECUTION` / `L2_ENGINEERING`，交付报告会将其未验证范围显式透出在 `unverifiedScopes`。
