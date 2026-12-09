# WBS 与估算（D 模块 · 2026-12-09 冲刺）

> 口径说明（先说清楚，避免误读）：
> - 任务范围来自 `docs/team/team_division_plan.md` 的 D1–D5，不是事后倒推。
> - **团队报数（群里各报一个数再取中位数）未提供**，因此“团队中位数”列留空，不能当作已完成。
> - “AI 粗估”是 AI 按改动面给的参考值，未经团队投票，只能用作排期参考，不作为验收依据。
> - “实际”列只记录可核查的事实（提交时间、PR 号），实际投入工时没有度量，写“未提供”。

## 一、WBS

| 编号 | 任务 | 交付物 | 负责人 | AI 粗估（h） | 团队中位数（h） | 实际（提交 / PR） | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D1 | 可度量估算 + 删除“工时换算故事点” | `lib/agentic/schedule.mjs`、`lib/agentic/prompts/planning.mjs`、测试 | D | 2 | 未提供 | `53a31a1`，2026-12-09 12:16，PR #30 | D-1、D-4 证据在此 |
| D2 | Wideband Delphi 两轮 | `lib/agentic/planning.mjs`（`computeSpread`、`runWidebandDelphi`、`applyDelphiToTasks`）、提示词 | D | 3 | 未提供 | `14a3404`，2026-12-09 17:22，PR #37 | 阈值 0.5；席位由 PM 响应内嵌 |
| D3 | 需求驱动 WBS + DAG 结构校验 | `lib/agentic/planning.mjs`（`analyzeTaskDag`、`validateRequirementCoverage`、`validateTaskDagStructure`）、`prompts/planning.mjs`、测试 | D | 4 | 未提供 | `713f4e8`，2026-12-09 17:36，PR #38 | 删除硬编码 Layer 0/1/2；D-2 两个固定样本 |
| D4 | 逐任务偏差率、MAE、标准差 | `lib/agentic/schedule.mjs:436` `computeEstimateDeviation`、测试 | D | 3 | 未提供 | `003a676`，2026-12-09 18:40，PR #42 | 只做纯计算；报告渲染归 E、实测值归 A |
| D5 | 风险持续管理模块 | 新建 `lib/agentic/risk.mjs`、测试 | D | 4 | 未提供 | `0aa45aa`，2026-12-09 18:37，PR #41 | 7 类；返工 >2 轮 +0.15/轮，封顶 0.95（AI 定值） |
| D4-接入 | A 侧每任务实测值（代改，A 授权） | `coder.mjs`、`nodes/coding.mjs`、`nodes/release.mjs` | A（D 代改） | 2 | 未提供 | `f78e511`，2026-12-09 18:26，PR #40 | 需 E 合入 `actuals` 后才生效 |
| D-文档 | WBS / 甘特 / 风险登记册 | `docs/team/wbs-estimate.md`、`schedule.md`、`risk-register.md` | D | 2 | 未提供 | 本 PR | 即本文件 |

合计：AI 粗估 20 h，团队中位数与实测工时均**未提供**。

## 二、估算口径

- 单位为人时（h），粒度到 0.5 h。
- 估算对象是“从切分支到可提 PR”的完整改动，含测试，不含评审等待。
- 与代码内 PERT 估算（`schedule.mjs` 的 `optimistic / mostLikely / pessimistic`）不是一回事：那是给 PM 拆出的业务任务用的，这里是 D 模块自身的开发任务。

## 三、待补（不能假装已有）

- [ ] 团队三人的独立报数（至少 3 个数值）与中位数。
- [ ] 实际投入工时（需要工时记录工具，当前没有）。
- [ ] 计划基线日期（用于 `schedule.md` 的偏差计算）。
