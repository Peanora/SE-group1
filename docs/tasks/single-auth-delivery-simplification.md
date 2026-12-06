# 任务记录：单次授权交付简化与 Phase-2 Agentic 引擎改造

## 1. 目标与背景

- **业务目标**：基于 `AGENTS.md` 最高设计原则（降低真实软件开发总成本、以合理资源消耗和最少人工干预稳定交付满足需求的软件），排查历史运行（Run 30/31 等）耗时 43–72 分钟、调用 40–63+ 次且频繁卡在规格评审与私有验收清单 DSL 的根因，先对现有链路做实质瘦身，并在验证旧私有 DSL 结构天花板后升级为受控工具循环 Coding Agent + 独立标准测试脚本验收（Phase-2 Agentic 引擎）。
- **分支与基准**：`codex/workspace-ui`（从 `b78c2ae` 演进至 `578aff4`）。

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

## 4. 实测与验收结果汇总

| 需求 / 对比项 | 引擎与提交 | 状态 | 耗时 | 模型调用（unknown） | 独立验收与干净目录 ZIP 复验 |
| --- | --- | --- | --- | --- | --- |
| **A（计算器）** | Phase-2 Agentic (`62139fa`) | **completed** | 78.1s | 14（0） | `checks_passed`；`npm start` HTTP 200 + STOP + 端口关闭；HTTP 15/15；桌面+窄屏 Edge 2/2 |
| **B（个人任务管理，Run 31 同文）** | Phase-2 Agentic (`62139fa`) | **completed**（首轮） | 211.7s | 15（0） | `checks_passed`；`npm start` HTTP 200 + STOP + 端口关闭；HTTP 16/16（含 SQLite 重启）；桌面+窄屏 Edge 22/22 |
| **B（通用 Coding Agent 基线）** | 单循环 Coding Agent（无编排） | completed（自检） | 53.6s | 12（0） | 自测 7/7、中立 Edge 渲染通过；无独立业务 E2E、无独立审查、无 MXC 封包冷启复验 |
| **C（实验室设备预约管理）** | Phase-2 Agentic (`71257df`) | failed（预算 36 止损） | 265.9s | 36（0） | Attempt 1 & 2 后端 HTTP 5/5 全过；独立 Review 捕获 2 个真实前端 UI bug（第 1 个已自动修复），第 3 轮修复第 4 步触达预算上限 |

- **预算总览**：累计使用 **349 / 350** 次真实模型调用（Phase-1 旧流水线 178 次 + Phase-2 试跑与正式实测 159 次 + B 通用基线 12 次），0 次未知用量。
- **自动化验证**：
  - `npm run check`：`tsc --noEmit` 与 429 个脚本语法检查全部通过。
  - 新增 Agentic 专项（3 个文件）：11/11 通过（含真实 Edge 桌面+窄屏验收）。
  - 全量 `npm test`（`71257df`）：2037 项中 1911 通过、118 跳过、8 失败；修复全部 8 项旧断言对齐后（`578aff4`），对应 3 个测试文件隔离复跑 16/16 通过、0 失败（1 跳过）。

## 5. 遗留问题与下一步

1. **前端自检前移**：当前 `agentic-coder.mjs` 的 `run_self_check` 只验证 `node:test` 与 `GET /` 200，复杂前端交互缺陷要等到独立 Edge 验收才暴露，导致 C 消耗较多前端返工轮数。下一步可在 `run_self_check` 增加轻量的无头页面首屏渲染与 `pageerror` 检查，随后重新完成 **C** 的单次授权全通过与 ZIP 复验。
2. **工作台前端入口与 C 基线**：在工作台界面增加可选 `engine: "agentic"` 开关，并在获批预算后补齐 C 的通用 Coding Agent 基线对比。
