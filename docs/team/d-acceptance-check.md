# 模块 D 验收自查核对表（第四节第 1 步存档）

- **核对日期**：2026-12-10
- **核对基线**：`main` 最新 `17461ce`（含 `afc350e` 阶段 4 门禁收口、`0452b50` D3/D4 合入、`b26a89f` C 落位、`17461ce` E PR #45 合入）
- **核对范围**：[schedule.mjs](../../lib/agentic/schedule.mjs)、[planning.mjs](../../lib/agentic/planning.mjs)、[prompts/planning.mjs](../../lib/agentic/prompts/planning.mjs)、[risk.mjs](../../lib/agentic/risk.mjs)、[estimate-history.mjs](../../lib/agentic/estimate-history.mjs)，以及 A 侧授权接线（`lib/agentic/coder.mjs`、`lib/agentic/nodes/{context,planning,coding,design-review,acceptance,release}.mjs`）和团队文档（[wbs-estimate.md](wbs-estimate.md)、[schedule.md](schedule.md)、[risk-register.md](risk-register.md)）。

## 一、逐条验收条件核对（D-1 ~ D-7）

| 条件编号 | 运行的命令 / 测试名 | 实际输出摘要 | 结论 |
| --- | --- | --- | --- |
| **D-1** | `Select-String -Path lib\**\*.mjs -Pattern "Layer 0 \(1 task\)"` + `tests/agentic-wbs-dag.test.mjs` (`PM prompt no longer hardcodes the diamond template`) | 命中数 `0`；对应测试通过 | **达标** |
| **D-2** | `node --test tests/agentic-wbs-dag.test.mjs` (`long sequential requirements produce a DAG deeper than 3 layers`、`wide parallel requirements produce at least 4 tasks in one layer`、`generatePmTaskPlan exposes a wide parallel layer for the fixed wide sample`) | 长链样本深度 ≥ 4、宽并行样本同层 ≥ 4；10/10 通过 | **达标** |
| **D-3** | `node --test tests/agentic-wideband-delphi.test.mjs` (`runWidebandDelphi triggers round 2 only for high-spread tasks and keeps both rounds`、`round 2 prompt carries the highest and lowest seat details`) | 三席差异超过阈值 0.5 触发第 2 轮并保留两轮记录；10/10 通过 | **达标** |
| **D-4** | `Select-String -Path lib\**\*.mjs -Pattern "nearestStoryPoints"` + `tests/agentic-schedule.test.mjs` | `nearestStoryPoints` 命中数 `0`；工时不再推导故事点，缺失估算/工时显示 `未提供`；9/9 通过 | **达标** |
| **D-5** | `node --test tests/agentic-estimate-deviation.test.mjs`（含逐任务偏差率、MAE、总体标准差、跨运行累积与隔离持久化/PM 校准提示词测试） | D 侧计算、A 侧实测采集与跨运行 PIP 历史持久化 **9/9 通过**；E 的 PR #45 已合入 `main`，`lib/agentic/reports.mjs` 已含 `Estimate vs Actual`、MAE、标准差与历史对比 | **达标（E #45 已合入，报告渲染已落地）** |
| **D-6** | `node --test tests/agentic-risk.test.mjs` (`D-6：返工 3 轮上调“需求理解偏差”概率、RE 重算、排序变化`、`风险分类固定为 PPT09 第 7 页的 7 类`、`缺失信息不补默认风险`) | 返工 3 轮上调概率、RE 重算与排序变化 **9/9 通过**；C 的提交 `b26a89f` 已在 `main`，设计评审源头已改为 7 类并删除 3 条默认风险 | **达标（C `b26a89f` 已落位；C 无 PR 另记流程缺口）** |
| **D-7** | `node --test tests/agentic-risk-integration.test.mjs` (`planning → 每轮返工 → review 三个时间点各留一份快照`、`D-7：planning / rework / review 三个时间点各留一份快照`) | `design-review` / `coding` / `acceptance` 三个节点时间点各留快照并输出至交付结果 `riskRegister.snapshots`；5/5 通过 | **达标** |

模块 D 专项 6 个测试文件汇总：**52/52 通过、0 失败、0 跳过**；2026-12-10 在 `main` 最新 `17461ce` 内容上复跑同样为 **52/52 通过、0 失败、0 跳过**。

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

## 四、外部协同项收口状态

1. **D-5 报告渲染**：E 的 PR #45 已合入 `main`（`17461ce`），`reports.mjs` 已具备 `Estimate vs Actual`、MAE、标准差与历史对比；带真实 `actuals` / `deviationHistory` 的报告样例可在终验时按实际数据复跑，D 侧不再阻塞。
2. **D-6 源头改造**：C 的提交 `b26a89f` 已在 `main`，`lib/agentic/design-review.mjs` 已按 PPT09 7 类归一并删除 3 条默认风险；D-6 端到端条件具备。
3. **PR 账面**：D 的 7 个 PR 中 `#30/#37/#41/#43/#44` 已合并，`#38/#42` 已关闭并注明由 `0452b50` 合入 `main`；`feat/D2-wideband-delphi` 上的 `fc30bd5` 是重复修复，未进入 `main`，可忽略。
4. **仍需真人决定 / 提供**：[wbs-estimate.md](wbs-estimate.md) 的 3 人独立报数中位数、[schedule.md](schedule.md) 的计划基线日期仍为 `未提供`，不得编造；C 提交 `b26a89f` 未关联 PR（GitHub API 返回空），因此“C 提 PR 后由 D 交叉评审”的形式留痕缺失，需组长决定如何处理。
