# Taskflow 期末冲刺：6 人分工与验收方案

> [!NOTE]
> 不排时间表，做完即止，按第二节的流程推进。负责人一栏留空，由大家自己认领。
> 基线为 `main` 分支（`62200b9`）。

> [!IMPORTANT]
> 三条原则：
> 1. 每人同时交**平台代码（P）**和**团队过程材料（T）**，老师两头都会看；
> 2. 每条验收条件都要能用命令、测试或文件来证明；
> 3. 数据缺失时如实显示“未提供 / 未验证 / 跳过”，**绝不**用默认值伪装成通过。这是本项目目前最大的问题。

---

## 一、分工总览

| 代号 | 模块 | 负责人 | 对应课件 | 独占修改的平台文件 | 团队交付物（T） | 评审人 |
|---|---|---|---|---|---|---|
| **A** | 编排核心重构与集成 | ______ | 3 重构、10 集成 | `lib/agentic/delivery.mjs`、`lib/agentic/delivery/*`、`lib/agentic/workflow-engine.mjs`、`lib/agentic/coder.mjs`、`lib/agentic/context.mjs`、`lib/server/routes-agentic.mjs`、`frontend/studio/TaskDagView.tsx`、`frontend/studio/studio.css` | 集成计划、集成测试报告 | B 的负责人 |
| **B** | 代码审查子系统 | ______ | 3 代码规范与审查、7 评审技术 | `lib/agentic/acceptance/review.mjs`、`lib/agentic/prompts/review.mjs`、`lib/agentic/static-audit.mjs`、新建 `lib/agentic/review/*` | 团队编码规范、代码审查计划、审查清单 | C 的负责人 |
| **C** | 需求工程与设计评审 | ______ | 5 需求与设计、7 设计评审 | `lib/agentic/meeting.mjs`、`lib/agentic/design-review.mjs`、`lib/agentic/prompts/meeting.mjs`、`lib/agentic/prompts/design-review.mjs`、`lib/agentic/prompts/spec.mjs` | 项目自身的 NABCD / Persona / Scenario / 电梯演讲、用户调查 | D 的负责人 |
| **D** | 估算、进度与风险 | ______ | 2 PSP、6 估算与进度、9 风险 | `lib/agentic/schedule.mjs`、`lib/agentic/planning.mjs`、`lib/agentic/prompts/planning.mjs`、新建 `lib/agentic/risk.mjs` | 团队 WBS 与估算、甘特图、计划与实际对比、风险登记册 | E 的负责人 |
| **E** | 测试、验收与度量报告 | ______ | 8 测试、10 交付、2 度量 | `lib/agentic/acceptance.mjs`、`lib/agentic/acceptance/runner.mjs`、`lib/agentic/acceptance/validation.mjs`、`lib/agentic/reports.mjs` | 集成测试计划、Exit Criteria、Test Matrix | F 的负责人 |
| **F** | 工程化、质量门禁与文档治理 | ______ | 3 工具检查、8 回归、10 CI/版本、4 团队 | `.github/*`、`package.json`、`eslint.config.*`、`tsconfig*.json`、`scripts/*`、`README.md`、`AGENTS.md`、`docs/*`（`docs/team/` 下各人自己的文件除外）、死代码清理（`lib/core/codex-provider.mjs`、`lib/core/store.mjs` 废弃方法、`examples/quality-benchmarks/`） | 团队模式与角色说明、版本发布说明、贡献统计 | A 的负责人 |

**共享文件的唯一写入人**（写进 `CODEOWNERS`，别人要改必须经该人批准）：

| 共享文件 | 写入人 | 规则 |
|---|---|---|
| `lib/core/contracts.mjs`、`frontend/studio/contracts.ts` | A | 只允许新增可选字段，两个文件在同一个 PR 里同步修改 |
| `frontend/studio/NodeInspector.tsx`、`Views.tsx`、`App.tsx`、`types.ts`、`api.ts` | A | 各模块新界面写在 `frontend/studio/panels/<模块>.tsx` 新文件里，挂载那几行由 A 合入 |
| `tests/agentic-delivery-http.test.mjs` | A | 其他人的新测试写进自己模块的测试文件 |
| `package.json`、`package-lock.json` | F | 新增依赖要写明用途 |
| `docs/STATUS.md` | F | 各人在 PR 描述里写变更说明，由 F 汇总 |

**一条通用规则**：每人只改自己独占的文件。别人模块有问题，提 Issue 或在 PR 下留言，不要直接改。

---

## 二、流程

### 2.1 整体推进顺序

