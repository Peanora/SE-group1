# 软件工程全流程白盒升级待做清单（对照 10 讲课程 PPT）

> **文档性质**：阶段性工程改造与验收总清单（按步推进，每完成一步同步勾选并记录实测证据）。  
> **基准分支**：`codex/workspace-ui`（基线提交 `71da97d` + 已完成的 9 节点白盒引擎与死旧代码清理）  
> **当前基线验证**：`npm run check`（`tsc --noEmit` + 72 脚本语法检查通过），`npm test`（101 用例：90 通过 / 0 失败 / 11 跳过可选 MXC 沙箱）  
> **最高设计原则**（对齐 `AGENTS.md`）：
> 1. **确定性优先、反 AI 幻觉**：凡能用纯确定性算法计算的能力（CPM 关键路径、静态规范扫描、RTM 矩阵合成、PSP 度量与缺陷密度、集成测试总报告），**一律零额外大模型调用**；
> 2. **成本有界**：新增大模型调用必须有明确业务理由与调用上限，并保持 `fast` 模式轻量可用；
> 3. **真验证、真闭环**：每一步必须通过类型检查、语法检查、自动化单测/HTTP 测试以及必要的真实 Edge 浏览器交互验收，绝不以“生成了文档字段”代替真实功能生效。

---

## 总进度一览

| 步骤 | 模块名称 | 对齐课程 PPT | 优先级 | 预计新增 LLM 调用 | 状态 |
|---|---|---|---|---|---|
| **Step 1** | 需求工程深化（Persona / Scenario / NFR + 可选人工确认门禁） | PPT04 / PPT05 | P0 | 0 次（增强现有 meeting schema） | [x] 已完成 |
| **Step 2** | 项目估算（PERT）+ 关键路径算法（CPM）+ 甘特图 | PPT06 | P0 | 0 次（增强 planning schema + 纯算法） | [x] 已完成 |
| **Step 3** | 前置设计评审（Design Review）+ 测试计划左移 + 风险表（RMMM） | PPT07 / PPT08 / PPT09 | P0 | +1 次（`standard` 模式，`fast` 跳过） | [x] 已完成 |
| **Step 4** | 静态规范扫描 + Bug 三要素/生命周期 + 审查 Checklist & 缺陷密度 | PPT03 / PPT07 / PPT08 | P0 | 0 次（纯扫描器 + 增强现有 review schema） | [x] 已完成 |
| **Step 5** | 端到端 RTM 追踪矩阵 + 《集成测试报告》+ PSP 度量与 Postmortem 复盘 | PPT01 / PPT02 / PPT05 / PPT10 | P0 | 0 次（纯确定性聚合引擎） | [x] 已完成 |
| **Step 6** | DAG 拓扑分层增量编码与增量集成（告别 Big Bang） | PPT03 / PPT10 | P1 | 按分层预算复用现有 coder 配额 | [x] 已完成 |
| **Step 7** | 正式文档同步 + 全链路实机验收 + 答辩演示动线整理 | 全部 PPT + AGENTS.md | P1 | 0 次 | [x] 已完成 |

---

## Step 1：需求工程深化（Persona / Scenario / NFR + 可选人工确认门禁）

### 1.1 对齐课程要求与解决痛点
- **对齐**：PPT05（典型用户 Persona、典型场景 Scenario/User Story、NABCD、非功能需求 NFR、需求优先级、需求评审与确认）、PPT04（共识决策）。
- **痛点**：当前 `meeting` 生成的 `prd.md` 只有扁平功能清单（`inScope`），缺少用户画像与端到端场景，且流水线启动后默认一路跑完，无法在 PRD 阶段由人工（Product Owner）审阅确认或提出修订意见。

### 1.2 详细实现要求
1. **升级 `meeting` 主持人收敛数据结构**（[lib/agentic/prompts/meeting.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/prompts/meeting.mjs)、[lib/agentic/meeting.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/meeting.mjs)）：
   - 在 `prd` JSON 中新增结构化字段（向后兼容旧 mock，缺省时保守归一，不崩溃）：
     - `nabcd`: `{ need, approach, benefit, competitors, delivery }`
     - `personas`: `[{ id: "PER-001", name, role, background, painPoints: string[], goals: string[] }]`
     - `scenarios`: `[{ id: "SCN-001", personaId, title, context, steps: string[], expectedOutcome, relatedPrdIds: string[] }]`
     - `inScope` 每项增加 `priority: "P0" | "P1" | "P2"`、`personaIds: string[]`
     - `nonFunctionalRequirements`: `[{ id: "NFR-001", category: "security"|"performance"|"usability"|"reliability"|"compatibility", requirement, metric }]`
   - 同步增强 `renderPrdMarkdown(prd)`，让 `prd.md` 成为完整的、图文表结构清晰的标准需求规格书（含 Persona 卡片、Scenario 表格、功能优先级表、NFR 表、验收标准、排除项）。
2. **可选人工确认门禁（Human-in-the-loop Gate）**：
   - 启动参数新增 `requirePrdApproval: boolean`（默认 `false` 以保持一键全自动体验与现有测试兼容；前端启动弹窗提供显式勾选开关「需求讨论会后暂停，等待人工确认 PRD」）。
   - 当 `requirePrdApproval === true` 且 `meeting` 完成时：
     - 运行状态进入 `awaiting_prd_approval`，保存完整会议纪要、PRD、节点日志与检查点；
     - 新增 API：`POST /api/projects/:id/runs/:runId/automatic/approve-prd`，支持：
       - `{ action: "approve", note?: string }` → 记录确认人/时间/PRD 哈希，继续执行 `spec → ... → release`；
       - `{ action: "revise", feedback: string }` → 校验 `feedback` 非空，将人工修订意见注入下一轮 `meeting` 上下文重新收敛并再次暂停等待确认（上限 3 轮防死循环）。
