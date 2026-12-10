# Taskflow 集成记录（模块 A）

> 说明：本文件按真实日期如实记录各模块 PR 合并至 `main` 后的提交号、全量回归结果与冲突处理。尚未提 PR 或尚未合入 `main` 的模块如实标为 `待提交 / 待合入`，不提前伪造通过记录。

## 当前各模块实时合入状态（更新于 2026-12-10）

| 集成顺序 | 模块 / 子任务 | 分支 / PR | 当前状态 | 合并至 `main` 提交号 | 实测回归结果 | 冲突与处理说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | F（CI / ESLint / checkJs / 文档治理 / 仓库规范 / 清理） | PR #22–#26, #28, #29, #32, #34, #35, **#36**（跳过演示 PR #27/#33）+ `v0.3.0` / 分支归档 | **已全部合入**（仅剩终版 `v1.0.0` 发布、`STATUS.md` 汇总与贡献统计） | `64d0bbf`..`100ca3b` + `c62f532`（#36） | `npm ci` + `npm run check`（0 错、0 断链）+ `npm run lint` + `npm test` 通过；F-1/F-2/F-3 门禁与截图已归档 | #36 无冲突合入 `docs/archive/STATUS-before-sprint.md`；#22/#28 锁文件冲突及 `checkJs` 诊断均已收口 |
| 2 | A1 / A5 / A3 / A6 / A2 / A7 + A 侧实测接入与集成报告 | PR #31 + `d752709` + PR **#40** (`feat/a-task-actuals`) + 本次 [integration-test-report.md](integration-test-report.md) / [a-acceptance-check.md](a-acceptance-check.md)（另 PR #51 待审） | **主体与交付物已完成**（PR #51 待审，暂不打 `v1.0.0`） | `908da0f` + `d752709` + `bfbae13`（#40） | `npm run check` + `npm run lint`（改动 0 警告）+ `npm test` 226 项全绿 | #40 无冲突合入，记录每任务实测 `modelCalls`/`codingRounds`/`changedLoc` 并透传至 PSP 报告；#51 为 #49 提供迭代父交付 commit 透传 |
| 3 | B（代码审查子系统：4 席证据审查、Bug 状态机、编码自检与审查知识库） | PR #20 (`c2981ac`)、PR #21 (`947a744`) | **已合入并通过全量门禁** | `2f7489b` + `c602b71` | `npm run check` + `npm run lint`（基线 94）+ `npm test` 157 项（145 通过 / 0 失败 / 12 跳过） | 零冲突合并并完成 A1–A7 架构接线与 F01–F14 夹具升级 |
| 4 | C（需求工程与设计评审 + D5 7 类风险交接单） | 直接收口至 `main`（C1–C6 + D5 交接 + [product-brief.md](product-brief.md) + [c-acceptance-check.md](c-acceptance-check.md)） | **代码与文档主体已合入**（仅剩 3 位同学/助教真实用户访谈待手填与 D 交叉评审） | 阶段 5 收口提交 | `npm run check`（0 错、150 脚本、0 断链）+ `npm run lint`（157 文件，基线降至 77，改动 0 警告）+ `npm test` **209 项：197 通过 / 0 失败 / 12 跳过** | 清零 `meeting.mjs` 6 处、`design-review.mjs` 2 处、`prompts/design-review.mjs` 1 处既有 lint 基线警告；按 D5 交接单完成 PPT09 7 类归一与删 3 条默认风险；通过 A 侧 `release.mjs` 挂接 `appendNfrRowsToRtm` 避免与 E 的 `reports.mjs` 冲突 |
| 5 | D（估算、进度与风险：D1–D5、风险快照接入与 3 份团队文档） | PR **#43**、**#41**、**#30**、**#44**、**#37**、**#38**、**#42**（均获 E Approve） | **已合入并通过全量门禁**（留团队报数/计划基线与 D-6 联调尾巴） | `68b3082`..`e1ae2a2` + `07a52e7` + `0452b50` + 阶段 4 门禁收口 | `npm run check`（0 错、149 脚本、136 MD/184 路径 0 断链）+ `npm run lint`（156 文件，基线降至 86，改动 0 警告）+ `npm test` **205 项：193 通过 / 0 失败 / 12 跳过** | 无合并冲突；收口修复 #37/#38/#42 合并引入的 `prompts/planning.mjs` 1 处 `checkJs` 报错与 `planning.mjs` 7 处复杂度警告（纯函数拆分、0 行为/断言改动） |
| 6 | E（测试、验收与度量报告） | 已合入 PR **#45**（PSP 偏差）、**#46**（PR-E1 去兜底/Exit Criteria/PIP）、**#47**（PR-E2 `[REQ-xxx]` 映射 + Pairwise）；待审 PR #49（PR-E3）、#50（集成测试计划） | **批次 1–2 已合入，PR #49/#50 复审收尾中** | `17461ce`（#45）+ `c900bf1`（#46）+ `b76a686`（#47） | `npm run check`（0 错、151 脚本、139 MD/222 路径 0 断链）+ `npm run lint`（158 文件，基线降至 72，改动 0 警告）+ `npm test` **226 项：214 通过 / 0 失败 / 12 跳过** | #46 配合合入 A 侧 `fix/a-release-pass-rtm` 与 C 侧 `fix/c-structured-exit-criteria`；#47 经 A 复核批准 `agentic-delivery-http.test.mjs` 两处 `[REQ-001][REQ-002][REQ-003]` 同步标签；#49 待对接 #51 `previousDeliveryCommit` 与 `originCommit` |
| 7 | 前端新面板统一挂载 | — | **待 B–E 提供 `frontend/studio/panels/*.tsx`** | 未合入 | 未验证 | 当前尚无模块提交 `frontend/studio/panels/*.tsx` |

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

