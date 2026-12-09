# Taskflow 集成记录（模块 A）

> 说明：本文件按真实日期如实记录各模块 PR 合并至 `main` 后的提交号、全量回归结果与冲突处理。尚未提 PR 或尚未合入 `main` 的模块如实标为 `待提交 / 待合入`，不提前伪造通过记录。

## 当前各模块实时合入状态（更新于 2026-12-09）

| 集成顺序 | 模块 / 子任务 | 分支 / PR | 当前状态 | 合并至 `main` 提交号 | 实测回归结果 | 冲突与处理说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | F（CI / ESLint / checkJs / 文档治理 / 仓库规范 / 清理） | PR #22–#26, #28, #29（跳过演示 PR #27） | **已合入并通过门禁**（待管理员网页开分支保护、收尾打 tag） | `64d0bbf`..`9c816ca` + 修正 `c1691b8` | `npm ci` + `npm run check`（0 错、101 脚本、0 断链）+ `npm run lint`（161 基线、改动 0 警告）+ `npm test` 122 通过 / 0 失败 / 12 跳过 | 解决 #22 与 #28 的 `package.json`/`package-lock.json` 冲突；`c1691b8` 清零 65 处 `checkJs` 诊断并收紧基线 |
| 2 | A1 / A5 / A3 / A6 / A2 / A7（编排重构、排空修复、拓扑调度、自检与契约/前端拆分） | PR #31 `merge/a1-a7-integration` + 评审阻塞收口修复 | **已合入并完成评审阻塞修复**（待 B 复验确认） | `908da0f` + 本次收口提交 | `npm run check`（0 错、128 脚本、126 MD/140 路径 0 断链）+ `npm run lint`（135 文件，基线降至 108，自 `c1691b8` 起改动 0 警告）+ `npm test` 140 项：128 通过 / 0 失败 / 12 跳过 | 合并阶段解决 A5/A3 `delivery/service.mjs` 冲突（保留 A3 装配与 `inFlightTasks` 排空）；随后按 [b-review-a1-a7.md](b-review-a1-a7.md) 清零全部 ESLint 警告、补齐 A2 绿地跨阶段校验/反例测试、修复 A7 `Modals.tsx` 首帧竞态与文件查看器等待 |
| 3 | B（代码审查子系统） | PR #20 (`feat/B-review-evidence` `c2981ac`)、PR #21 (`feat/B-review-process` `947a744`) | **草稿 PR 待集成与 C 评审** | 未合入 | B 专项 17/17 通过；待接入 A/E 及夹具更新后全量复验 | `947a744` 与 `docs/team/b-integration.patch` 已上远端 |
| 4 | C（需求工程与设计评审） | — | **未收到 PR（待提交）** | 未合入 | 未验证 | 等待角色 C 提交 PR 并评审 B |
| 5 | D（估算、进度与风险） | PR #30 (`feat/D1-estimate-metrics` `53a31a1`) | **已提 D1 PR（待 E 评审与 D2–D5）** | 未合入 | 待评审复验 | 仅 D1 已推送，D2–D5 待续 |
| 6 | E（测试、验收与度量报告） | — | **未收到 PR（待提交）** | 未合入 | 未验证 | 等待角色 E 提交 PR 及协同 B 接线 `acceptance.mjs` |
| 7 | 前端新面板统一挂载 | — | **待 B–E 就位** | 未合入 | 未验证 | 待 B–E 提交 `frontend/studio/panels/*.tsx` 后由 A 统一挂载 |

---

## 合并日志明细