3. **前端 Studio 展示**：
   - 在启动弹窗（[frontend/studio/Modals.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/Modals.tsx)）增加「PRD 人工确认门禁」选项；
   - 在执行页与白盒检查器（[frontend/studio/NodeInspector.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/NodeInspector.tsx)）支持状态 `awaiting_prd_approval` 时的内联「批准进入设计规格 / 提交修订意见重开讨论会」操作面板。

### 1.3 涉及文件范围
- `lib/agentic/prompts/meeting.mjs`
- `lib/agentic/meeting.mjs`
- `lib/agentic/prompts/spec.mjs`（接收 Persona / Scenario / NFR 交接上下文）
- `lib/agentic/delivery.mjs` & `lib/agentic/delivery/service.mjs`
- `lib/server/routes-agentic.mjs`
- `frontend/studio/types.ts`、`api.ts`、`Modals.tsx`、`NodeInspector.tsx`、`App.tsx`

### 1.4 验收规范（Acceptance Criteria）
- [x] `prd.md` 稳定包含 NABCD、Persona（含痛点）、Scenario（关联角色与步骤）、P0/P1/P2 优先级、NFR 指标与 Given/When/Then 验收标准。
- [x] `requirePrdApproval: false` 时，全自动闭环与原有行为 100% 兼容。
- [x] `requirePrdApproval: true` 时，运行精准停在 `meeting` 之后，状态为 `awaiting_prd_approval`；驳回空意见返回 `400`；提交有效修订意见后重新执行 `meeting` 并记录轮次（上限 3 轮，第 4 次返回 `409`）；批准后无缝继续跑完整个闭环并通过验收。
- [x] 补齐自动化测试（`tests/agentic-meeting.test.mjs` 单测 + `tests/agentic-delivery-http.test.mjs` HTTP 闭环测 + `tests/agentic-workbench-browser.test.mjs` 真实 Edge 桌面/390px 窄屏交互测），实测 `npm run check`（`tsc --noEmit` + 73 脚本语法）、`npm run ui:build`、`npm test`（106 用例：95 通过 / 0 失败 / 11 跳过可选 MXC 沙箱）全部绿灯。

---

## Step 2：项目估算（PERT）+ 关键路径算法（CPM）+ 甘特图

### 2.1 对齐课程要求与解决痛点
- **对齐**：PPT06（WBS 自底向上估算、PERT 三点估算 `E = (O + 4M + P) / 6`、标准差 `σ = (P - O) / 6`、活动网络图 PDM、CPM 关键路径法 ES/EF/LS/LF/TF/FF、甘特图）。
- **痛点**：当前任务规划只输出静态 DAG，完全没有任何工作量/工期估算与进度计划数学计算。

### 2.2 详细实现要求
1. **扩展 PM 任务规划输出字段**（[lib/agentic/prompts/planning.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/prompts/planning.mjs)、[lib/agentic/planning.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/planning.mjs)）：
   - 每个 Task 新增估算字段（缺省时按文件数与任务复杂度给确定性兜底值，保证不崩）：
     - `estimate`: `{ optimisticHours: number, mostLikelyHours: number, pessimisticHours: number, storyPoints: number }`（约束 `0 < O <= M <= P`）。
2. **新增纯确定性 CPM & PERT 调度引擎**（新建 `lib/agentic/schedule.mjs`）：
   - 对任意合法无环 DAG：
     - 计算每任务 PERT 期望工期 `expectedHours = Number(((O + 4 * M + P) / 6).toFixed(2))` 与标准差 `stdDevHours = Number(((P - O) / 6).toFixed(2))`；
     - **前推计算（Forward Pass）**：拓扑序求每个任务的 `ES`、`EF = ES + expectedHours`；
     - **后推计算（Backward Pass）**：逆拓扑序求每个任务的 `LF`、`LS = LF - expectedHours`；
     - 计算 **总浮动时间 `totalFloat = LS - ES`**、**自由浮动时间 `freeFloat = min(succ.ES) - EF`**；
     - 标记 `isCritical = (totalFloat === 0)`，提取完整关键路径列表 `criticalPaths: string[][]`、项目总期望工期 `totalExpectedHours`、关键路径工期标准差 `criticalPathStdDev`；
     - 若检测到环依赖（Cycle）则抛出明确错误，绝不静默返回错误工期。
   - 生成可读 Markdown 产物 **`schedule-plan.md`**（含 WBS 估算表、CPM 参数全表 ES/EF/LS/LF/TF/FF、关键路径说明与文本甘特图），注册到 `planning` 节点产物并打入交付 ZIP。
3. **前端任务编排页升级**（[frontend/studio/TaskDagView.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/TaskDagView.tsx)）：
   - DAG 节点卡片展示 `SP / PERT E`、`ES–EF`、`TF` 浮动时间；
   - **关键路径（`TF = 0`）节点与连接边以醒目红橙色高亮**，顶部显示「总期望工期 / 关键路径 / 估算标准差」摘要卡；
   - 新增「网络图 DAG / 甘特图 Gantt」切换 Tab，甘特图用水平时间条清晰呈现每个任务的 `[ES, EF]` 区间、浮动阴影条与关键路径标识（支持桌面端与 390px 移动端横向滚动不溢出）。

