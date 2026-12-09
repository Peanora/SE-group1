# Taskflow 集成记录（模块 A）

> 说明：本文件按真实日期如实记录各模块 PR 合并至 `main` 后的提交号、全量回归结果与冲突处理。尚未提 PR 或尚未合入 `main` 的模块如实标为 `待提交 / 待合入`，不提前伪造通过记录。

## 当前各模块实时合入状态（更新于 2026-12-09）

| 集成顺序 | 模块 / 子任务 | 分支 / PR | 当前状态 | 合并至 `main` 提交号 | 实测回归结果 | 冲突与处理说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | F（CI / ESLint / checkJs / 文档治理 / 仓库规范 / 清理） | PR #22–#26, #28, #29（跳过演示 PR #27）+ `v0.3.0` / 分支归档 | **本地交付全部完成**（仅剩 GitHub 网页端开 `main` 分支保护与关演示 PR #27） | `64d0bbf`..`c1691b8` + `5bb2ac3`（tag `v0.3.0`） | `npm ci` + `npm run check`（0 错、101 脚本、0 断链）+ `npm run lint`（161 基线、改动 0 警告）+ `npm test` 122 通过 / 0 失败 / 12 跳过；本地分支 214→1（`docs/team/branch-archive.md` 已归档） | 解决 #22 与 #28 的 `package.json`/`package-lock.json` 冲突；`c1691b8` 清零 65 处 `checkJs` 诊断；`5bb2ac3` 完成 `CHANGELOG.md`/`release-notes.md`、`v0.3.0` 标签及 213 条历史本地分支清理 |
| 2 | A1 / A5 / A3 / A6 / A2 / A7（编排重构、排空修复、拓扑调度、自检与契约/前端拆分） | PR #31 `merge/a1-a7-integration` + 评审阻塞收口修复 | **已合入并完成评审阻塞修复** | `908da0f` + `d752709` | `npm run check`（0 错、128 脚本、126 MD/140 路径 0 断链）+ `npm run lint`（135 文件，基线降至 108，改动 0 警告）+ `npm test` 140 项：128 通过 / 0 失败 / 12 跳过 | 合并阶段解决 A5/A3 `delivery/service.mjs` 冲突；`d752709` 按 [b-review-a1-a7.md](b-review-a1-a7.md) 清零全部 ESLint 警告、补齐 A2 绿地跨阶段校验/反例测试、修复 A7 `Modals.tsx` 首帧竞态与文件查看器等待 |
| 3 | B（代码审查子系统：4 席证据审查、Bug 状态机、编码自检与审查知识库） | PR #20 (`feat/B-review-evidence` `c2981ac`)、PR #21 (`feat/B-review-process` `947a744`) | **已合入并通过全量门禁** | `2f7489b` + 阶段 3 接线收口（合入 `main`） | `npm run check`（0 错、143 脚本、131 MD/146 路径 0 断链）+ `npm run lint`（150 文件，基线降至 94，改动 0 警告）+ `npm test` **157 项：145 通过 / 0 失败 / 12 跳过**（含 B 17/17 反假通过回归与原 F01–F14 全部修复） | 无合并冲突；将 `b-integration.patch` 接线至 A1–A7 重构后的 `coder`/`acceptance`/`nodes` 并保持隔离 `reviewDataDir`；拆分清理 B 新增及修改模块全部 ESLint 警告；按新严格审查契约升级旧测试夹具（不弱化任何断言） |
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

### 2. 2026-12-09 · 阶段 2：合入角色 A1–A7 集成 PR #31（`908da0f`）并收口全部评审阻塞项（`d752709`）
- **合并与冲突**：基于 `c1691b8` 整合 A1/A5/A3/A6/A2/A7 与集成文档（PR #31，`908da0f`），A5 与 A3 在 `delivery/service.mjs` 的冲突采用 A3 拆分入口并保留 `inFlightTasks` 与 `shutdown()` 排空逻辑。合并前 B 在 [b-review-a1-a7.md](b-review-a1-a7.md) 记录了 3 项阻塞（lint 警告、A2 跨阶段依赖顺序、A7 浏览器偶发失败）与 1 项主要项（本日志过期）。
- **评审阻塞收口修复（`d752709`）**：
  1. **A2 跨阶段依赖校验与调度**：在 `lib/agentic/workflow-validator.mjs` 增加绿地阶段边界校验（拒绝将启用中的前置阶段排在 `coding` 之后或并行、拒绝验收/发布阶段早于前置阶段）；`lib/agentic/delivery.mjs` 校验未通过时 fail-closed 并统一按拓扑分层映射执行；`tests/a2-workflow-driven-delivery.test.mjs` 新增 B 提供的 `coding→planning` 反例回归（2/2 通过）。
  2. **A1–A7 ESLint 门禁清零**：对 `coder*`、`delivery/*`、`nodes/*`、`workflow/*`、`workflow-validator.mjs` 及 `tests/agentic-delivery-http.test.mjs`、`tests/agentic-workbench-browser.test.mjs` 进行纯函数抽取拆分（0 断言改动、0 `eslint-disable`），`LINT_BASE=c1691b8 npm run lint` 与 `npm run lint` 均 0 警告通过，基线由 161 收紧至 108。
  3. **A7 浏览器竞态根因修复**：修复 `frontend/studio/Modals.tsx` 打开弹窗首帧 `useAgentic` 晚于 `useEffect` 同步的闪烁竞态；`tests/agentic-workbench-browser.test.mjs` 等待 `delivery-file-viewer pre.st-file-code` 渲染完成后再断言源码内容，连续复跑 2 轮（4/4）均通过。