### 1. 2026-12-09 · 阶段 1：合入角色 F 全部 7 个正式 PR（`64d0bbf`..`c1691b8`）
- **合入范围**：PR #22 (`feat/F-quality`)、#24 (`feat/F-repository`)、#23 (`feat/F-release`)、#25 (`feat/F-contributions`)、#26 (`feat/F-assets`)、#28 (`feat/F-server-check`)、#29 (`feat/F-docs`)；按约定跳过用于 F-2 红灯截图演示的 PR #27 (`feat/F-lint-proof`)。
- **冲突与修复**：合并 #28 时解决 `package.json` 与 `package-lock.json` 冲突（保留 #22 的 `eslint`/`prettier` 与 #28 的 `server:typecheck`）；提交 `c1691b8` 修复开启 `tsconfig.server.json` `checkJs: true` 后暴露的 65 处既有后端类型诊断及对应文件 ESLint 复杂度警告，将 `scripts/lint-baseline.json` 由 186 收紧至 161。
- **实测回归**：`npm ci --ignore-scripts` 通过；`npm run check` 通过（101 脚本、123 份 Markdown / 138 路径 0 失效）；`npm run lint` 通过；`npm test` 134 项（122 通过 / 0 失败 / 12 环境跳过）。

### 2. 2026-12-09 · 阶段 2：合入角色 A1–A7 集成 PR #31（`908da0f`）并收口全部评审阻塞项
- **合并与冲突**：基于 `c1691b8` 整合 A1/A5/A3/A6/A2/A7 与集成文档（PR #31，`908da0f`），A5 与 A3 在 `delivery/service.mjs` 的冲突采用 A3 拆分入口并保留 `inFlightTasks` 与 `shutdown()` 排空逻辑。合并前 B 在 [b-review-a1-a7.md](b-review-a1-a7.md) 记录了 3 项阻塞（lint 警告、A2 跨阶段依赖顺序、A7 浏览器偶发失败）与 1 项主要项（本日志过期）。
- **评审阻塞收口修复**：
  1. **A2 跨阶段依赖校验与调度**：在 `lib/agentic/workflow-validator.mjs` 增加绿地阶段边界校验（拒绝将启用中的前置阶段排在 `coding` 之后或并行、拒绝验收/发布阶段早于前置阶段）；`lib/agentic/delivery.mjs` 校验未通过时 fail-closed 并统一按拓扑分层映射执行；`tests/a2-workflow-driven-delivery.test.mjs` 新增 B 提供的 `coding→planning` 反例回归（2/2 通过）。
  2. **A1–A7 ESLint 门禁清零**：对 `coder*`、`delivery/*`、`nodes/*`、`workflow/*`、`workflow-validator.mjs` 及 `tests/agentic-delivery-http.test.mjs`、`tests/agentic-workbench-browser.test.mjs` 进行纯函数抽取拆分（0 断言改动、0 `eslint-disable`），`LINT_BASE=c1691b8 npm run lint` 与 `npm run lint` 均 0 警告通过，基线由 161 收紧至 108。
  3. **A7 浏览器竞态根因修复**：修复 `frontend/studio/Modals.tsx` 打开弹窗首帧 `useAgentic` 晚于 `useEffect` 同步的闪烁竞态；`tests/agentic-workbench-browser.test.mjs` 等待 `delivery-file-viewer pre.st-file-code` 渲染完成后再断言源码内容，连续复跑 2 轮（4/4）均通过。
- **实测全量回归**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 128 脚本 + 126 MD / 140 路径 0 失效）；`npm run lint` 通过（135 文件、108 基线警告、改动文件 0 警告）；`npm test` 140 项（**128 通过 / 0 失败 / 0 取消 / 12 跳过**，11 项本机 Windows MXC 沙盒 + 1 项 macOS Seatbelt 环境跳过）。

---

## 2026-12-09 历史记录：PR #31 合并前 B 复验快照说明

基于最新 main `c1691b8`，将 A1、A5、A3、A6、A2、A7 及 A4 集成文档整合到 `merge/a1-a7-integration`。合并当时 B 已在 [b-review-a1-a7.md](b-review-a1-a7.md) 报告 lint 门禁失败、A2 跨阶段依赖顺序反例和 A7 浏览器失败，上述问题均已在阶段 2 收口提交中完成修复并全量复验通过。