### 2.3 涉及文件范围
- 新增 `lib/agentic/schedule.mjs`
- 修改 `lib/agentic/prompts/planning.mjs`、`lib/agentic/planning.mjs`、`lib/agentic/delivery.mjs`、`lib/agentic/delivery/archive.mjs`
- 修改 `frontend/studio/types.ts`、`frontend/studio/TaskDagView.tsx`、`frontend/studio/studio.css`
- 新增单测 `tests/agentic-schedule.test.mjs`

### 2.4 验收规范（Acceptance Criteria）
- [x] `tests/agentic-schedule.test.mjs` 完整覆盖 A–H 活动网络图（验证 `CP: A→C→G→H` 与每节点 ES/EF/LS/LF/TF/FF）、多关键路径、并行分支、PERT 公式与环检测异常用例。
- [x] `schedule-plan.md` 成功注册在 `planning` 节点产物中并包含在最终交付 ZIP（`delivery/schedule-plan.md`）里。
- [x] 真实 Edge 浏览器检查 `TaskDagView`：关键路径红橙色高亮正确、切换甘特图无 JS 报错、桌面与 390px 移动端均无横向溢出。
- [x] `npm run check`（75 脚本）与全量测试（109 用例：98 通过 / 0 失败 / 11 跳过）全部通过。

---

## Step 3：前置设计评审（Design Review）+ 测试计划左移 + 风险管理（RMMM）

### 3.1 对齐课程要求与解决痛点
- **对齐**：PPT07（缺陷放大模型：编码前必须做 **Design Review**；正式检查清单 **Checklist**）、PPT08（测试左移：设计期制定 **Test Plan & Test Matrix & Exit Criteria**）、PPT09（主动风险管理：**Risk Table `RE = P × I`** 与 **RMMM** 计划）。
- **痛点**：目前编码前没有任何质量门禁、没有前置测试计划、没有结构化风险登记册。

### 3.2 详细实现要求
1. **流水线新增独立第 5 节点 `design_review`**（[lib/agentic/context.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/context.mjs)）：
   - 规范 10 节点顺序：`intake → meeting → spec → planning → design_review → coding → api_test → e2e_test → review → release`；
   - `fast` 快速模式标记 `design_review: skipped`，`standard` 模式执行。
2. **新增前置设计评审引擎**（新建 `lib/agentic/prompts/design-review.mjs`、`lib/agentic/design-review.mjs`）：
   - 仅增加 **1 次有界聚合模型调用**（角色复用 `review`），一次输出三大课程核心结构（低成本、高内聚）：
     1. **Design Review Checklist**（覆盖：需求覆盖完整性、数据模型与 SQLite 事务一致性、REST API 与 401/403 权限边界、前端双视口交互可行性、任务写边界无冲突、依赖与安全合规；每项 `id / item / status: "pass"|"warn"|"fail" / evidence`）+ `verdict: "pass" | "revise"` + `blockingFindings[]`；
     2. **Test Plan & Test Matrix（测试左移）**：
        - `testStrategy`: 单元测试、API 集成测试、Edge 端到端测试策略；
        - `testMatrix`: `[{ id: "TM-001", reqId, dimension, scenario, inputType: "positive"|"negative"|"boundary"|"security"|"persistence", viewport: "api"|"desktop"|"mobile", expectedResult }]`；
        - `exitCriteria`: 明确的准出标准清单（如：P0 需求 100% 覆盖、Sev1/Sev2 阻塞缺陷清零、重启持久化通过、桌面/移动端无溢出无控制台报错）。
     3. **Risk Register & RMMM（风险表）**：
        - `risks`: `[{ id: "RSK-001", category: "technical"|"security"|"schedule"|"scope"|"performance"|"operational", description, probability: number(0-1), impact: number(1-5), exposure: number(P*I), mitigation, monitoring, contingency }]`，按 `exposure` 自动降序排序。
   - 产出 3 份独立白盒文档：`design-review-report.md`、`test-plan.md`、`risk-register.md`，全部注册到 `design_review` 节点产物并打入交付 ZIP。
3. **真正发挥“缺陷左移”拦截作用**：
   - 若 `design_review.verdict === "revise"` 且存在 `blockingFindings`，自动将阻塞问题反馈回 `planning`（或 `spec` 补充约束）做最多 **1 轮有界设计修订**，再进入 `coding`；
   - 下游 **独立验收测试生成节点**（[lib/agentic/prompts/acceptance.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/prompts/acceptance.mjs)）显式接收 `test-plan.md` 中的 `testMatrix` 作为用例设计输入，实现真正的“先定测试计划，再照计划写测试脚本”。

### 3.3 涉及文件范围
- 新增 `lib/agentic/prompts/design-review.mjs`、`lib/agentic/design-review.mjs`
- 修改 `lib/agentic/context.mjs`、`lib/agentic/delivery.mjs`、`lib/agentic/delivery/archive.mjs`、`lib/agentic/prompts/acceptance.mjs`、`lib/agentic/acceptance.mjs`
- 修改 `frontend/studio/types.ts`、`NodeInspector.tsx`、`App.tsx`
- 新增测试 `tests/agentic-design-review.test.mjs`，更新 `tests/agentic-delivery-http.test.mjs`

### 3.4 验收规范（Acceptance Criteria）
- [x] `standard` 模式下 `design_review` 节点正确生成并持久化 `design-review-report.md`、`test-plan.md`、`risk-register.md`，并写入交付 ZIP。
- [x] 风险表自动按 `RE = P × Impact` 精确计算并降序排序，概率超界或影响超界自动夹紧校验。
- [x] 当模拟设计评审返回 `verdict: "revise"` 与阻塞项时，引擎自动触发最多 1 轮设计修订并记录在节点日志中，绝不死循环。
- [x] `acceptance` 生成测试脚本的 Prompt 日志里明确注入上游 `testMatrix` 上下文。
- [x] 前端 10 节点流水线与白盒检查器在真实 Edge 下流畅点击查看 `design_review` 的 3 份报告与日志。
- [x] `npm run check`（78 脚本）与 `npm test`（111 用例：100 通过 / 0 失败 / 11 跳过）全部绿灯。

