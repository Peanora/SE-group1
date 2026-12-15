# Taskflow 定时 Benchmark & 质量巡检报告

- **巡检结论**：✅ 巡检通过（OK）
- **被测版本**：`214b1cb`（分支 `feat/e-benchmark-patrol-bot`）
- **执行时间**：2026-12-15T01:53:10.123Z
- **测试套件 / 模型 / 模式**：`projecteval` · `deepseek-flash` · `live`

## 一、核心 KPI 汇总（对比上一基线）

| 指标 | 本次结果 | 上次基线 | 变化 |
| --- | --- | --- | --- |
| 交付成功率 | **0%** (0/3) | 0% | 0 |
| 平均端到端耗时 | 153.8s | 138.5s | ▼ +15.3s |
| 总 Token 消耗（调用数） | 1194755 (117 calls) | 1221265 | ▲ -26510 |
| 平均 RTM 需求覆盖率 | 未提供 | 未提供 | — |
| 平均 PSP 估算偏差 MAE | 未提供 | 未提供 | — |
| 平均 DRE 缺陷清除率 | 未提供 | 未提供 | — |
| 编码死循环命中数 | 0 | 0 | ✅ 正常 |

## 二、逐题实测明细

| 题源 / 样例 | 交付 | 耗时 | 调用 / Token | RTM 覆盖率 | PSP MAE | DRE | 编码循环检测 | 备注 / 失败原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ProjectEval #1 · BMI Calculator (`RyanLoil/ProjectEval#1`) | ❌ | 119s | 33 / 286149 | 未提供 | 未提供 | 未提供 | ✅ 正常 | Missing assigned UI case IDs: TM-002, TM-004, TM-013, TM-014 |
| ProjectEval #6 · Todo Application (`RyanLoil/ProjectEval#6`) | ❌ | 198.7s | 44 / 465851 | 未提供 | 未提供 | 未提供 | ✅ 正常 | Missing assigned UI case IDs: TM-009, TM-010, TM-011, TM-012, TM-013, TM-014, TM-016 |
| ProjectEval #7 · Budget Control (`RyanLoil/ProjectEval#7`) | ❌ | 143.8s | 40 / 442755 | 未提供 | 未提供 | 未提供 | ✅ 正常 | Coding agent reached turn budget (26) without a passing self-check. |

## 三、连续版本趋势图

![Benchmark 质量趋势图](./trend.svg)

| 版本 Commit | 时间 | 套件 | 成功率 | 平均耗时 | 总 Token | RTM 覆盖率 | 编码死循环 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `214b1cb` | 2026-12-15 01:32 | projecteval | 0% (0/3) | 139.8s | 1316282 | 未提供 | 0 |
| `214b1cb` | 2026-12-15 01:43 | projecteval | 0% (0/3) | 138.5s | 1221265 | 未提供 | 0 |
| `214b1cb` | 2026-12-15 01:53 | projecteval | 0% (0/3) | 153.8s | 1194755 | 未提供 | 0 |
