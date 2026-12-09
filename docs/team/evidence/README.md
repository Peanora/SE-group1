# 角色 F 门禁与分支保护验收证据归档

本目录归档角色 F（质量门禁与仓库治理）在 2026-12-09 实测取得的 F-1、F-2、F-3 验收截图与对应 GitHub Actions / 分支保护核验记录。

| 验收编号 | 验收要求 | 实测结论与真实链接 | 归档截图 |
| --- | --- | --- | --- |
| **F-1** | 测试失败的 PR 无法合并 | 反例 PR [#33](https://github.com/Peanora/SE-group1/pull/33)（分支 `feat/F-test-fail-proof`，提交 `c3cd250`）在 `npm run check`、`npm run lint` 全部通过后，于 `Run tests` 故意失败（[Taskflow quality 失败作业](https://github.com/Peanora/SE-group1/actions/runs/48262228796/job/148158710778)，`completed/failure`）；`main` 已将 `Taskflow quality` 设为必需状态检查（`Required`），合并按钮灰显锁定（`Merging is blocked`）。取证后已关闭 PR #33（未合入）。 | [f-1-merge-blocked.png](f-1-merge-blocked.png) |
| **F-2** | 新增 200 行函数的 PR，lint 失败 | 反例 PR [#27](https://github.com/Peanora/SE-group1/pull/27)（分支 `feat/F-lint-proof`）新增超过 150 行上限的函数，触发 ESLint `max-lines-per-function` 报错（[lint 失败作业](https://github.com/Peanora/SE-group1/actions/runs/48220535956/job/148019267990)，退出码 1）。取证后已关闭 PR #27（未合入）。 | [f-2-lint-failure.png](f-2-lint-failure.png) |
| **F-3** | 作者无法合并自己的 PR | 仓库管理员于 2026-12-09 为 `main` 启用 Classic 分支保护规则：开启 `Require a pull request before merging`（`Required number of approvals before merging: 1`）、`Require status checks to pass before merging`（`Taskflow quality`）、`Do not allow bypassing the above settings`，禁用 `Allow force pushes` 与 `Allow deletions`。API 实测 `branches/main`：`protected: true`，`enforcement_level: "everyone"`，`contexts: ["Taskflow quality"]`；PR #33 页面明确显示 `Review required` 且禁止作者自合。 | [f-3-branch-protection-top.jpg](f-3-branch-protection-top.jpg)、[f-3-branch-protection-bottom.png](f-3-branch-protection-bottom.png) |