---

## Step 4：静态代码规范扫描 + Bug 三要素/生命周期 + 审查 Checklist & 缺陷密度

### 4.1 对齐课程要求与解决痛点
- **对齐**：PPT03（代码风格与设计规范、静态代码审查）、PPT07（FTR Checklist、评审度量 `Err_major`/`Err_minor`/缺陷密度 `DD = Err_tot / WPS`）、PPT08（Bug 三要素 Symptom/Fault/Root Cause、Severity Sev1/2/3、Bug 生命周期 Open→Fixed→Regressed→Closed）。
- **痛点**：静态检查只有语法检查不够显性；Review 报告缺少结构化 Checklist 与缺陷密度度量；问题列表缺少根因分析与跨轮次关闭追踪。

### 4.2 详细实现要求
1. **新增零成本确定性静态规范与安全审计器**（新建 `lib/agentic/static-audit.mjs`）：
   - 扫描候选仓库源码（`src/**`、`public/**`），产出结构化结果与 `static-check-report-r{N}.md`：
     - **规模度量（WPS）**：总文件数、总代码行数（LOC）、非空有效行数（SLOC）、单文件最大行数（超 400 行标 warn）；
     - **安全/SDL 规则检查**：SQL 字符串模板拼接检测（疑似 `${...}` 拼入 `.exec`/`.prepare`）、内联 `<script>`/`onclick=`/外部 CDN URL 检测（严格 CSP 违规）、禁止危险调用（`eval`、`new Function`、`child_process`）；
     - **代码质量规范检查**：裸空 `catch {}` 吞异常检测、遗留 `console.log` 过多提示、禁止第三方非内置模块 import 检测；
   - 挂接在 `coding` 自检末尾，结果注入给后续 `review` 节点的“安全与架构审查席”作为客观静态证据。
2. **升级 3 席位并发 Review 契约**（[lib/agentic/prompts/review.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/prompts/review.mjs)、[lib/agentic/acceptance/review.mjs](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/lib/agentic/acceptance/review.mjs)）：
   - 每个席位除 `verdict / summary / issues` 外，强制输出 **`checklist: [{ item, status: "pass"|"fail"|"na", note }]`**；
   - 每个 Issue 新增课程标准字段（旧格式自动向下兼容补齐）：
     - `bugId`: `BUG-R{round}-{seq}`
     - `sev`: `"Sev1" | "Sev2" | "Sev3"`（`blocking` 默认按安全/崩溃/主流程映射为 `Sev1/Sev2`，`advisory` 映射为 `Sev3`）
     - `symptom`: 外部/测试可见症状
     - `fault`: 对应文件/模块中的程序错误
     - `rootCause`: 根本原因（需求理解/设计缺失/状态机漏判/校验缺失等）
3. **跨轮次 Bug 生命周期追踪与评审度量**：
   - 在 `delivery.mjs` 中维护 `bugTracker`（按稳定 `key` 跟踪每条缺陷的生命周期：`open` → 编码修复后 `resolved` → 下一轮测试与审查确认消失后 `closed`，若复现则 `reopened`）；
   - `review-report-r{N}.md` 自动渲染：
     - **评审度量表**：`WPS (SLOC / KLOC)`、`Err_major (Sev1+Sev2)`、`Err_minor (Sev3)`、**缺陷密度 `DD = Err_tot / KLOC`**；
     - **3 席位 Checklist 核验汇总表**；
     - **标准 Bug 列表（含 Symptom / Fault / Root Cause / Sev）与跨轮关闭状态表**。
4. **前端白盒检查器展示**（[frontend/studio/NodeInspector.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/NodeInspector.tsx)）：
   - 在 `review` 节点的「测试样例与审查报告」Tab 中，增加 **Checklist 打勾汇总**、**评审度量卡（DD / Major / Minor）** 与 **Bug 生命周期状态表**。

### 4.3 涉及文件范围
- 新增 `lib/agentic/static-audit.mjs`
- 修改 `lib/agentic/coder.mjs`、`lib/agentic/prompts/review.mjs`、`lib/agentic/acceptance/review.mjs`、`lib/agentic/delivery.mjs`
- 修改 `frontend/studio/types.ts`、`frontend/studio/NodeInspector.tsx`、`frontend/studio/studio.css`
- 新增测试 `tests/agentic-static-audit.test.mjs`，更新 `tests/agentic-acceptance.test.mjs`

### 4.4 验收规范（Acceptance Criteria）
- [x] `tests/agentic-static-audit.test.mjs` 验证精准检出 SQL 拼接、内联 `<script>`/事件、空 `catch {}`、外链资源、危险调用与第三方 import，对干净代码零误报并准确统计 LOC/SLOC/KLOC。
- [x] `review-report-r{N}.md` 包含 3 席位 Checklist 表、评审度量（SLOC / Err_major / Err_minor / 缺陷密度 DD）及 Bug 三要素（Symptom/Fault/Root Cause）和 Sev1/2/3。
- [x] 多轮修复场景下，`bugTracker` 精确记录缺陷从 `open → resolved → closed`（以及复现时 `reopened`），并在 HTTP 闭环与真实 Edge 检查器验证。
- [x] `npm run check`（80 脚本）与全量测试（114 用例：103 通过 / 0 失败 / 11 跳过）全部通过。

