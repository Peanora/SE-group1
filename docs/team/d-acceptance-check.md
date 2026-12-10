# 模块 D 验收自查核对表（第四节第 1 步存档）

- **核对日期**：2026-12-10
- **核对基线**：`main`（阶段 4 合入 `afc350e` + D4 跨运行 PIP 校准闭环）
- **核对范围**：[schedule.mjs](../../lib/agentic/schedule.mjs)、[planning.mjs](../../lib/agentic/planning.mjs)、[prompts/planning.mjs](../../lib/agentic/prompts/planning.mjs)、[risk.mjs](../../lib/agentic/risk.mjs)、[estimate-history.mjs](../../lib/agentic/estimate-history.mjs)，以及 A 侧授权接线（`lib/agentic/coder.mjs`、`lib/agentic/nodes/{context,planning,coding,design-review,acceptance,release}.mjs`）和团队文档（[wbs-estimate.md](wbs-estimate.md)、[schedule.md](schedule.md)、[risk-register.md](risk-register.md)）。

## 一、逐条验收条件核对（D-1 ~ D-7）

| 条件编号 | 运行的命令 / 测试名 | 实际输出摘要 | 结论 |
| --- | --- | --- | --- |
| **D-1** | `Select-String -Path lib\**\*.mjs -Pattern "Layer 0 \(1 task\)"` + `tests/agentic-wbs-dag.test.mjs` (`PM prompt no longer hardcodes the diamond template`) | 命中数 `0`；对应测试通过 | **达标** |
| **D-2** | `node --test tests/agentic-wbs-dag.test.mjs` (`long sequential requirements produce a DAG deeper than 3 layers`、`wide parallel requirements produce at least 4 tasks in one layer`、`generatePmTaskPlan exposes a wide parallel layer for the fixed wide sample`) | 长链样本深度 ≥ 4、宽并行样本同层 ≥ 4；10/10 通过 | **达标** |
| **D-3** | `node --test tests/agentic-wideband-delphi.test.mjs` (`runWidebandDelphi triggers round 2 only for high-spread tasks and keeps both rounds`、`round 2 prompt carries the highest and lowest seat details`) | 三席差异超过阈值 0.5 触发第 2 轮并保留两轮记录；10/10 通过 | **达标** |
| **D-4** | `Select-String -Path lib\**\*.mjs -Pattern "nearestStoryPoints"` + `tests/agentic-schedule.test.mjs` | `nearestStoryPoints` 命中数 `0`；工时不再推导故事点，缺失估算/工时显示 `未提供`；9/9 通过 | **达标** |
| **D-5** | `node --test tests/agentic-estimate-deviation.test.mjs`（含逐任务偏差率、MAE、总体标准差、跨运行累积与隔离持久化/PM 校准提示词测试） | D 侧计算、A 侧实测采集与跨运行 PIP 历史持久化 **9/9 通过**；PSP Markdown 报告渲染位于 E 独占文件 `lib/agentic/reports.mjs`（PR #45 已切回 `main`，待 E 修 lint 并经 F 审批合入） | **D 侧达标；报告渲染待 E #45 合入** |
| **D-6** | `node --test tests/agentic-risk.test.mjs` (`D-6：返工 3 轮上调“需求理解偏差”概率、RE 重算、排序变化`、`风险分类固定为 PPT09 第 7 页的 7 类`、`缺失信息不补默认风险`) | 返工 3 轮上调概率、RE 重算与排序变化 **9/9 通过**；全流程设计评审侧删除 3 条默认风险与 7 类归一位于 C 独占文件 `lib/agentic/design-review.mjs`（待 C 提交） | **D 侧达标；设计评审源头待 C 改造** |
| **D-7** | `node --test tests/agentic-risk-integration.test.mjs` (`planning → 每轮返工 → review 三个时间点各留一份快照`、`D-7：planning / rework / review 三个时间点各留一份快照`) | `design-review` / `coding` / `acceptance` 三个节点时间点各留快照并输出至交付结果 `riskRegister.snapshots`；5/5 通过 | **达标** |

模块 D 专项 6 个测试文件汇总：**52/52 通过、0 失败、0 跳过**（耗时约 119 ms）。

## 二、问题清单逐项检查

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 数据缺失时用写死的默认值或固定文字伪装成通过/已核验 | **无** | 估算、工时、偏差、历史对比、风险概率、团队中位数、计划基线缺失时均如实返回 `omitted` / `null` / `未提供`，无假通过 |
| 测试被跳过或没有数据时，被算作通过 | **无** | 6 个专项测试 0 跳过；空输入与 0 样本运行不写入历史，也不计入通过样本 |
| 随便挑数据充数（如 `slice(0, 3)`、`?? items[0]` 兜底） | **无** | 正则扫描 D 全部模块 0 命中 |
| 报告或界面中出现与实际计算无关的固定结论句 | **无** | `schedule.mjs` / `risk.mjs` / `estimate-history.mjs` 仅输出计算指标与客观告警 |
| 空 `catch` 或吞掉异常后继续标记成功 | **无** | 正则扫描空 `catch` 0 命中；`planning.mjs` 与 `estimate-history.mjs` 的 `catch` 均用于返回 `null` / `[]`（表示不可用或无历史）而非伪造成功，且 `requestDelphiSeat` 显式重抛 `signal.aborted` |
| 修改了不属于本模块独占文件清单的文件 | **无（未授权修改）** | 仅改动 D 独占文件及经组长 A 书面授权的 A 侧节点接线（#40 / #44 / PIP 持久化）；未越界修改 B / C / E / F 独占文件 |
| 为了让测试通过而修改或删除了原有测试断言 | **无** | 原有测试断言一行未改 |

## 三、门禁复验结果

- `npm run check`：通过（`ui:typecheck` + `server:typecheck` + 脚本语法检查 + `scripts/check-doc-links.mjs` 0 断链）
- `LINT_BASE=origin/main npm run lint` / `npm run lint`：通过（改动/新增文件 0 警告，基线 86）
- `npm test`：全量通过（0 失败，12 项既有沙盒用例按环境条件跳过）

## 四、剩余待外部协同项

1. **D-5 完整闭环**：待 E 修复 PR #45 的 `npm run lint` 并经 F 审批合入 `main` 后，复跑一次带实测 `actuals` 与 `deviationHistory` 的 PSP 报告样例。
2. **D-6 端到端闭环**：待 C 修改 `lib/agentic/design-review.mjs` 删除 3 条默认风险并按 PPT09 7 类归一后，验证完整运行中自动生成“需求理解偏差”并在返工 >2 轮时自动上调排序。
3. **团队人工数据与交叉评审**：[wbs-estimate.md](wbs-estimate.md) 里的 3 人独立报数中位数与 [schedule.md](schedule.md) 的计划基线日期需真人提供后填报；模块 C 提 PR 后由 D（`QI-LGTM`）完成交叉评审。
