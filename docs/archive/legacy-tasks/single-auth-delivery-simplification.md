# 任务记录：单次授权交付简化与 Phase-2 Agentic 引擎改造

## 1. 目标与背景

- **业务目标**：基于 `AGENTS.md` 最高设计原则（降低真实软件开发总成本、以合理资源消耗和最少人工干预稳定交付满足需求的软件），排查历史运行（Run 30/31 等）耗时 43–72 分钟、调用 40–63+ 次且频繁卡在规格评审与私有验收清单 DSL 的根因，先对现有链路做实质瘦身，并在验证旧私有 DSL 结构天花板后升级为受控工具循环 Coding Agent + 独立标准测试脚本验收（Phase-2 Agentic 引擎）。
- **分支与基准**：`codex/workspace-ui`（从 `b78c2ae` 演进至 `3b3a7cd`）。

## 2. 根因分析（基于真实运行证据）

1. **旧规格阶段过度仪式化**：历史运行规格阶段曾消耗高达 99 次模型调用（多席会议 + 阶段清单反复补丁），而实际有效规格用 1 次结构化生成 + 1 次审查（≤ 10 次上限）即可冻结。
2. **旧私有 JSON 验收 DSL + 单次盲写文件数组的结构天花板**：
   - Phase-1 虽将规格降至 1–2 次调用、让简单需求 **A（计算器）** 稳定在 80.9s / 8–11 次调用交付（3 次通过并完成干净目录 ZIP 复验），但在中等复杂度业务 **B（个人任务管理，8 轮均失败）** 与 **C（实验室设备预约，3 轮均失败）** 上，模型每次都卡在私有 60 步 JSON DSL 的语法/步数/前置约束或盲写整包 JSON 无法看到真实运行时堆栈与错误。
3. **审查意见未按真实交付风险分级**：文档/证据索引类意见（`documentation_evidence`）反复阻塞工作代码，测试脚本缺口（`verification_gap`）误触发整包重新编码。

## 3. 主要改造与关键提交

### Phase-1：现有链路瘦身、存储拆分与止损（`b78c2ae`..`50f61a7`）
- `b78c2ae`：项目存储拆分为按运行独立文件（`split-runs-v1`），兼容旧版单文件读取与迁移。
- `cd980eb`：合并规格阶段为 1 生成 + 1 审查（`TASKFLOW_SPEC_MAX_CALLS` 默认 10），移除旧阶段清单门禁。
- `4bacd28`：验收清单与工程字面量解耦并保留反放宽校验（`assertNoAssertionRelaxation`）。
- `8fdac37`：实现三分类审查路由（`code_defect` / `verification_gap` 同提交复验 / `documentation_evidence` 降级建议 + 自动生成 `delivery/evidence-index.md`）与连续 2 轮无进展止损。
- `c5ab572`：删除约 314 行过期续跑与局部补丁分支。
- `b7faf7b`..`50f61a7`：增强旧流程诊断信息并完成 14 轮实测验证，明确证实旧私有 DSL 在 B/C 上的结构上限。

### Phase-2：受控工具循环 Coding Agent + 独立标准脚本验收（`70d74a6`..`578aff4`）
- `70d74a6`：新增 `lib/agentic-llm.mjs` 与 `lib/agentic-coder.mjs`（白名单文件工具、受保护外壳硬隔离、`node --check` + MXC 沙盒 `node --test` + `startWebRuntime` `GET /` 自检、未过自检拒绝 `finish`、逐字节校验 Git 提交）及单测 `tests/agentic-coder.test.mjs`。
- `76da40f`：新增 `lib/agentic-acceptance.mjs`（只读候选快照、平台托管 MXC 与 Edge 桥接、标准 `http.test.mjs` + `browser.test.mjs` 静态安全与反放宽校验、三分类独立 Review 路由与 `delivery/evidence-index.md` 生成）及单测 `tests/agentic-acceptance.test.mjs`。
- `8b084e8`：新增 `lib/agentic-delivery.mjs` 并接入 `server.mjs`（`engine: "agentic"`、进度/停止/下载/干净目录 `verify-archive` 接口）及集成测试 `tests/agentic-delivery-http.test.mjs`。
- `2e78aaf`..`71257df`：在实测中逐一解决 Playwright CJS 默认导出兼容、临时工作区移至 `os.tmpdir()`、重启恢复跳过与中断标记、预期 4xx 浏览器资源日志过滤、反放宽重构 helper 误报、沙盒 `os.tmpdir()` 写库说明、8192 token 截断拆分生成以及返工阶段连续只读文件不误判停滞等真实工程问题。
- `578aff4`：恢复旧 `planned-web-executor.mjs` 的 `httpAssertionFailures` 查询串脱敏并对齐 `6→8` 预留额度测试断言。
- `7b6adaa`..`3aea1d5`：为 `agentic-coder` 增加真实无头 Edge 双视口 `browserSmoke`（含 `err.stack` 行号与可见/隐藏 `data-testid` 快照）、返工时内联现有文件内容、并存 `verification_gap` 时自动刷新测试脚本、Windows SQLite `resetApp()` 重试与用例级数据库隔离。
- `3b3a7cd`：在前端工作台（`frontend/workspace/dialogs.tsx`、`frontend/workspace/controller.js`）接入 Phase-2 Agentic 引擎开关、实时进度、停止与 ZIP 下载，并新增真实桌面 1440px + 窄屏 390px Edge 回归测试 `tests/agentic-workbench-browser.test.mjs`。