- **实测全量回归**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 128 脚本 + 126 MD / 140 路径 0 失效）；`npm run lint` 通过（135 文件、108 基线警告、改动文件 0 警告）；`npm test` 140 项（**128 通过 / 0 失败 / 0 取消 / 12 跳过**，11 项本机 Windows MXC 沙盒 + 1 项 macOS Seatbelt 环境跳过）。

### 3. 2026-12-09 · 角色 F 剩余本地收尾（`5bb2ac3` / tag `v0.3.0`）与阶段 3：合入模块 B（PR #20/#21，`2f7489b`）
- **角色 F 本地收尾（`5bb2ac3`）**：更新 `CHANGELOG.md` 与 `docs/team/release-notes.md` 记录 `v0.3.0` 里程碑并打附注标签 `v0.3.0` 推送至 `origin`；导出全部 214 个本地分支至 [branch-archive.md](branch-archive.md)，非破坏性分离历史外挂 worktree 并清理 213 条已合入/过期本地分支（主机剩余本地分支 `1 ≤ 20`，满足 F-7）。
- **模块 B 合并与重构接线（`2f7489b` + 阶段 3 收口提交）**：
  1. **零冲突合并 PR #20（`c2981ac`）与 PR #21（`947a744`）**：保留 B 全部 17 项反假通过回归测试（`agentic-review-evidence` / `agentic-review-process` / `agentic-review-regressions`）及严格审查/Bug 闭环/防绕过逻辑。
  2. **按 A1–A7 架构落位 `b-integration.patch`**：在 `lib/agentic/prompts/coder.mjs`、`lib/agentic/coder.mjs`、`lib/agentic/coder/stage-loop.mjs`、`lib/agentic/coder/tool-handlers.mjs` 接入编码自检清单（`finish` 工具必填 `checklistSelfCheck`，落盘 `coding-checklist-*.json` 制品，校验不通过拒绝提交）；在 `lib/agentic/acceptance.mjs`、`lib/agentic/nodes/acceptance.mjs`、`lib/agentic/nodes/coding.mjs` 接入 `reviewDataDir`（默认隔离 `canonicalRoot`，不写宿主 `data/`）、`reviewIdentity`、`reworkMs` 与审查未完成 fail-closed 门禁（`reviewIncomplete: true` 立即终止，不进入返工或重写测试）。
  3. **ESLint 门禁清零**：拆分重构 `lib/agentic/review/{decision,issues,knowledge,lifecycle,metrics,scope,seats}.mjs`、`lib/agentic/prompts/review.mjs`、`lib/agentic/acceptance.mjs`、`lib/agentic/acceptance/review.mjs`、`lib/agentic/static-audit.mjs` 等，改动/新增文件 0 警告（0 `eslint-disable`），将 `scripts/lint-baseline.json` 由 108 收紧至 94。
  4. **F01–F14 旧测试夹具升级**：新增 `tests/helpers/b-review-fixtures.mjs` 提供真实逐字引用源码的编码自检与审查清单夹具，并同步更新 `agentic-acceptance`、`agentic-delivery-http`、`agentic-static-audit`、`agentic-coder`、`agentic-design-review`、`agentic-workbench-browser`、`a2-workflow-driven-delivery`、`a6-coder-selfcheck` 8 个测试文件（保留严格状态机 `open -> resolved_unverified -> closed`、`reopened` 与缺失自检拦截断言）。
- **实测全量回归**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 143 脚本 + 131 MD / 146 路径 0 失效）；`npm run lint` 通过（150 文件、94 基线警告、改动/新增文件 0 警告）；`npm test` **157 项：145 通过 / 0 失败 / 0 取消 / 12 环境跳过**（11 项 Windows MXC + 1 项 macOS Seatbelt，未伪造为通过）。

---

## 2026-12-09 历史记录：PR #31 合并前 B 复验快照说明

基于最新 main `c1691b8`，将 A1、A5、A3、A6、A2、A7 及 A4 集成文档整合到 `merge/a1-a7-integration`。合并当时 B 已在 [b-review-a1-a7.md](b-review-a1-a7.md) 报告 lint 门禁失败、A2 跨阶段依赖顺序反例和 A7 浏览器失败，上述问题均已在阶段 2 收口提交中完成修复并全量复验通过。