### 4. 2026-12-10 · 阶段 4：合入 F #36、A 侧实测 #40 与模块 D 全量已批 PR（`68b3082`..`0452b50` + 门禁收口）
- **合入范围**：
  1. GitHub 端评审合入模块 D PR #43（`68b3082`）、#41（`d6cad01`）、#30（`7480e76`）、#44（`e1ae2a2`）；
  2. 本地续合并 PR #36（`feat/F-status-archive` → `c62f532`）、PR #40（`feat/a-task-actuals` → `bfbae13`）、PR #37（`feat/D2-wideband-delphi` → `07a52e7`）、PR #38/#42（`feat/D4a-estimate-deviation` → `0452b50`），模块 D 全部 7 个 PR 均已获评审人 E（`uly609`）Approve。
- **冲突与门禁收口**：
  - 全程零合并冲突；
  - 因 #37/#38/#42 链式 PR 基线早于 F 的 `Taskflow quality` 门禁，合并后本地全量门禁检出 1 处 `server:typecheck` 诊断（`lib/agentic/prompts/planning.mjs:67`）与 7 处 ESLint `complexity` 警告（`lib/agentic/planning.mjs` 6 处、`lib/agentic/prompts/planning.mjs` 1 处）；
  - 通过纯函数拆分与补齐 JSDoc 参数类型清零全部诊断（0 `eslint-disable`、0 行为/接口/断言变更），并将 `scripts/lint-baseline.json` 由 94 收紧至 86（移除已清零的 `planning.mjs` 与 `schedule.mjs`）。
- **实测全量回归**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 149 脚本 + 136 MD / 184 路径 0 失效）；`LINT_BASE=origin/main npm run lint` 与 `npm run lint` 均通过（156 文件、86 基线警告、改动/新增文件 0 警告）；`npm test` **205 项：193 通过 / 0 失败 / 0 取消 / 12 环境跳过**（+48 项模块 D 测试全绿）。

### 5. 2026-12-10 · 阶段 5：模块 D 跨运行 PIP 闭环（`614e89d`）与模块 C 全量实现（含 D5 交接单）
- **模块 D 跨运行收口（`614e89d`）**：新增 `lib/agentic/estimate-history.mjs` 并在 `nodes/planning.mjs` / `nodes/release.mjs` 接入跨运行 PIP 偏差历史持久化与 PM 估算校准倍率提示词；更新 `wbs-estimate.md`、`schedule.md`、`risk-register.md` 并归档 `d-acceptance-check.md`（全量 206 项：194 通过 / 0 失败 / 12 跳过）。
- **模块 C 实现范围（C1–C6 + D5 交接单）**：
  1. **C1 / C3（[meeting.mjs](../../lib/agentic/meeting.mjs) + [prompts/meeting.mjs](../../lib/agentic/prompts/meeting.mjs)）**：删除全部硬编码套话兜底（C-1 0 命中），缺失字段标 `missing` / `⚠ 未提供` 并汇总至 PRD 新增“八、Open Issues”；新增三席逐条共识投票（同意 / 有保留 / 反对），会议纪要渲染逐条投票表，反对条目自动写入 Open Issues；
  2. **C2 / D5 交接单 / C5（[design-review.mjs](../../lib/agentic/design-review.mjs) + [prompts/design-review.mjs](../../lib/agentic/prompts/design-review.mjs)）**：删除所有硬编码 `status: 'pass'`（C-3 0 命中）与 `buildDefaultRisks` 3 条默认风险；DR-01~DR-05 改为基于输入的真实核验（`persistenceRequired && dataModel=[]` 时 DR-02 判 `fail`，DR-04 实检窄屏流，DR-05 用 `sanitizePlannedFilePath` 核验），DR-06 强制 `deferred`；解析失败判 `incomplete`；风险分类从 `risk.mjs` 派生 PPT09 7 类并打通 D-6 返工上调闭环；新增测试席位测试计划评审并在设计评审报告渲染“三、测试计划评审”；
  3. **C4 / C6**：`prompts/spec.mjs`、`planning.mjs`、`design-review.mjs` 与 `nodes/release.mjs` 打通 NFR 可测条款 → 测试矩阵 → RTM 行（零改动 E 的 `reports.mjs`）；`frontend/studio/Modals.tsx` 标准模板默认开启 PRD 人工确认，关闭时展示显式风险警告并在真实 Edge 浏览器测试中验证；
  4. **团队交付物与验收归档**：新增 [product-brief.md](product-brief.md)（真实用户访谈卡留空待真人访谈手填）与 [c-acceptance-check.md](c-acceptance-check.md)；`scripts/lint-baseline.json` 由 86 收紧至 77。