## 4. 实测与验收结果汇总

| 需求 / 对比项 | 引擎与提交 | 状态 | 耗时 | 模型调用（unknown） | 独立验收与干净目录 ZIP 复验 |
| --- | --- | --- | --- | --- | --- |
| **A（计算器）** | Phase-2 Agentic (`62139fa`) | **completed** | 78.1s | 14（0） | `checks_passed`；`npm start` HTTP 200 + STOP + 端口关闭；HTTP 15/15；桌面+窄屏 Edge 2/2 |
| **B（个人任务管理，Run 31 同文）** | Phase-2 Agentic (`62139fa`) | **completed**（首轮） | 211.7s | 15（0） | `checks_passed`；`npm start` HTTP 200 + STOP + 端口关闭；HTTP 16/16（含 SQLite 重启）；桌面+窄屏 Edge 22/22 |
| **B（通用 Coding Agent 基线）** | 单循环 Coding Agent（无编排） | completed（自检） | 53.6s | 12（0） | 自测 7/7、中立 Edge 渲染通过；无独立业务 E2E、无独立审查、无 MXC 封包冷启复验 |
| **C（实验室设备预约管理）** | Phase-2 Agentic (`3aea1d5`) | **completed**（自动修复后通过） | 243.1s | 35（0） | `checks_passed`；`npm start` HTTP 200 + STOP + 端口关闭；HTTP 4/4（含 SQLite 重启）；桌面+窄屏 Edge 2/2 |
| **C（通用 Coding Agent 基线）** | 单循环 Coding Agent（无编排） | completed（自检） | 68.0s | 12（0） | 自测 8/8、`browserSmokeOk=true`、中立 Edge 渲染通过；无独立业务 E2E、无独立审查、无 MXC 封包冷启复验 |

- **预算总览**：累计使用 **475 / 500** 次真实模型调用（Phase-1 旧流水线 178 次 + Phase-2 试跑与正式实测 273 次 + B/C 通用基线 24 次），0 次未知用量。
- **最终自动化验证（`3b3a7cd`）**：
  - `npm run check`：`tsc --noEmit` 与 430 个脚本语法检查全部通过；`npm run ui:build` 通过。
  - 全量 `npm test`（`node --test --test-concurrency=4 tests/*.test.mjs`）：**2039 项中 1921 通过、0 失败、118 跳过**（既有可选环境项），含新增工作台桌面 1440px 与窄屏 390px 真实 Edge 测试。

## 5. 遗留问题与下一步

1. **压缩复杂前端返工轮数**：C 通过两轮独立 Review 自动修复前端交互缺陷后交付成功（35 次调用）。下一步可将轻量前端表单交互冒烟纳入 `run_self_check` 或按需提供浏览器诊断工具，进一步将中等复杂度业务的调用次数压向 ~15–20 次。
2. **默认引擎切换评估**：目前工作台通过授权弹窗复选框启用 `engine: "agentic"`（原默认流程 100% 兼容保留），后续可在验证多角色鉴权/更复杂多实体需求后评估切换为默认入口。
