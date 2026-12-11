# 冲刺发布说明

2026-12-09 发布阶段里程碑 `v0.3.0`，标签指向 `5bb2ac3`。后续 `c602b71` 已集成 B，仍需完成 C、D、E 集成和最终端到端验收。

| 版本 | 状态 | 触发条件 | 已登记 / 待登记证据 |
| --- | --- | --- | --- |
| v0.3.0 | **已发布（2026-12-09）** | F 质量门禁 + A1–A7 重构合入 `main` 且全门禁通过 | 合入 PR #22–#26、#28–#29（`64d0bbf`..`c1691b8`）与 PR #31（`908da0f` + 收口 `d752709`）；`npm run check` / `npm run lint` 通过；`npm test` 140 项（128 通过 / 0 失败 / 12 环境跳过）；详见 [CHANGELOG](../../CHANGELOG.md) 与 [integration-log.md](integration-log.md) |
| v1.0.0 | 待打标（`feat/remediation-all` 已完成 Wave 0–4B） | 全部模块集成，Wave 0–4B 整改与真实模型梯度/消融实测完成，合入 `main` 且常规桌面 MXC 冷启封包复验通过后打标 | 离线全量门禁：`npm run check` / `npm run lint`（改动文件 0 警告，基线 55）/ `npm test` 300 项（288 通过 / 0 失败 / 12 环境跳过）；Wave 4B 真实模型（`deepseek-flash`）三项目梯度与四组消融实测记录见 [VERIFICATION.md](../VERIFICATION.md) `2026-12-11` 节；待合入 `main` 后补登记桌面 MXC 冷启 ZIP SHA-256、CI 链接与正式标签 |

发布标签可通过 `git show v0.3.0` 核实。当前主分支复验见 [`c602b71` 的 CI](https://github.com/Peanora/SE-group1/actions/runs/48245393385)。该次结果为 145 通过、0 失败、12 环境跳过。

最终贡献统计使用本机核实过的 A–F 成员映射、冲刺开始与结束时间和最终发布提交。用 `node scripts/contrib-report.mjs <仓库> <开始ISO时间> <结束ISO时间> <本地成员映射.json> <发布提交>` 生成数据。按角色归档输出，账号与提交邮箱映射保存在本地。