- **实测全量回归**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 150 脚本 + 0 断链）；`LINT_BASE=origin/main npm run lint` 与 `npm run lint` 均通过（157 文件、77 基线警告、改动文件 0 警告）；`npm test` **209 项：197 通过 / 0 失败 / 0 取消 / 12 环境跳过**。

### 6. 2026-12-10 · 阶段 6：合入模块 E PR #45 / #46 / #47（`17461ce`..`b76a686`）与全量回归收口
- **合入范围**：
  1. PR #45（`17461ce`，`feat/E-psp-estimate-deviation`）：PSP 报告接入 Estimate vs Actual 估算与实际偏差小节；
  2. PR #46（`c900bf1`，`feat/E1-no-fallbacks-exit-pip`，同步合入 A 侧 `fix/a-release-pass-rtm` 与 C 侧 `fix/c-structured-exit-criteria`）：删除报告兜底、结构化 Exit Criteria 与去模板化 PIP；
  3. PR #47（`b76a686`，`feat/E2-req-mapping-pairwise`）：`[REQ-xxx]` 逐条映射（严格方括号标签 + 真实执行通过才计 `verified`，跳过/缺测标 `untested`）与 3×3×3 Pairwise 环境测试矩阵（27 → 10、27/27 两两全覆盖）。
- **跨模块协同与审核**：
  - A 在 #47 复核 `tests/agentic-delivery-http.test.mjs` 两处改动（`HTTP_TEST_SCRIPT` L80 与 `createReworkFlowLlm` `regressionTests` L249），确认断言完整覆盖 `[REQ-001]`/`[REQ-002]`/`[REQ-003]` 且回归用例名逐字符一致后 Approve 合入；
  - 针对 PR #49（E3 缺陷放大与 Error/Defect 区分）在真实迭代入口的父交付基线透传需求，A 已单独提 PR #51（`fix/a-parent-delivery-commit`，`2bc50d7`，双 CI 全绿）待评审合入；
  - 同步产出 A 团队交付物 [integration-test-report.md](integration-test-report.md) 与 [a-acceptance-check.md](a-acceptance-check.md)。
- **实测全量回归（基于 `origin/main` `b76a686`）**：`npm run check` 通过（`ui:typecheck` + `server:typecheck` + 151 脚本 + 139 MD / 222 路径 0 断链）；`npm run lint` 通过（158 文件、72 基线警告、改动文件 0 警告）；`npm run ui:build` 通过（2192 模块、385ms）；`npm test` **226 项：214 通过 / 0 失败 / 0 取消 / 12 环境跳过**（1 项 macOS Seatbelt + 11 项 Windows MXC，均未伪造为通过）。
- **当前待合入队列（暂不打 `v1.0.0`）**：PR #51（A）、PR #49（E）、PR #50（E）、PR #48（D）。

---

## 2026-12-09 历史记录：PR #31 合并前 B 复验快照说明

基于最新 main `c1691b8`，将 A1、A5、A3、A6、A2、A7 及 A4 集成文档整合到 `merge/a1-a7-integration`。合并当时 B 已在 [b-review-a1-a7.md](b-review-a1-a7.md) 报告 lint 门禁失败、A2 跨阶段依赖顺序反例和 A7 浏览器失败，上述问题均已在阶段 2 收口提交中完成修复并全量复验通过。
