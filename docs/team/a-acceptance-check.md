# 模块 A 验收自查核对表（第四节第 1 步存档）

- **核对日期**：2026-12-10
- **核对基线**：`origin/main`（`5cc0b7c`）
- **核对范围**：[delivery.mjs](../../lib/agentic/delivery.mjs)、`lib/agentic/delivery/*`、`lib/agentic/nodes/*`、[workflow-engine.mjs](../../lib/agentic/workflow-engine.mjs)、[coder.mjs](../../lib/agentic/coder.mjs)、[contracts.mjs](../../lib/core/contracts.mjs)、[contracts.ts](../../frontend/studio/contracts.ts)、[TaskDagView.tsx](../../frontend/studio/TaskDagView.tsx)、[studio.css](../../frontend/studio/studio.css)，以及团队交付物 [integration-plan.md](integration-plan.md)、[integration-log.md](integration-log.md)、[integration-test-report.md](integration-test-report.md)。

## 一、逐条验收条件核对（A-1 ~ A-9）

| 条件编号 | 运行的命令 / 测试名 | 实际输出摘要 | 结论 |
| --- | --- | --- | --- |
| **A-1** | 阶段 2 合并 PR #31（`908da0f`）A1 重构提交历史与全量回归 | A1 节点化重构保持对外签名与行为不变，既有测试未改断言全部通过；当前 `5cc0b7c` 上全量 `npm test` 233 项（221 通过 / 0 失败 / 12 跳过） | **达标** |
| **A-2** | `npm run lint`（`node scripts/lint.mjs`） | 扫描 159 文件，总基线 72 警告（已由 186 收紧至 72），A 独占改动文件 0 警告，`lib/agentic/` 下新增/重构文件函数均符合 `max-lines-per-function` 门禁 | **达标** |
| **A-3** | 文件行数与 ESLint `max-params` / `max-lines-per-function` 检查 | `lib/agentic/delivery.mjs` 全文件 143 行（`runAgenticDelivery` ≤ 120 行）；`lib/agentic/delivery/service.mjs` 拆分为 10 个子模块（`service.mjs` 26 行、`lifecycle.mjs` 351 行、`prd-approval.mjs` 295 行、`preview-service.mjs` 155 行、`iteration.mjs` 152 行等） | **达标** |
| **A-4** | `node --test tests/a2-workflow-driven-delivery.test.mjs` | **2/2 通过**：1) `design_review` 依赖 `spec` 时绿地执行顺序随之改变；2) `planning` 依赖 `coding` 的非法跨阶段连线被校验器与调度器显式拒绝 | **达标** |
| **A-5** | `Select-String -Path (Get-ChildItem -Path lib -Recurse -File) -Pattern "typeof agenticDelivery\."` | **0 命中**（无结果） | **达标** |
| **A-6** | 阶段 2 修复 `tests/agentic-delivery-http.test.mjs` SQLite 关闭竞态 + 当前全量 `npm test` | 关闭流程 `agenticDelivery.shutdown` 排空写入并释放 SQLite 句柄；阶段 2 连续 5 次运行 0 偶发 `EBUSY`，本次 `5cc0b7c` 全量测试 0 失败 | **达标** |
| **A-7** | 检查 [integration-log.md](integration-log.md) 与 [integration-test-report.md](integration-test-report.md) | 阶段 1–6 每次合入均记录真实提交号、回归结果与冲突处理，并按“集成 → 集成测试 → 修正 → 回归”归档报告 | **达标** |
| **A-8** | `node --test tests/a6-coder-selfcheck.test.mjs` | **2/2 通过**：无单元测试时 `runCandidateNodeTests` 与 `runAgenticCoder` 均如实标 `tests.skipped: true` 且 `tests.ok` 不为 `true` | **达标** |
| **A-9** | `node --test tests/a7-contracts-consistency.test.mjs` + `npm run ui:build` + 行数统计 | 契约一致性测试 **1/1 通过**；`TaskDagView.tsx` **389 行**、`studio.css` **6 行**（均远低于 800 行上限）；`vite build` 2192 模块 385ms 通过 | **达标** |

## 二、问题清单逐项检查

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 数据缺失时用写死的默认值或固定文字伪装成通过/已核验 | **无** | `coder.mjs` 无单测时标 `skipped: true`、`ok: false`；集成报告中未合入 PR 与 12 项环境跳过均如实标注 |
| 测试被跳过或没有数据时，被算作通过 | **无** | 全量测试 12 项环境跳过（1 macOS Seatbelt + 11 Windows MXC）在日志与报告中单列原因，不计入通过数 |
| 随便挑数据充数（如 `slice(0, 3)`、`?? items[0]` 兜底） | **无** | A 侧节点调度与数据透传均按实际图结构与运行状态计算 |
| 报告或界面中出现与实际计算无关的固定结论句 | **无** | 集成测试报告所有数字均来自 `b76a686` 实际命令输出 |
| 空 `catch` 或吞掉异常后继续标记成功 | **无** | 异常路径显式失败关闭并落盘诊断信息 |
| 修改了不属于本模块独占文件清单的文件 | **无** | 仅维护 A 独占文件、A 负责的共享契约/集成文档与测试夹具 |
| 为了让测试通过而修改或删除了原有测试断言 | **无** | 所有既有严格断言均保持完整 |

## 三、门禁复验结果（`5cc0b7c`）

- `npm run check`：通过（`ui:typecheck` + `server:typecheck` + 152 脚本 + 142 Markdown / 251 路径 0 断链）
- `npm run lint`：通过（159 文件、基线 72 警告、改动文件 0 警告）
- `npm run ui:build`：通过（2192 模块、479ms）
- `npm test`：**233 项：221 通过 / 0 失败 / 0 取消 / 12 环境跳过**

## 四、团队交付物清单

- [integration-plan.md](integration-plan.md)（集成策略与阶段门禁）
- [integration-log.md](integration-log.md)（阶段 1–6 逐提交合并与回归台账）
- [integration-test-report.md](integration-test-report.md)（Taskflow 平台集成测试报告）
- [a-acceptance-check.md](a-acceptance-check.md)（本核对表存档）
