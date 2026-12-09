# 版本变更记录

## Unreleased

- B 的代码审查子系统已随 `c602b71` 集成到 `main`，包括四席证据审查、缺陷状态机、编码自检清单和回归夹具。[该提交的 CI](https://github.com/Peanora/SE-group1/actions/runs/48245393385) 实测 157 项，其中 145 通过、0 失败、12 环境跳过。
- 包声明与锁文件同步到已发布的 `v0.3.0`。
- `v1.0.0` 尚待 C、D、E 集成、前端统一挂载、最终全量回归和一次真实模型端到端验收。D1 的评审入口为 [PR #30](https://github.com/Peanora/SE-group1/pull/30)。

## [v0.3.0] - 2026-12-09

冲刺里程碑版本：完成阶段 1（F 质量门禁与文档治理）与阶段 2（A1–A7 编排核心重构、共享拓扑 DAG 调度、SQLite 关闭排空、自检修真与前后端契约/前端拆分），并完成 B 复验阻塞收口。

- **工程化与门禁（角色 F，PR #22–#26、#28–#29，合入 `64d0bbf`..`c1691b8`）**：
  - 接入 GitHub Actions 质量门禁（`.github/workflows/quality.yml`）、ESLint 9.39.5 + Prettier（`npm run lint` 基线只降不升）、后端 `tsconfig.server.json` `checkJs` 类型检查（`npm run check`）与 Markdown 断链检查（`scripts/check-doc-links.mjs`）；
  - 建立 `CODEOWNERS`、PR 模板、语义化版本说明、贡献统计脚本（`scripts/contrib-report.mjs`），归档 `examples/quality-benchmarks/` 并移除 `store.mjs` 废弃方法，重写诚实口径的 `AGENTS.md` / `STATUS.md`；
  - 提交 `c1691b8` 清零 `server:typecheck` 65 处既有后端类型诊断并收紧基线警告。
- **编排核心重构与集成（角色 A，PR #31 `908da0f` + 收口 `d752709`）**：
  - A1/A3/A6：`delivery.mjs` 节点化重构（`lib/agentic/nodes/*`）、`delivery/service.mjs` 拆分、`coder.mjs` 与 `workflow-engine.mjs` 模块化拆分并修复无单元测试时自检 `tests.ok` 假通过；
  - A2：绿地与存量共用 `lib/agentic/workflow/scheduler.mjs` 拓扑调度循环，消除 `typeof agenticDelivery.`，补充绿地跨阶段依赖校验与反例回归；
  - A5/A7：修复关闭时 `persistQueues` 排空防止 SQLite `EBUSY`，对齐前后端契约并拆分 `TaskDagView.tsx` 与 `studio.css`，修复弹窗首帧 `useAgentic` 竞态与源码查看器等待；
  - 本地历史 214 个分支已完整归档至 `docs/team/branch-archive.md` 并清理至 ≤ 20 个。
- **验证摘要（基线 `d752709`）**：`npm run check`（128 脚本、0 断链）通过，`npm run lint`（135 文件、108 基线警告、改动 0 警告）通过，`npm test` 140 项（128 通过 / 0 失败 / 12 环境跳过）。