---

## Step 5：全链路 RTM 追踪矩阵 + 《集成测试报告》+ PSP 度量与 Postmortem 复盘

### 5.1 对齐课程要求与解决痛点
- **对齐**：PPT01/PPT02（PSP 四大核心度量：Size / Effort / Quality / Schedule 偏差 + Postmortem 复盘 & PIP）、PPT05（RTM 需求追踪矩阵）、PPT10（正式《集成测试报告》）。
- **痛点**：系统已有丰富的过程数据，但没有合成软件工程标准交付报告，答辩时缺乏“一眼量化举证”的总览视图。

### 5.2 详细实现要求
1. **新增纯确定性报告聚合引擎**（新建 `lib/agentic/reports.mjs`，**0 次 LLM 调用**）：
   - **`buildRtmMatrix({ prd, spec, tasks, candidateFiles, testPlan, attempts, review })`**：
     - 合成全链路追踪表并输出 `rtm-matrix.md` + `rtm` 结构化 JSON：
       `PRD ID` → `REQ ID & 标题` → `关联 TASK IDs` → `落盘源码文件` → `关联测试计划矩阵 TM IDs` → `实际执行用例结果（API/E2E）` → `最终覆盖状态（已验证 / 未覆盖 / 失败）`；
     - 自动计算 **需求设计覆盖率、需求实现覆盖率、需求验证通过率**。
   - **`buildIntegrationTestReport({ attempts, testPlan, zipCheck, apiLatencyStats })`**：
     - 在 `api_test` 中顺带采集每条请求耗时，计算接口平均/P95 响应延迟（基础性能非功能测试指标）；
     - 汇总 4 层测试结果（单元测试 + API/SQLite 重启持久化测试 + Edge 桌面/移动端 E2E 测试 + ZIP 冷启 Staging 复验）对照 `test-plan.md` 的 Exit Criteria 逐项判定，输出正式 **`integration-test-report.md`**。
   - **`buildPspPostmortemReport({ nodeTraces, schedule, staticAudit, bugTracker, attempts, usage })`**：
     - 汇总 **PSP 四大度量**：
       1. **Size**：需求条数、任务数、代码文件数、总 SLOC、测试代码行数与测试代码比；
       2. **Effort**：按阶段汇总真实耗时与占比（讨论/规格/规划/评审 vs 编码 vs 测试/审查，直接呼应 PPT02 Slide 20 “职业工程师在分析与测试上投入更高”）；
       3. **Quality**：各轮发现/修复/遗留缺陷数、Sev1/2/3 分布、缺陷密度 DD、一次性通过率 vs 返工率；
       4. **Schedule & Cost**：PERT 估算 vs 实际执行耗时分布、Token 消耗与估算费用；
     - 基于本次运行真实指标自动生成 **Postmortem 复盘结论与 PIP 过程改进建议**（例如：若出现 `verification_gap` 建议加强测试计划接口契约对齐；若出现多轮 `rework_code` 指出高频根因分类），输出 **`psp-postmortem.md`**。
2. **注册到 `release` 节点并打包交付 ZIP**：
   - 将 `rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md` 注册为 `release` 节点产物，并写入交付 ZIP（`docs/rtm-matrix.md`、`docs/integration-test-report.md`、`docs/psp-postmortem.md`）。
3. **前端追溯与度量视图升级**（[frontend/studio/Views.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/Views.tsx) 的 `TraceView` + `NodeInspector.tsx`）：
   - 在「追溯与文档（TraceView）」页面直接渲染可视化的 **RTM 全链路追踪矩阵表** 与 **PSP 过程度量摘要条（各阶段耗时占比柱状条、LOC、缺陷收敛、需求覆盖率）**，支持一键切换查看 3 份完整 Markdown 报告。

### 5.3 涉及文件范围
- 新增 `lib/agentic/reports.mjs`
- 修改 `lib/agentic/acceptance/runner.mjs`（顺带统计 API 测试耗时）、`lib/agentic/delivery.mjs`、`lib/agentic/delivery/archive.mjs`、`lib/agentic/delivery/service.mjs`
- 修改 `frontend/studio/types.ts`、`frontend/studio/Views.tsx`、`frontend/studio/NodeInspector.tsx`、`frontend/studio/studio.css`
- 新增单测 `tests/agentic-reports.test.mjs`

### 5.4 验收规范（Acceptance Criteria）
- [x] `tests/agentic-reports.test.mjs` 验证 RTM 覆盖率计算（含 100% 覆盖与刻意遗漏 REQ 缺口告警）、集成测试报告四层准出与 API 延迟采样、PSP 阶段耗时占比加和 100% 与 PIP 复盘准确性。
- [x] 端到端交付 ZIP 解压后完整包含 `delivery/meeting-minutes.md`、`delivery/prd.md`、`delivery/schedule-plan.md`、`delivery/design-review-report.md`、`delivery/test-plan.md`、`delivery/risk-register.md`、`delivery/review-report.md`、`docs/rtm-matrix.md`、`docs/integration-test-report.md`、`docs/psp-postmortem.md`，且 `sourceHash` 验签严格通过。
- [x] 真实 Edge 浏览器打开 `TraceView` 可见 RTM 追踪矩阵、PSP 耗时占比条与 3 份正式报告，零布局错乱与控制台报错。
- [x] `npm run check`（82 脚本）与 `npm test`（117 用例：106 通过 / 0 失败 / 11 跳过）全部通过。

---