```mermaid
flowchart TD
  S0["① 认领模块，立刻开工（6 人同时）"] --> S1["② 各自开发，每人提多个小 PR，交叉评审后合并"]
  S1 --> S2["③ 全部合完后跑一次全量回归，修到全绿"]
  S2 --> S3["④ 用真实模型跑通 1 次，打 v1.0.0"]
  S3 --> S4["⑤ 按第五节最终验收清单逐项核对"]
```

**不设前置步骤，6 人可以同时开工**，因为各模块独占的文件互不重叠。只需注意两点：
- **F 的第一个 PR 尽快上 CI 和 PR 模板**：在它合入之前，大家先照常提 PR，评审时手动跑 `npm run check` 和 `npm test`；
- **A 重构 `delivery.mjs` 时，不改它调用 B–E 模块的函数签名**；B–E 也不改自己对外导出的函数签名。确需改动的，先在群里和对方说一声。

### 2.2 每个任务的流程（所有人通用）

```mermaid
flowchart LR
  T1["从任务卡选一个子任务"] --> T2["从最新 main 开分支 feat/代号-短名"]
  T2 --> T3["用 AI 开发，把任务卡中对应的验收条件一并交给 AI"]
  T3 --> T4["用第四节的提示词让 AI 自查，本地跑 check / lint / test"]
  T4 --> T5["按模板提 PR，贴出验收证据和 AI 使用声明"]
  T5 --> T6["评审人用 AI 辅助评审并给出结论"]
  T6 -->|"有阻塞意见"| T3
  T6 -->|"通过且 CI 绿灯"| T7["评审人合并（禁止合并自己的 PR）"]
```

### 2.3 协作规则

1. **分支**：一个子任务一个分支，从最新 main 切出。
2. **PR 规模**：限制的是**单个 PR**，不是整个功能。功能多就拆成多个 PR 依次合并。
   - 建议单个 PR 的业务代码改动 **≤ 800 行**（测试、文档和纯文件搬移不计）；
   - 超过的要在 PR 描述里说明为什么不能再拆；
   - 设这个上限，是因为评审人（包括 AI 辅助）一次看太多就看不出问题。
3. **合并门禁**（main 开启分支保护）：
   - CI 中 `npm run check`、`npm run lint`、`npm test` 全部通过；
   - 至少 1 名评审人 Approve，**禁止合并自己的 PR**；
   - 标为“阻塞”的意见全部解决。
4. **PR 描述用模板**（见第四节），其中包含 **AI 使用声明**。
5. **提交信息**：`type(scope): 说明`，正文写清为什么改。
6. **历史诚实**：不改写已推送的历史，不强推，不补写倒填日期的记录。从现在起的记录都按真实日期写。

---

## 三、个人任务卡

每张卡的结构：**背景问题（附证据）→ 任务 → 不许做 → 验收条件 → 团队交付物**。

---

### A｜编排核心重构与集成

