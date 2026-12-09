# 团队过程

根据冲刺任务卡，前期由一人主导，冲刺期按模块并行开发并交叉评审。以下为已约定的职责和决策方式，实际批准、合并和评审耗时以相应 PR 记录为准。

| 模块 | 开发范围 | 谁评这个模块 |
| --- | --- | --- |
| A | 编排核心与集成 | B |
| B | 代码审查 | C |
| C | 需求与设计 | D |
| D | 估算、进度和风险 | E |
| E | 测试、准出与度量 | F |
| F | 工程化、仓库治理与发布 | A |

每个子任务从最新 main 建立 `feat/代号-短名` 分支。提交标题使用 `type(scope): 说明`，正文说明改动原因。每个 PR 建议最多 800 行业务改动，超过时在介绍中说明拆分限制。作者按模板贴出实际验收证据、AI 使用声明和待决项。

共享契约及前端入口由 A 汇总，依赖清单、锁文件及 STATUS 由 F 汇总。变更跨模块接口前与负责人确认。评审人在对应版本复跑验收，记录问题位置、级别、结论及耗时。阻塞项关闭、CI 通过并取得独立批准后，由评审人合并。A 记录集成提交与逐次回归。发布和贡献数字仅在取得实际证据后登记。

## main 合并门禁验收

2026-12-09 仓库管理员已为 `main` 启用 Classic 分支保护规则（必需 PR、至少 1 名独立评审批准、必需状态检查 `Taskflow quality`、禁用强推与删除），F-1、F-2、F-3 全部反例与截图证据已归档于 [evidence/README.md](evidence/README.md)：

- **F-1（测试失败禁止合并）**：反例 PR [#33](https://github.com/Peanora/SE-group1/pull/33)（`feat/F-test-fail-proof`，提交 `c3cd250`）在 `check` 与 `lint` 通过后于 `Run tests` 故意失败（[失败作业日志](https://github.com/Peanora/SE-group1/actions/runs/48262228796/job/148158710778)），合并按钮被 `Taskflow quality` 必需检查锁定（见 [f-1-merge-blocked.png](evidence/f-1-merge-blocked.png)），取证后已关闭。
- **F-2（200 行函数触发 lint 失败）**：反例 PR [#27](https://github.com/Peanora/SE-group1/pull/27) 触发 `max-lines-per-function` 报错（[lint 失败日志](https://github.com/Peanora/SE-group1/actions/runs/48220535956/job/148019267990)），截图归档见 [f-2-lint-failure.png](evidence/f-2-lint-failure.png)，取证后已关闭。
- **F-3（禁止作者自合）**：开启 `Require approvals: 1` 与 `Do not allow bypassing the above settings` 后实测 API `protected: true`、`enforcement_level: "everyone"`（设置截图见 [f-3-branch-protection-top.jpg](evidence/f-3-branch-protection-top.jpg) 与 [f-3-branch-protection-bottom.png](evidence/f-3-branch-protection-bottom.png)），PR #33 页面显示 `Review required` 且禁止作者自合；后续集成阶段管理员仅对组员持续保持 PR + CI + 审批强制生效，终版发布前可再次恢复管理员同级拦截。