## Step 6：DAG 拓扑分层增量编码与增量集成（告别 Big Bang）

### 6.1 对齐课程要求与解决痛点
- **对齐**：PPT03（增量开发、持续重构、小步快跑）、PPT10（增量集成 Incremental Integration 取代 Big Bang 大爆炸集成）。
- **痛点**：目前 PM 拆了多层 DAG，但 `coder.mjs` 实际是单次工具循环把全部文件一次性写完再一起测，任务编排图与真实编码执行脱节。

### 6.2 详细实现要求
1. **DAG 拓扑分层执行器**（修改 `lib/agentic/coder.mjs`、`lib/agentic/delivery.mjs`）：
   - 利用 `schedule.mjs` 的拓扑层级（Layer 0 基础/数据层 → Layer 1 后端/前端模块层 → Layer 2 集成/单测层）将初次编码拆分为 **按层递进的增量阶段**（`fast` 模式或单任务计划仍可单层执行）；
   - **每层规则**：
     - 向 Coder 注入本层负责的 `TASK` 清单、允许写入的 `writePaths` 范围与上游已锁定文件摘要（防止破坏已完成层）；
     - 本层编码结束后，执行 **分层增量检查**（本层文件语法检查 + 已有单元测试回归）并创建一个独立的 **Git 增量提交**（commit message 带 `feat(layer-L): TASK-xxx`）；
     - 实时更新 `taskStatuses[taskId] = { status: "running"|"passed"|"failed", layer, commitSha, writtenFiles, durationMs }`，落盘并推送到前端。
2. **修复阶段保留全量视野**：
   - `rework_code`（验收失败修复）仍允许根据 Bug 根因定位跨层修改，并在修复后运行完整回归测试。