**背景问题**
- `runAgenticDelivery` 一个函数 1235 行、30 个参数，开头约 20 个可变 `let`（[delivery.mjs:96](../../lib/agentic/delivery.mjs#L96)）；
- `createAgenticDeliveryService` 是 1515 行的闭包；
- 绿地流程按写死的顺序执行，`dependsOn` 出现 0 次，画布上连线对它无效；
- 绿地和存量是两套编排，靠 `typeof x === 'function'` 互相调用；
- `coder.mjs`（786 行）与 `workflow-engine.mjs`（791 行）同样超长，且 `coder.mjs` 在没有单元测试时直接把 `tests.ok` 记为 `true`（[coder.mjs L165-L172](../../lib/agentic/coder.mjs#L165-L172)）；
- 前后端契约双份维护已不一致（`lib/core/contracts.mjs` 19 个导出 vs `frontend/studio/contracts.ts` 28 个导出）；前端 `TaskDagView.tsx`（1948 行）与 `studio.css`（3127 行）严重超长。

**任务**
1. **A1 行为不变的重构**（最先做，可拆成 2 个 PR）：
   - 定义节点处理器接口：`{ id, shouldRun(ctx), run(ctx) → ctx' }`；
   - 用一个 `DeliveryContext` 对象取代那约 20 个 `let`；
   - 每个节点移到 `lib/agentic/nodes/<id>.mjs`；
   - `runAgenticDelivery` 只保留调度循环。
2. **A2 让流程图真正驱动执行**：绿地按 `validateWorkflowGraph(draft).layers` 的拓扑顺序调用处理器，和存量模式共用同一个调度循环。
   - **退路**：在绿地模式下把画布连线设为只读，并在界面上注明原因。
   - 两条路只能选一条，不允许“能连线但不生效”。
3. **A3 拆分 `delivery/service.mjs`**：按“运行生命周期 / PRD 审批 / 预览 / 迭代”拆成 4 个文件，每个不超过 400 行。
4. **A4 集成**：按 F → B → C → D → E → 前端挂载 的顺序合并，每合一个跑一次全量回归，写入集成记录。
5. **A5 修复偶发失败**：`tests/agentic-delivery-http.test.mjs:1136` 报 `EBUSY ... taskflow.sqlite-shm`，原因是测试结束时 SQLite 句柄没关。
6. **A6 拆分 `coder.mjs` 并修自检假通过**：拆分 `coder.mjs` 与 `workflow-engine.mjs` 使其函数 ≤ 150 行；无单元测试时自检 `tests` 状态标为 `skipped`（`ok` 不再默认为 `true`），并在运行记录中如实体现。
7. **A7 对齐前后端契约并拆分前端超大文件**：
   - 对齐 `lib/core/contracts.mjs` 与 `frontend/studio/contracts.ts`，保证导出枚举与字段一致，并补充一致性测试；
   - 拆分 `TaskDagView.tsx`（1948 行，至少拆出甘特图、节点卡片、布局计算）和 `studio.css`（3127 行，按页面区域拆成多个 CSS 文件再导入）。

**不许做**：在 A1 的 PR 里改任何测试断言；改 B–E 模块的内部逻辑。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| A-1 | A1 前后现有测试**一行未改**也全部通过 | PR 的 diff 里 `tests/` 没有改动，CI 绿灯 |
| A-2 | `lib/agentic/` 下没有超过 150 行的函数 | `npm run lint` 对这些文件 0 条警告 |
| A-3 | `runAgenticDelivery` ≤ 120 行；没有任何函数的参数超过 8 个（合并成一个 options 对象时要写 JSDoc） | lint 报告 |
| A-4 | 选主方案：新测试中把 design_review 改成依赖 spec，断言执行顺序随之变化 | 测试通过 |
| A-4′ | 选退路：在绿地模式下修改连线，接口返回 422，界面显示只读和原因 | 测试和截图 |
| A-5 | `rg "typeof agenticDelivery\." lib` 无结果 | 命令输出 |
| A-6 | 偶发失败修好：该测试文件连续运行 5 次全部通过 | 运行输出 |
| A-7 | 集成记录完整：每次合并都有提交号、回归结果和冲突处理 | `docs/team/integration-log.md` |
| A-8 | 无单元测试时 `coder.mjs` 自检返回 `tests.skipped: true` 且不记作单测通过 | 单元测试 |
| A-9 | 前后端契约一致性测试通过；`TaskDagView.tsx` 与 `studio.css` 拆分后单文件 ≤ 800 行且 `npm run ui:build` 通过 | 测试与构建日志 |

**团队交付物**
- `docs/team/integration-plan.md`：采用哪种集成策略（自底向上还是三明治），以及原因；
- `docs/team/integration-test-report.md`：**针对 Taskflow 本身**，按“集成 → 集成测试 → 修正 → 回归”的过程写。这是第 10 讲的作业。

---

### B｜代码审查子系统

**背景问题**
- 审查提示词禁止评论代码风格，三个审查席里没有负责规范的；
- 模型不返回清单时，代码会自动生成全部 pass、备注写“已逐项核验”的伪造清单（[review.mjs L64-L108](../../lib/agentic/acceptance/review.mjs#L64-L108)）；
- 问题没有绑定行号证据，每轮审查全部源码而不是本次改动；
- 下一轮没再报同一问题就算“确认关闭”（[L188-L198](../../lib/agentic/acceptance/review.mjs#L188-L198)）；
- 第 7 讲的评审度量只做了缺陷密度；
- 原来那个带行号证据的审查模块，在 `26accda` 中被删除了。

**任务**
1. **B1 删除伪造兜底**：模型没给清单时，清单状态标为 `not_provided`，界面显示“审查席未提供清单”，本次审查判为不完整。
2. **B2 恢复行号证据**：用 `git show 26accda^:lib/project-review-model.mjs` 和 `git show 26accda^:lib/planned-review-issues.mjs` 取回原实现，适配到 `lib/agentic/review/evidence.mjs`。
   - 每个阻塞问题必须带 `{ path, startLine, endLine, quote }`；
   - 平台校验文件存在、行号范围有效、引文和源码一致；
   - 校验不过的问题降级为“未核实”，不计入阻塞，也不计入缺陷数。
3. **B3 按本次改动审查**：第 2 轮及以后的审查，输入改为“本轮 diff + 被改函数的完整上下文 + 上轮仍开放的问题”，并在报告里写明审查范围。
4. **B4 新增“代码规范与可维护性”审查席**：
   - 平台用 ESLint 检查**生成的代码**（命名、函数长度、复杂度、空 catch、未使用变量），结果交给这个席位；
   - 去掉提示词中的 “Do NOT invent minor style nitpicks”，意见改为 阻塞 / 主要 / 次要 / 细节 四级，细节不阻塞。
5. **B5 可持续更新的审查清单**：
   - 仓库内放种子清单 `lib/agentic/review/checklist-seed.json`；
   - 运行数据放 `data/checklists.json`（不入库）；
   - bug 关闭后，按根因给对应清单条目的命中次数加一，或新增候选条目；
   - **编码 Agent 提交前必须对照清单逐条自查，并输出自查结果**（第 7 讲老师强调的点）。
6. **B6 第 7 讲的评审度量**：
   - Ereview = Ep + Ea + Er，用 Agent 耗时代替人时，并在报告中注明；
   - Errmajor / Errminor 按“修复所需的返工轮次或改动行数”划分；
   - 记录跨运行的缺陷密度基线，明显偏低时提示“审查可能不够彻底”。
7. **B7 Bug 关闭必须验证**：对应测试在新提交上通过，**并且**新一轮审查没有再报，才能标为 `closed`；只满足后一条时标为 `resolved_unverified`。

**不许做**：改 `acceptance.mjs` 中生成测试的逻辑；为了让测试通过而放宽证据校验。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| B-1 | `rg "已逐项核验\|已审计 http\|已核对" lib` 无结果 | 命令输出 |
| B-2 | 模型返回空清单 → 审查判为不完整 | 测试 |
| B-3 | 阻塞问题的行号越界或引文不符 → 降级为“未核实”，不计入缺陷密度 | 测试 |
| B-4 | 第 2 轮审查的输入只包含 diff 和上下文，明显小于全量源码 | 测试 |
| B-5 | 生成代码中有一个 300 行的函数时，规范审查席报出“主要”级问题 | 固定样本测试 |
| B-6 | bug 关闭后清单命中次数增加；编码提示词中带有清单自查要求 | 测试，加提示词快照 |
| B-7 | 审查报告中有 Ep / Ea / Er / Ereview、Errmajor / Errminor、缺陷密度和历史基线对比 | 报告样例 |
| B-8 | 测试未通过时，bug 状态只能到 `resolved_unverified` | 测试 |

**团队交付物**（第 3 讲的作业）
- `docs/team/coding-standard.md`：团队编码规范，每条写明对应哪条 ESLint 规则；
- `docs/team/code-review-plan.md`：审查范围、评审轮转关系、意见分级、记录方式；
- `docs/team/review-checklist.md`：团队自己评审用的清单，注明版本，规范或流程变化时更新。

---

### C｜需求工程与设计评审

**背景问题**
- 模型漏写 NABCD、Persona、Scenario、NFR 时，代码用硬编码套话补齐（[meeting.mjs L140-L153](../../lib/agentic/meeting.mjs#L140-L153)），正好是老师警告的“模板变填表”；
- 设计评审 DR-02/04/05/06 写死为 pass（[design-review.mjs L43-L76](../../lib/agentic/design-review.mjs#L43-L76)）；
- 会议由主持人一人拍板；PRD 人工确认默认关闭；生成的测试计划没有人审。

**任务**
1. **C1 删除套话兜底**：缺失字段标为 `missing`，PRD 中显示“⚠ 未提供”，并汇总到新增的 **Open Issues** 章节。
2. **C2 设计评审只做真实检查**：
   - DR-02 检查数据模型和计划中的表、字段是否对得上；
   - DR-04 检查规格中是否有窄屏交互流程；
   - DR-05 用写路径净化的结果作为证据；
   - DR-06 在设计阶段无法验证，标为 `deferred`，转到代码审查阶段。
   
   不允许再有不依赖输入就直接得出 pass 的条目。模型解析失败时，本次评审判为不完整。
3. **C3 共识决策**：主持人收敛后，三个席位对每条范围内需求投 同意 / 有保留 / 反对，反对的条目进入 Open Issues，会议纪要中记录投票结果。
4. **C4 NFR 进入验证**：每条 NFR 转成可测条款（例如“P95 < 300ms”“390px 宽度下无横向溢出”），交给 E 的测试矩阵，并在 RTM 中占一行。
5. **C5 测试计划评审**：测试计划生成后由测试席位审一轮，检查每条需求是否都有正向、负向和边界用例。
6. **C6 PRD 人工确认**：标准模板下默认开启；用户关闭时界面要显示警告。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| C-1 | `rg "相比零散文档\|基于本地 Node.js 原生 HTTP 服务" lib/agentic/meeting.mjs` 无结果 | 命令输出 |
| C-2 | 模型漏掉 nabcd → PRD 显示“未提供”，Open Issues 中有对应条目 | 测试 |
| C-3 | `rg "status: 'pass'" lib/agentic/design-review.mjs` 无结果 | 命令输出加测试 |
| C-4 | 规格中没有数据模型但需求要求持久化 → DR-02 为 fail | 测试 |
| C-5 | 会议纪要中有逐条投票表；有反对票的条目出现在 Open Issues | 测试加样例 |
| C-6 | 每条 NFR 在测试矩阵和 RTM 中都有对应行 | 与 E 联调的测试 |
| C-7 | 设计评审报告中有“测试计划评审”一节 | 报告样例 |

**团队交付物**
- `docs/team/product-brief.md`：**Taskflow 自己的** NABCD、2–3 个 Persona、典型使用场景、电梯演讲、竞品对比；
- 一次真实的用户调查：至少访谈 3 位同学或助教，记录日期和问题。

> [!WARNING]
> 访谈内容必须真实，不能让 AI 编。

---

### D｜估算、进度与风险

**背景问题**
- 规划提示词写死了“1 → 2~3 → 1”的菱形结构（[prompts/planning.mjs L12-L16](../../lib/agentic/prompts/planning.mjs#L12-L16)），关键路径几乎固定；
- 估算的“人工小时”来自 LLM，和 Agent 实际的耗时无法比较；
- 故事点是从工时换算出来的（`schedule.mjs` 的 `nearestStoryPoints`），和课件说法相反；
- 风险表只生成一次，之后从不重新评估。

**任务**
1. **D1 估算单位改为可实际度量的量**：估“模型调用次数 / 编码轮次 / 改动行数”的三点值。“人工等价工时”如果保留，只作为附加参考列。
2. **D2 Wideband Delphi**：三个席位独立估算 → 显示差异 → 差异超过阈值的任务再估一轮（最多 2 轮）→ 取收敛结果，记录每一轮的数值。删掉“工时换算故事点”的逻辑。
3. **D3 WBS 由需求决定**：删掉写死的菱形模板，改为按“产品 → 特性 → 模块”分解。加结构校验：无环、每条需求至少被一个任务覆盖、单个任务不超过 3 个文件。
4. **D4 估算与实际对比**（第 2 讲老师讲了三遍）：
   - 逐任务算偏差率、平均绝对偏差和标准差，写进 PSP 报告；
   - 跨运行累积，用来校正下一次估算，形成 PIP 闭环。
5. **D5 风险持续管理**：新建 `lib/agentic/risk.mjs`。
   - 在 planning、每一轮返工、review 之后重新评估；
   - 概率随实际情况变化（例如返工超过 2 轮，就上调“需求理解偏差”的概率）；
   - 状态在 识别 → 监控 → 发生 → 关闭 之间流转；
   - 分类改用课件的 7 类；删掉“缺失时补 3 条默认风险”的逻辑。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| D-1 | `rg "Layer 0 \(1 task\)" lib` 无结果 | 命令输出 |
| D-2 | 长链型需求生成的 DAG 深度 ≥ 4；宽并行型需求同层任务 ≥ 4 | 两组固定样本测试 |
| D-3 | 三席估算差异大时触发第 2 轮，两轮数据都有记录 | 测试 |
| D-4 | `nearestStoryPoints` 被删除，或不再由工时推导 | 代码检查 |
| D-5 | PSP 报告中有逐任务“估算 / 实际 / 偏差%”、平均绝对偏差、标准差和历史对比 | 报告样例 |
| D-6 | 返工 3 轮后，指定风险的概率上调、RE 重算、排序变化 | 测试 |
| D-7 | 一次运行中风险登记册至少有 3 个时间点的快照 | 运行产物 |

**团队交付物**
- `docs/team/wbs-estimate.md`：本次冲刺的 WBS 与每项任务的估算（可以在群里让大家各报一个数再取中位数，并记录下来）；
- `docs/team/schedule.md`：甘特图（可用 mermaid），完成后填上实际完成情况，并计算偏差；
- `docs/team/risk-register.md`：第一条写 bus factor（关键人员只有一个），每次集成后复评一次并写明日期，最后写风险复盘。

---

### E｜测试、验收与度量报告

**背景问题**
- RTM 中，PRD 对不上时用第一条顶替，源码对不上时随便挂 3 个文件，每条需求的状态由全局测试结果决定（[reports.mjs L53-L81](../../lib/agentic/reports.mjs#L53-L81)）；
- 浏览器测试被跳过也算 E2E 通过；没有自检数据时显示“编码自检已通过”；
- PIP 是固定模板句（[reports.mjs L352-L374](../../lib/agentic/reports.mjs#L352-L374)）；没有缺陷放大统计；
- `lib/agentic/llm.mjs`、MCP（660 行）与 Factory（412 行）目前 0 单元测试。

**任务**
1. **E1 需求和测试一一对应**：生成的测试用例名带需求编号（例如 `[REQ-003]`），runner 统计每条需求的通过和失败情况。RTM 状态逐条判定：
   - 有对应测试且全部通过 → `verified`；
   - 没有对应测试 → `untested`；
   - 有失败 → `failed`。
2. **E2 删除所有兜底**：
   - PRD 找不到对应条目时显示“—”；
   - 源码对不上时为空，标为 `unlinked`；
   - 浏览器测试跳过时，E2E 层状态为 `skipped`，**不计入通过**；
   - 没有自检数据时显示“无数据”。
3. **E3 测试矩阵升级**：在“需求 × 场景”之外，增加一张“环境矩阵”（视口 × 数据状态 × 登录角色），用简单的贪心 Pairwise 削减组合数，并在报告中写明削减前后的数量。
4. **E4 缺陷放大统计**（第 7 讲）：汇总各阶段（需求会议、设计评审、编码自检、接口测试、E2E、代码审查）发现的问题数，以及问题源头所在的阶段（来自 B 的根因字段），生成缺陷放大表和各阶段检出效率。
5. **E5 Exit Criteria 结构化**：例如“所有 P0 需求为 verified、阻塞问题为 0、E2E 不允许跳过”，不再用正则匹配关键词来判定。
6. **E6 区分 Error 和 Defect**：交付前发现的问题叫 Error，交付后（迭代时发现上一版的问题）叫 Defect，报告中分开统计。
7. **E7 删除 PIP 固定模板句**：删掉 `reports.mjs` L352-L374 中写死的 5 条 `if` 结论句（例如“前置需求会议、设计评审与测试左移使本次实现一次性通过”）；PIP 只输出**有数据支撑的客观事实与行动项**（实际返工轮次、最高频根因、D4 的估算偏差趋势），不写没有对照组的因果断言。
8. **E8 补齐核心未测模块单测**：为 `lib/agentic/llm.mjs`（请求构造、用量统计、`unknownUsageCalls` 不补零、凭据脱敏）、`lib/integrations/mcp-store.mjs` / `mcp-client.mjs`、`lib/integrations/factory-workbench.mjs` 补充单元测试（外部进程和网络使用 mock）。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| E-1 | `rg "slice\(0, 3\)\|prdItems\[0\]\|编码自检已通过" lib/agentic/reports.mjs` 无结果 | 命令输出 |
| E-2 | 浏览器测试跳过 → E2E 层为 `skipped`，准出条件不满足 | 测试 |
| E-3 | REQ-002 没有带编号的测试 → RTM 中该行为 `untested`，覆盖率相应下降 | 测试 |
| E-4 | 3 个因素各 3 个取值时，组合从 27 个降到 9–10 个，且覆盖所有两两组合 | 测试 |
| E-5 | 报告中有缺陷放大表和各阶段检出效率 | 报告样例 |
| E-6 | 准出判定代码中没有正则匹配关键词 | 代码检查加测试 |
| E-7 | `rg "前置需求会议、设计评审与测试左移使本次实现一次性通过" lib/agentic/reports.mjs` 无结果；PIP 只输出基于真实指标的条目 | 命令输出与报告样例 |
| E-8 | 新增针对 `llm.mjs`、MCP 与 Factory 模块的单元测试文件并全部通过 | `npm test` 输出 |

**团队交付物**（针对 **Taskflow 本身**）
- `docs/team/integration-test-plan.md`：测试范围、环境、测试矩阵、准出条件；
- 全部合并后，把发现的平台 bug 登记为 GitHub Issue（写明现象、位置和严重级别），修复并回归后关闭。

---

### F｜工程化、质量门禁与文档治理

**背景问题**
- CI 只在 PR 时跑类型检查和构建，设了 `continue-on-error`，不跑测试，也不拦截合并；
- 没有 ESLint 和 Prettier；后端 `.mjs` 没有类型检查；
- 本地有 207 个分支、294 个工作树，0 个 tag；
- AGENTS.md 描述的是已经删除的旧系统；STATUS 有 240KB；PROTOTYPE_DESIGN 中的代码路径全部失效；
- 部分文档存在名不副实的宣传：存储实为“JSON 主存储 + SQLite 镜像”、密钥文件 `agent-settings.key` 与密文同目录、三席默认共用同一模型角色；
- 死代码残留：Codex 界面已删但代码仍有 55 处引用，`store.mjs` 残留 `getPersistedSimulations`，`examples/quality-benchmarks/` 无任何代码引用。

**任务**
1. **F1 CI 门禁**（最先做）：
   - push 到 main 以及所有 PR 都跑 `npm ci → npm run check → npm run lint → npm test`，删掉 `continue-on-error`；
   - 在 CI 日志中列出跳过的测试；
   - 开启分支保护：CI 必须通过、至少 1 人 Approve、禁止合并自己的 PR；
   - AI 评审机器人保留，但只作参考。
2. **F2 ESLint 与 Prettier**：
   - 规则和 B 的编码规范一一对应（`max-lines-per-function`、`complexity`、`no-empty`、`no-unused-vars`、命名规则等）；
   - 老代码采用“只降不升”：以当前警告数为基线，CI 中警告数不得增加，被改动过的文件必须清零。
3. **F3 后端类型检查**：新增 `tsconfig.server.json` 并开启 `checkJs`。从 `lib/core`、`lib/server` 开始，被改动的文件加 `// @ts-check` 和 JSDoc。`npm run check` 同时检查前端和后端。
4. **F4 仓库卫生**：清理废弃的分支和工作树，**删除前先导出清单**到 `docs/team/branch-archive.md`，有价值的分支打 tag 保留；添加 `.github/CODEOWNERS` 和 PR 模板。
5. **F5 版本发布**：采用语义化版本。A1 合入后打 `v0.3.0`，最终打 `v1.0.0`；同时维护 `CHANGELOG.md`。
6. **F6 文档治理（诚实口径与范围说明）**：
   - 按真实现状重写 AGENTS.md；
   - STATUS 的历史部分移到 `docs/archive/`，新 STATUS 不超过 200 行；
   - 写 `scripts/check-doc-links.mjs` 检查失效路径，并接入 CI；
   - README / API / STATUS 统一降级名不副实的表述，并在“已知边界与范围外说明”中如实写清：
     - 交付能力定位为“零依赖 Node 小型 Web 应用的自动交付”；
     - 存储为“本地 JSON 主存储 + SQLite WAL 索引/台账镜像”（不称纯事务持久层）；
     - 密钥为“本机同目录对称加密，用于避免明文存储，不等同于系统密钥库保护”；
     - 三席会议/审查为“多角色提示词并发调用（支持按角色绑定模型，默认复用角色配置）”；
     - 说明单机本地控制器限制、12 项沙盒测试在无沙盒环境跳过的条件，以及刻意不在本项目范围内的课件概念（SDR、结对编程、走查、FS 以外的依赖类型、压力/负载测试、Scrum 燃尽图）及取舍理由。
7. **F7 贡献统计**：写 `scripts/contrib-report.mjs`，统计冲刺期间每人的提交数、改动行数、PR 数和评审数。
8. **F8 清理死代码与未引用资产**：
   - 清理界面已删但代码残留的 Codex 引用（55 处），或明确归档并移除死引用；
   - 删除 `lib/core/store.mjs` 中已废弃的 `getPersistedSimulations` 等无调用方法；
   - 清理或归档没有任何代码引用的 `examples/quality-benchmarks/`。

**验收条件**
| # | 检查 | 怎么证明 |
|---|---|---|
| F-1 | 测试失败的 PR 无法合并 | 截图 |
| F-2 | 新增 200 行函数的 PR，lint 失败 | 截图 |
| F-3 | 作者无法合并自己的 PR | 分支保护设置截图 |
| F-4 | `npm run check` 包含后端类型检查，`lib/core` 和 `lib/server` 通过 | CI 日志 |
| F-5 | `node scripts/check-doc-links.mjs` 显示 0 个失效路径 | CI 日志 |
| F-6 | `git tag` 中有 `v0.3.0`、`v1.0.0`，CHANGELOG 与之对应 | 命令输出 |
| F-7 | 本地分支 ≤ 20 个，且有分支归档清单 | 命令输出加文档 |
| F-8 | 新 AGENTS.md 和 STATUS 中写的每项能力都能在代码中找到对应 | 用第四节提示词核对，结果贴进 PR |
| F-9 | README/STATUS 不再出现夸大表述，并包含“已知边界与范围外说明”章节 | 文档检查 |
| F-10 | `rg "getPersistedSimulations" lib` 无结果；Codex 死引用清零；`examples/quality-benchmarks/` 已清理或归档 | 命令输出 |

**团队交付物**
- `docs/team/team-process.md`：团队模式（如实写：前期是单人主导，冲刺期改为按模块分工加交叉评审）、角色、决策方式；
- `docs/team/release-notes.md`；
- 冲刺结束时，用 F7 的脚本生成贡献统计。

---

## 四、用 AI 自查有没有达标（给组员用）

不需要自己读代码。按下面三步做，把结果贴进 PR。

### 第 1 步：把这段发给你的 AI（Coding Agent）

```text
我负责 docs/team/team_division_plan.md 里的模块【填代号，如 B】。
请你严格按照该模块“任务”和“验收条件”两张表，逐条核对当前分支是否达标：

1. 对每一条验收条件：实际运行对应的命令或测试（不要只读代码就下结论），
   给出【条件编号 | 运行的命令/测试名 | 实际输出摘要 | 达标/未达标】。
2. 检查我的改动里是否存在以下问题，逐项回答“有/无”，有的话给出文件和行号：
   - 数据缺失时用写死的默认值或固定文字伪装成通过/已核验
   - 测试被跳过或没有数据时，被算作通过
   - 随便挑数据充数（如 slice(0, 3)、?? items[0] 这类兜底）
   - 报告或界面中出现与实际计算无关的固定结论句
   - 空 catch 或吞掉异常后继续标记成功
   - 修改了不属于本模块独占文件清单的文件
   - 为了让测试通过而修改或删除了原有测试断言
3. 对我新增的每个测试：先在改动前的代码（main）上运行一次，确认它会失败；
   如果在旧代码上也通过，说明这个测试没有验证到东西，请指出。
4. 运行 npm run check、npm run lint、npm test，报告结果。
5. 最后用一段话说明：还有哪些条件未达标、原因是什么、需要我决定什么。
不要修改任何文件，只做检查和报告。
```

### 第 2 步：自己看三样东西（不用懂代码）

1. AI 给出的表格里，**每一行都有“实际运行的命令和输出”**。只写“已实现”而没有运行结果的行，视为未达标，让 AI 补跑。
2. 第 2 项的问题检查**全部为“无”**；有的话，先让 AI 修好，再从第 1 步重新检查。
3. 本地或 CI 上 `check / lint / test` 全部通过。

### 第 3 步：按模板提 PR

`.github/pull_request_template.md`（由 F 添加）：

```markdown
## 做了什么（一句话）
## 对应模块与验收条件
（粘贴第 1 步 AI 输出的核对表）
## 问题检查
（粘贴第 1 步第 2 项的“有/无”结果）
## 新测试在旧代码上会失败
- [ ] 已确认（粘贴失败输出摘要）
## check / lint / test
- [ ] 全部通过
## AI 使用声明
- 由 AI 生成的部分：
- 我核对过什么、怎么核对的：
## 未完成项与需要大家决定的事
```

### 评审人怎么审（同样借助 AI）

把 PR 链接或分支名发给自己的 AI：

```text
请评审分支【分支名】，它对应 docs/team/team_division_plan.md 中模块【代号】。
1. 在你本地重新运行该模块的验收条件，确认 PR 描述中的结果是否属实；
2. 按第 1 步中列出的问题清单检查一遍；
3. 把意见分成 [阻塞] / [主要] / [次要] 三级，每条给出文件和行号；
4. 最后给出结论：通过 / 修改后通过 / 打回，以及你大概花了多少分钟。
不要修改任何文件。
```

评审人把 AI 的结论整理后贴进 PR 评论，有 `[阻塞]` 的不能合并。

---

## 五、最终验收清单（全部完成后全组一起核对）

- [ ] main 上 CI 绿灯，`npm test` 0 失败（跳过项单独列出原因）
- [ ] 打了 `v1.0.0` tag，CHANGELOG 齐全
- [ ] 6 个模块的验收表全部达标，每个模块都有一份第四节第 1 步的 AI 核对表存档
- [ ] 所有伪造兜底项（设计评审写死 pass、审查清单兜底、RTM 兜底、NABCD 套话、跳过即通过）都已修掉
- [ ] `docs/team/` 下的文件齐全：编码规范、审查计划、审查清单、项目简报（含用户调查）、WBS 与估算、甘特图、风险登记册、集成计划、集成记录、集成测试计划、集成测试报告、团队过程说明、贡献统计
- [ ] 冲刺期间每人至少有 2 个已合并的 PR，且至少评审过 2 个别人的 PR（以 F7 脚本统计为准）
- [ ] 真实模型至少完整跑通 1 次，运行编号、耗时、调用次数和 ZIP 的 SHA-256 写进 STATUS