3. **前端任务 DAG 实时联动**（[frontend/studio/TaskDagView.tsx](file:///e:/学习资料（绝密）/不要点开/SE/teamwork/frontend/studio/TaskDagView.tsx)）：
   - DAG 节点实时显示真实执行状态（待执行 / 编码中 / 已提交通过 / 失败）与对应的短 Git Commit SHA、实际落盘文件数；
   - 让老师看到：**任务编排图不是静态画出来的 PPT 图，而是真实驱动编码与增量集成的执行状态机**。

### 6.3 涉及文件范围
- 修改 `lib/agentic/coder.mjs`、`lib/agentic/prompts/coder.mjs`、`lib/agentic/delivery.mjs`、`lib/agentic/delivery/service.mjs`
- 修改 `frontend/studio/types.ts`、`frontend/studio/TaskDagView.tsx`
- 更新 `tests/agentic-delivery-http.test.mjs`（断言增量 Git 提交次数 >= 拓扑层数、每任务状态落盘）

### 6.4 验收规范（Acceptance Criteria）
- [x] `standard` 模式下候选仓库 Git 历史呈现清晰的多步增量提交（Layer 0 → Layer 1 → Layer 2，带 `feat(layer-L): TASK-xxx` 及独立提交 SHA）。
- [x] `taskStatuses` 随执行进度实时更新并在运行结束后持久化，前端 `TaskDagView` 节点实时显示状态、短 Commit SHA 与落盘文件数。
- [x] 所有拓扑层严格共享 `maxCoderTurnsPerAttempt` 预算，无冗余模型调用暴涨。
- [x] `npm run check`（82 脚本）与 `npm test`（118 用例：107 通过 / 0 失败 / 11 跳过）全部通过。

---

## Step 7：正式文档同步 + 全链路实机验收 + 答辩演示动线整理

### 7.1 详细实现要求
1. **同步平台核心文档**（遵守 `AGENTS.md` 第十一节）：
   - 更新 `docs/STATUS.md`（如实记录 10 节点白盒流水线能力、实测通过数据、已知边界）；
   - 更新 `docs/API.md`（同步最新路由模块、PRD 审批接口、`nodeTraces` / `schedule` / `rtm` / `psp` 返回字段）；
   - 更新 `README.md`（简洁清晰的架构图、目录导航与本地启动说明）。
2. **全链路真实验收**：
   - 执行 `npm run check`（`tsc --noEmit` + 全脚本语法检查）；
   - 执行 `npm test`（全自动化单测 + HTTP 闭环 + 真实 Edge 桌面/移动端 E2E，0 失败）；
   - 本地启动 `npm start`，在真实浏览器里逐页走查 Studio（需求/任务 DAG & 甘特图/10 节点白盒检查器/追溯 RTM & PSP 度量）与设置/工具页，确认零控制台报错。
3. **整理答辩速查与演示脚本**：
   - 在文档末尾或独立小节提供“10 讲 PPT → 系统功能界面 → 对应源码行号”对照表，确保老师随机抽问任何模块都能 5 秒定位源码并现场演示。

### 7.2 验收规范（Acceptance Criteria）
- [x] 文档描述与当前代码能力、接口字段、测试数量 100% 一致，无夸大、无残留已删除模块的死链接（已同步 `README.md`、`docs/API.md`、`docs/STATUS.md` 及本文档末尾 10 讲答辩速查表）。
- [x] 全链路验证通过：`npm run check`（`tsc --noEmit` + 82 脚本语法）通过、`npm test`（含 `ui:build` 380ms，118 用例：107 通过 / 0 失败 / 11 跳过可选 MXC 沙箱）通过；独立临时 `DATA_DIR` 实机启动 `server.mjs` 并以真实 Microsoft Edge 走查 `/`、`/api-settings.html`、`/agent-settings.html`、`/factory.html?view=mcp`、`/team.html` 的桌面 `1440×900` 与移动端 `390×844` 共 10 组页面，全部 HTTP 200、`overflow = 0`、0 `pageerror`、0 `console.error`。
- [x] `git status` 干净可控（无 `.env`、`data/`、`output/` 污染），准备就绪可由用户决定提交与推送。

---

## 每步通用执行纪律（防返工约定）

1. **一次只推进一个 Step**：完成当前 Step 的代码、测试、UI 验证并更新本文件顶部勾选状态后，再进入下一步。
2. **不破坏现有绿灯基线**：每步结束必须跑通 `npm run check` 与 `npm test`，确保 0 回归失败。
3. **保持低耦合**：新增确定性算法独立成单职责模块（`schedule.mjs`、`static-audit.mjs`、`reports.mjs`），不把大段逻辑重新塞回 `delivery.mjs` 或 `server.mjs`。

---

## 答辩速查表：10 讲课程 PPT → 系统功能界面 → 对应源码与行号

> 供答辩时按任意一讲 5 秒定位现场演示界面与源码实现。所有文件路径与行号均对照当前代码核实。

| 课程讲次 | 核心软件工程知识点 | 对应系统功能与演示界面 | 对应核心源码与行号 |
| --- | --- | --- | --- |
| **PPT01 软件工程概论与全生命周期** | 瀑布/迭代全生命周期、`RTM` 需求追踪、软件过程度量与可交付标准 | 顶栏 4 步工作台（「需求与规格 → 任务编排图 → 开发与验收 → 运行与追溯」）+ **10 节点白盒流水线** + 独立冷启 ZIP 验收发布 | `lib/agentic/context.mjs` L8（`PIPELINE_NODES` 10 节点定义）、L87（`createPipelineTracer`）；`lib/agentic/delivery.mjs` L95（`runAgenticDelivery`）；`lib/agentic/delivery/archive.mjs` L149（`sealAgenticDeliveryArchive`）、L297（`verifyAgenticDeliveryArchive`） |
| **PPT02 个人软件过程 PSP 与复盘** | 规模（SLOC/KLOC）、阶段耗时占比、缺陷率、过程改进建议（PIP） | **「运行与追溯」页** → `PSP 过程度量摘要` 卡片（`[data-testid="psp-metrics-card"]`）与《PSP 过程度量与复盘报告》（`psp-postmortem.md`） | `lib/agentic/reports.mjs` L265（`buildPspPostmortemReport`）；`lib/agentic/static-audit.mjs` L33（`runStaticAudit` WPS/SLOC 统计）；`frontend/studio/Views.tsx` L821（`TraceView`）、L879（`psp-metrics-card`） |
| **PPT03 个人工程能力：编码规范、静态分析、单测与 Git 增量集成** | 静态代码安全/规范扫描、单元测试与增量回归、分任务原子 Git 提交（告别 Big Bang） | **「任务编排图」**每张任务卡显示分层 `feat(layer-L)` 短 Commit SHA 与文件数；**「开发与验收」→ `review` 节点**查看 `static-check-report-r{N}.md` | `lib/agentic/static-audit.mjs` L33（`runStaticAudit`）、L232（`renderStaticAuditMarkdown`）；`lib/agentic/coder.mjs` L33（`runAgenticCoder` 拓扑分层循环）；`lib/agentic/coder/workspace.mjs` L103（`commitCandidateWorkspace` 增量追加提交） |
| **PPT04 团队协作、角色分工、会议共识与权限审计** | 产品/架构/测试三席并发讨论 + 主持人收敛共识、角色模型绑定、团队 RBAC 与审计日志 | **「开发与验收」→ `meeting` 节点**查看《三席需求评审会议纪要》（`meeting-minutes.md`）；顶栏「Agent 角色」（`/agent-settings.html`）与「团队管理」（`/team.html`） | `lib/agentic/meeting.mjs` L268（`renderMeetingMinutesMarkdown`）、L439（`runRequirementsMeeting`）；`lib/core/team-access.mjs` L76（`createTeamAccess`）；`frontend/studio/NodeInspector.tsx` L69（`NodeInspector`） |
| **PPT05 需求工程与需求变更管理** | NABCD、典型用户 Persona、典型场景 Scenario、P0/P1/P2 优先级、5 类 NFR、PRD 人工确认门禁、需求变更差异与版本快照 | 启动弹窗勾选「需求讨论会后暂停，等待人工确认 PRD」→ `meeting` 节点内联 `[data-testid="prd-approval-gate"]` 批准或驳回修订（上限 3 轮）；「需求与规格」查看 `prd.md` 与需求变更 | `lib/agentic/meeting.mjs` L59（`normalizeModeratorOutput`）、L319（`renderPrdMarkdown`）；`lib/server/routes-agentic.mjs` L45/L60（`POST .../approve-prd`）；`lib/core/source-change-service.mjs` L56（需求变更）；`frontend/studio/Modals.tsx` L222；`frontend/studio/NodeInspector.tsx` L250 |
| **PPT06 项目估算（PERT）与进度调度（CPM & 甘特图）** | WBS 任务拆解、PERT 三点估算 `E=(O+4M+P)/6` 与标准差 `σ=(P-O)/6`、PDM/CPM 前推后推 `ES/EF/LS/LF/TF/FF`、关键路径与甘特图 | **「任务编排图」页** → 顶部 `[data-testid="cpm-summary-bar"]` 摘要条 + 红橙色高亮关键路径节点/边 + 切换 **`甘特图`**（`[data-testid="dag-tab-gantt"]`）+ `schedule-plan.md` | `lib/agentic/schedule.mjs` L25（`normalizeTaskEstimate`）、L63（`computePertMetrics`）、L75（`computeCpmSchedule`）、L271（`renderSchedulePlanMarkdown`）；`lib/agentic/planning.mjs` L163（`normalizeTaskDag`）、L368（`generatePmTaskPlan`）；`frontend/studio/TaskDagView.tsx` L1296、L1464、L1529 |
| **PPT07 软件设计与前置设计评审（Design Review）** | 架构设计、前置设计评审 Checklist、接口/存储契约对齐、有界设计修订 | **「开发与验收」→ `design_review` 节点**查看 `design-review-report.md`、`architecture.md` 与 `spec.md` | `lib/agentic/design-review.mjs` L179（`normalizeDesignReviewOutput`）、L314（`renderDesignReviewMarkdown`）、L386（`runDesignReviewGate`）；`lib/agentic/planning.mjs` L65（`normalizeSpec`）、L448（`renderArchitectureMarkdown`） |
| **PPT08 质量保证：测试计划左移、四层独立测试与代码审查度量** | 测试计划左移（Test Matrix）、独立 HTTP/SQLite/Edge 验收、三席代码审查 Checklist、缺陷密度（缺陷/KLOC）、Bug 三要素与生命周期 `open→resolved→closed/reopened` | **「开发与验收」→ `design_review` 节点**查看 `test-plan.md`；**`review` 节点**查看 `[data-testid="review-metrics-strip"]` 缺陷密度、三席 Checklist 与 `[data-testid="review-bug-lifecycle"]` 跨轮次 Bug 状态表 | `lib/agentic/design-review.mjs` L344（`renderTestPlanMarkdown`）；`lib/agentic/acceptance.mjs` L58（`generateAcceptanceScripts`）、L182（`runAgenticAcceptance`）；`lib/agentic/acceptance/runner.mjs` L128；`lib/agentic/acceptance/review.mjs` L111（`computeReviewMetrics`）、L138/L150（Bug 生命周期）、L203（`buildReviewReportMarkdown`）；`frontend/studio/NodeInspector.tsx` L609、L660 |
| **PPT09 风险管理（RMMM）与受控安全隔离** | 风险识别、概率/影响与曝光度 `RE = P × I` 排序、缓解/监控/应对策略（RMMM）、受控工作区隔离与防凭据泄漏 | **「开发与验收」→ `design_review` 节点**查看 `risk-register.md`；编码与验收运行于受保护路径白名单与 Windows MXC 隔离边界 | `lib/agentic/design-review.mjs` L370（`renderRiskRegisterMarkdown`）；`lib/agentic/coder/workspace.mjs` L18（`scrubHostPaths`）、L36（`validateFilePathForTool`）；`lib/runtime/windows-sandbox.mjs` L24（`createWindowsSandbox`） |
| **PPT10 集成测试、端到端追踪（RTM）、持续演进与交付复验** | 增量集成、《集成测试总报告》（含 API Avg/P95 延迟与 Exit Criteria）、端到端 RTM 追踪矩阵、干净目录 `npm start` ZIP 复验、在线预览与基于成品增量迭代 | **「运行与追溯」页** → `[data-testid="rtm-matrix-card"]` RTM 矩阵 + `[data-testid="se-formal-reports-card"]` 切换/下载 10 份正式报告；**「开发与验收」**一键启动隔离在线预览 / 查看源码清单 / 增量迭代 | `lib/agentic/reports.mjs` L5（`computeLatencyStats`）、L27（`buildRtmMatrix`）、L159（`buildIntegrationTestReport`）；`lib/agentic/delivery/service.mjs` L50（`createAgenticDeliveryService` 含 `preview`/`iterate`）；`frontend/studio/Views.tsx` L913（`rtm-matrix-card`）、L964（`se-formal-reports-card`） |

### 推荐 5 分钟答辩现场演示动线

1. **0:00–1:00（需求与人工确认门禁 · PPT04/05）**：打开首页 → 点击「新建项目」导入示例需求 → 点击「自动开发并交付」展示 `standard` 模板与「PRD 人工确认门禁」勾选开关 → 在 `meeting` 节点展示三席并发会议纪要与含 NABCD / Persona / Scenario / NFR 的 `prd.md`，演示「驳回修订 / 批准进入设计规格」。
2. **1:00–2:00（估算、关键路径与甘特图 · PPT06/07/09）**：切换至 **「任务编排图」** → 展示顶部 PERT/CPM 摘要条与红橙色关键路径高亮 → 切换 **「甘特图」** Tab 展示 ES–EF 条形与总浮动时间 TF → 切回「开发与验收」点开 `design_review` 节点展示前置设计评审 Checklist、测试计划左移 `test-plan.md` 与 `RE=P×I` 排序的 `risk-register.md`。
3. **2:00–3:30（分层增量编码、静态审计与代码审查 · PPT03/08）**：展示卡片上每层生成的 `feat(layer-L)` Git Commit SHA → 点开 `review` 节点展示零 LLM 静态安全/规范审计报告、缺陷密度（缺陷/KLOC）、三席 Checklist 与跨轮次 Bug 生命周期（`open → resolved → closed`）。
4. **3:30–5:00（RTM、集成测试报告、PSP 复盘与真实验收交付 · PPT01/02/10）**：切换至 **「运行与追溯」** 展示 PSP 过程度量（阶段耗时占比 + 缺陷密度 + PIP 改进建议）、RTM 端到端覆盖矩阵与 10 份正式报告下载器 → 回到「开发与验收」演示已封存 ZIP 的一键隔离在线预览、源码/冻结测试脚本在线查阅与基于成品增量迭代入口。
