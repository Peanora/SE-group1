# Taskflow 架构缺陷总账与分步改造验收清单

> [!IMPORTANT]
> **当前落地进展（2026-12-11，`feat/remediation-all`）**：本清单规划的 **Step 1 ～ Step 8（D-01 ～ D-09）及全部 Wave 0 ～ Wave 4A 诚实性/安全/测试左移/多 Dev 子工作流并发改造均已实现并通过全量离线门禁（300 项测试：288 通过 / 0 失败 / 12 环境跳过，改动文件 0 lint 警告）**；仅剩 **Step 1/5 的真实模型付费 `--live` 基准实测（Wave 4B）** 待用户明确授权后触发，以及按需立项的 Step 9。
>
> 以下保留原始架构缺陷总账与分步验收设计作为演进追溯记录（原基线 `100ca3b`）。

---

## 一、全局前置依赖与协作红线（哪些必须等队友先写完）

当前期末冲刺中 **F、A、B 已合入 `main`**，**C、D、E 尚未合入**（见 [integration-log.md](integration-log.md) 与 [team_division_plan.md](team_division_plan.md)）。

### 1.1 队友独占文件红线（在对应模块合入 `main` 前，严禁越界修改）

| 等待模块 | 当前状态 | 独占文件（合入前不要改） | 为什么必须等 / 影响范围 |
| --- | --- | --- | --- |
| **模块 C**（需求与设计评审） | 未提 PR | `lib/agentic/meeting.mjs`、`lib/agentic/design-review.mjs`、`lib/agentic/prompts/meeting.mjs`、`lib/agentic/prompts/design-review.mjs`、`lib/agentic/prompts/spec.mjs` | C 负责删掉会议套话兜底、设计评审 DR-02/04/05/06 写死 `pass`、补齐共识投票与 NFR 可测化；在 C 合入前，**设计评审的自动通过结论不可信**。 |
| **模块 D**（估算、进度与风险） | 仅提 D1（PR #30），D2–D5 待续 | `lib/agentic/schedule.mjs`、`lib/agentic/planning.mjs`、`lib/agentic/prompts/planning.mjs`、新建 `lib/agentic/risk.mjs` | D 负责删掉写死的菱形 WBS 模板（`Layer 0 (1 task)`）、去掉工时换算故事点、建立估实对比和动态风险登记册；多 Dev 并发调度依赖 D 的无环/合理 WBS 拆解。 |
| **模块 E**（测试、验收与度量报告） | 未提 PR | `lib/agentic/acceptance.mjs`、`lib/agentic/acceptance/runner.mjs`、`lib/agentic/acceptance/validation.mjs`、`lib/agentic/reports.mjs` | E 负责删掉 RTM 凑数、修掉“E2E 跳过仍算通过”、删掉 PIP 固定结论句、实现需求-测试编号一一对应；**拆验收黑盒与重写测试脚本分片生成会直接触碰 `acceptance.mjs`，必须等 E 合入后再改，避免大面积合并冲突**。 |
| **共享写入人文件** | 按 CODEOWNERS 规则 | `lib/core/contracts.mjs` & `frontend/studio/contracts.ts`（A 同步改，仅追加可选字段）；`package.json` / `docs/STATUS.md`（F 写入） | 任何一步若需加新契约字段，必须同步改两份契约并跑通契约一致性测试；非必要不新增 npm 依赖。 |

### 1.2 总体执行顺序图

```mermaid
flowchart TD
  S0["当前 main 基线 (100ca3b: F + A + B 已合入)"] --> S1["Step 1 [立即可做]: 多项目实测基准 + 消融评测脚本"]
  S1 --> S2["Step 2 [立即可做]: 变更迭代回归保护 + 执行期断点重试"]
  S2 --> S3["Step 3 [立即可做]: ProjectProfile 规模与预算配置化"]
  S3 --> S4["Step 4 [立即可做]: 编码侧上下文隔离 + 轻量 Repo Map"]
  S4 --> WAIT{"Step 5 [等待门禁]: C / D / E 全部合入 main"}
  WAIT --> S6["Step 6 [等 E 合入]: 拆验收黑盒 + 三级局部回退 + 测试分片生成"]
  S6 --> S7["Step 7 [等 C/D/E 合入]: 治报告洪水 (JSON 契约与旁路报告分离)"]
  S7 --> S8["Step 8 [等 D 合入]: 绿地接入多 Dev 并发 + 同层并发调度"]
  S8 --> S9["Step 9 [按需扩展]: 受控构建型 RuntimeAdapter"]
```

### 1.3 所有步骤通用的硬性纪律（每次给 Agent 都要带上）
1. **单步单分支**：从最新 `main` 开独立分支，不混做多步，业务改动尽量控制在单 PR 可评审范围内。
2. **绝不假通过**：遵循 [AGENTS.md](../../AGENTS.md)——数据缺失、未提供、环境跳过、未验证必须如实标注，绝不用默认值/兜底文案伪装成 `passed`。
3. **测试先红后绿**：每个新增测试必须先在改动前代码上跑一次确认失败，再在改动后通过；**禁止修改或删除已有测试断言来掩盖回归**。
4. **全门禁实跑贴证据**：每步完工必须实际执行并贴出摘要：
   - `npm run check`（前端 TS + 后端 `checkJs` + 语法 + 文档断链检查）
   - `npm run lint`（改动/新增文件 0 警告，不允许加 `eslint-disable`）
   - `npm test`（0 失败，如实记录环境跳过项）
   - 加上该步骤专属的验收命令与实测输出。
5. **真实模型调用授权**：涉及真实大模型 API 调用的评测步骤，必须先获得明确授权，并如实记录 runId、调用次数、`unknownUsageCalls`、耗时与原始产物路径。

---

## 二、完整缺陷与瓶颈总账（D-01 ～ D-10）

| 缺陷编号 | 缺陷 / 瓶颈名称 | 代码现状与位置 | 导致的真实问题 | 解决步骤 | 依赖状态 |
| --- | --- | --- | --- | --- | --- |
| **D-01** | **流程节点有效性缺少实证基准** | 仅有单次运行日志与报告，无多项目梯度基准和节点消融对比机制 | 无法量化证明设计评审、测试、代码审查到底拦截了多少真实缺陷、返工是否真收敛、额外 Token 成本是否划算 | Step 1（基线）+ Step 5（复跑） | 🟢 立即可做 |
| **D-02** | **变更/迭代流程是“全量拼接重跑”，缺少回归保护与影响范围** | [iteration.mjs](../../lib/agentic/delivery/iteration.mjs#L48-L68)、[context.mjs](../../lib/agentic/nodes/context.mjs#L141-L152) 仅把修改意见拼到需求末尾并塞入全量旧文件 | 二期小改动容易把一期已通过的功能改坏（无回归基线锁定），且编码器无变更边界、动辄重写大片无关文件 | Step 2 | 🟢 立即可做 |
| **D-03** | **断点恢复/单节点重试仅支持前置 4 节点** | [iteration.mjs](../../lib/agentic/delivery/iteration.mjs#L9-L27) 的 `clearSnapshotFromNode` 只认 `meeting / spec / planning / design_review` | 一旦进入 `coding / acceptance` 后某个节点失败或需调整，无法从执行期节点恢复，只能重烧前面全部节点 | Step 2 | 🟢 立即可做 |
| **D-04** | **验收黑盒与“单一回退”** | [delivery.mjs](../../lib/agentic/delivery.mjs#L27-L34) 把 `api_test / e2e_test / review` 全折叠成单一 `acceptance` 节点，失败即整轮重跑 `coding`（[delivery.mjs](../../lib/agentic/delivery.mjs#L74-L89)） | 无法独立开关/评测三个门禁；API 已挂仍跑完整个链路浪费 Token；小缺陷触发全局返工容易改坏其他模块 | Step 6 | 🔴 等 **E** 合入 |
| **D-05** | **项目规模、预算与运行时壳硬编码** | [project-files.mjs](../../lib/runtime/project-files.mjs#L6-L11) 写死 60 文件 / 128 KiB / 2 MiB；[context.mjs](../../lib/agentic/nodes/context.mjs#L11-L18) 写死 26 Turn / 80 Calls / 15 min；[stage-loop.mjs](../../lib/agentic/coder/stage-loop.mjs#L75) 写死 `src/app.mjs` | 一跑稍大项目立刻撞文件数/调用数上限，无法按项目复杂度分级调配资源，也无法平滑扩展其他运行时 | Step 3 | 🟢 立即可做 |
| **D-06** | **上下文爆炸（编码侧 + 测试生成侧）** | ① [coder.mjs](../../lib/agentic/coder.mjs#L291-L311) 同一长会话跨层滚雪球；② [acceptance.mjs](../../lib/agentic/acceptance.mjs#L76-L148) 把全量 `candidateFiles` 原文塞入 Prompt 且试图单次 `maxOutputTokens: 8192` 吐出全部 HTTP + 浏览器脚本 | 文件超过 20–30 个后编码器遗忘接口约定、轮次耗尽；测试脚本生成因长度截断反复触发降级或漏测 | Step 4（编码侧）+ Step 6（测试侧） | 🟢 编码侧可先做；🔴 测试侧等 **E** |
| **D-07** | **报告洪水与大上下文对象常驻内存** | 各节点持续产出长篇 Markdown 并向后传递；`DeliveryContext` 与快照对象直接存源码全文与完整日志 | 下游 Agent 被长篇自然语言稀释注意力、Token 剧增；大项目持久化 JSON 膨胀、内存压力升高 | Step 7 | 🔴 等 **C/D/E** 合入 |
| **D-08** | **绿地仍为单 Dev 串行 + 调度器同层未并发** | [coder.mjs](../../lib/agentic/coder.mjs#L291-L311) 同层任务打包给单个 Dev 串行写；[scheduler.mjs](../../lib/agentic/workflow/scheduler.mjs#L80-L86) 同层串行；[parallel-coder.mjs](../../lib/agentic/parallel-coder.mjs) 仅接在存量模式 | 大项目多模块只能排队写、耗时线性暴涨，且缺乏按 `writePaths` 物理隔离并发的能力 | Step 8 | 🔴 等 **D** 合入 + Step 4/6/7 就位 |
| **D-09** | **C / D / E 旧版假通过与写死兜底尚未清零** | `meeting.mjs` 套话、`design-review.mjs` 写死 pass、`planning.mjs` 写死菱形 WBS、`reports.mjs` RTM 凑数与 PIP 固定句 | 冲刺遗留的旧缺陷未消前，汇总报告的覆盖率、设计评审通过率、估算偏差均不真实 | Step 5（由 C/D/E 完成并合入） | 🔴 等待队友 **C/D/E** |
| **D-10** | **技术栈仅限零依赖原生 Node** | [web-delivery.mjs](../../lib/runtime/web-delivery.mjs#L28-L31) 写死零外部依赖与单机原生启动壳 | 未来面对复杂前端交互或常见工程栈时手写原生 JS 过重（但过早放开会引入依赖安全与沙盒不稳定） | Step 9（可选后期） | ⚪ 待中型零依赖跑稳后按需做 |

---

## 三、分步改造与硬性验收卡（Step 1 ～ Step 9）

> [!TIP]
> **怎么让 Agent 跑**：每次只挑 **1 个 Step**，把“通用纪律（1.3 节）”+ 该 Step 的完整内容直接发给 Agent。Agent 完工后，按该 Step 的**验收条件表**逐条核对真实命令输出，全过再进下一步。

---

### Step 1：搭建多项目梯度实测基准与节点消融评测框架
- **依赖状态**：🟢 **立即可做**（零冲突）
- **解决缺陷**：`D-01`
- **允许修改/新增范围**：
  - 新增 `examples/eval-benchmarks/`（3 份梯度需求夹具：`01-light-crud`、`02-stateful-workflow` 含二期变更意见、`03-medium-multi-entity` 中型多实体应用）
  - 新增 `scripts/eval-pipeline.mjs`（支持 `--dry-run` / mock 跑通与 `--live` 真实模型跑通，支持消融开关配置：全开 / 关 `design_review` / 关 `review` / 关 `e2e_test`）
  - 新增 `tests/eval-pipeline.test.mjs`
- **禁止触碰**：`lib/agentic/` 下所有业务代码（尤其 C/D/E 独占文件）、`package.json`
- **改造要求**：
  1. 3 个靶子需求必须有清晰的功能点编号（`REQ-001`..）、边界条件和明确规模梯度；其中 `02` 必须附带独立的二期增量变更需求文本，用于后续测试变更流程。
  2. `scripts/eval-pipeline.mjs` 每次运行输出结构化 JSON + Markdown 对比表到临时目录或指定输出路径（不写入仓库受控目录，符合 `AGENTS.md` 不提交运行输出原则），强制记录以下客观指标：
     - `runId`、消融配置、最终状态（`succeeded / failed`）、失败阶段
     - 总耗时、总模型调用次数、各节点调用次数与耗时、`unknownUsageCalls`（缺失不得补 0）
     - 编码轮次（`attempts`）、单测/HTTP/E2E 实际通过/失败/跳过数（跳过不得算通过）
     - B 模块审查拦截的真实核实阻塞缺陷数、降级未核实数、返工后是否收敛、是否触发 `stalled`
  3. 明确区分 **mock 验证** 与 **真实模型实测**；`--live` 必须显式传入 `--confirm-model-usage` 才会发真实请求。
- **不许做**：不得写死因果结论句（如“开启评审显著提升质量”）；不得自动提交生成日志到 git；不得在测试中偷偷发真实外部模型请求。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S1-1** | 3 个梯度靶子需求规范齐全且含二期变更输入 | `node scripts/eval-pipeline.mjs --list` | 列出 3 个基准项目、需求条目数、预期规模档位及变更剧本 |
| **S1-2** | 消融对比引擎在离线 mock 下跑通 4 组配置并产出完整指标表 | `node --test tests/eval-pipeline.test.mjs` | 断言 4 组配置均正确传参、跳过项不计入通过、未知用量保持 `unknown` 不补 0 |
| **S1-3** | 未传 `--confirm-model-usage` 时 `--live` 拒绝执行 | `node scripts/eval-pipeline.mjs --live --case 01-light-crud` | 进程非 0 退出并给出明确授权提示，0 次外部请求 |
| **S1-4** | 全量仓库门禁通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |
| **S1-5** | （人工触发，获得授权后）真实模型跑通至少 1 组轻量 + 1 组中型基线 | `node scripts/eval-pipeline.mjs --live --confirm-model-usage ...` | 产出真实基线报告（留作后续每一步的改前对照组） |

---

### Step 2：升级变更/迭代流程（回归基线锁定 + 变更影响分析 + 执行期断点重试）
- **依赖状态**：🟢 **立即可做**（属于 A 范围，不碰 C/D/E 独占文件）
- **解决缺陷**：`D-02`、`D-03`
- **允许修改/新增范围**：
  - `lib/agentic/delivery/iteration.mjs`、`lib/agentic/delivery/lifecycle-runner.mjs`
  - `lib/agentic/nodes/context.mjs`、`lib/agentic/nodes/coding.mjs`、`lib/agentic/nodes/index.mjs`、`lib/agentic/delivery.mjs`
  - 新增 `lib/agentic/nodes/change-impact.mjs`
  - 若需新增状态/契约可选字段，同步修改 `lib/core/contracts.mjs` & `frontend/studio/contracts.ts`
  - 新增 `tests/iteration-regression-and-resume.test.mjs`
- **禁止触碰**：C/D/E 独占文件（`meeting.mjs`、`design-review.mjs`、`planning.mjs`、`schedule.mjs`、`acceptance.mjs`、`reports.mjs`）
- **改造要求**：
  1. **旧测试回归基线锁定**：发起二次迭代（`iterate`）时，自动从上一版交付归档中提取已通过的单元测试与验收脚本（若存在，不存在则标 `not_provided`），作为只读回归基线传入上下文。编码自检与迭代验证时必须同时运行旧回归基线；除非变更计划明确声明某旧用例因需求变更需更新，否则旧回归失败即判变更引入退化（回归拦截）。
  2. **轻量 `change_impact` 节点（仅迭代模式激活）**：在 `coding` 前执行，输入上一版文件列表 + 变更意见，输出紧凑结构化变更范围：`{ affectedFiles, newFiles, untouchedFilesNote, modifiedRequirements, updatedRegressionExpectations }`，传递给 `coding` 约束修改范围，防止小改大重写。
  3. **执行期检查点与单节点重试**：扩展 [iteration.mjs](../../lib/agentic/delivery/iteration.mjs#L9-L27) 的检查点快照与 `clearSnapshotFromNode`，使其支持从 `coding` 及后续执行节点断点恢复或携带反馈单节点重试，而不必重跑 `meeting / spec / planning / design_review`。
- **不许做**：不得破坏现有非迭代（首次绿地）路径的行为与任何既有测试断言；上一版没有测试文件时不得伪造回归通过。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S2-1** | 迭代时自动挂载旧测试回归基线；破坏一期功能时被明确拦下 | `node --test tests/iteration-regression-and-resume.test.mjs` | 模拟二期改坏一期接口，测试断言迭代失败并标记回归破坏；先在改动前代码验证会失败 |
| **S2-2** | 迭代模式下 `change_impact` 节点执行并落盘结构化影响清单；首次绿地模式自动跳过 | 同上单元测试 | 首次绿地不触发多余调用；迭代模式生成含 `affectedFiles` 的契约并传给 `coding` |
| **S2-3** | 从 `coding` 节点触发 `retryStageNode` 时，不重跑前置 4 节点且保留前置产物 | 同上单元测试 | 断言前置节点调用次数为 0，新产物正确覆盖执行期快照 |
| **S2-4** | 全量仓库门禁与契约一致性通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 3：抽象 `ProjectProfile` 配置化规模上限与动态预算
- **依赖状态**：🟢 **立即可做**（不碰 C/D/E 独占文件）
- **解决缺陷**：`D-05`
- **允许修改/新增范围**：
  - 新增 `lib/runtime/project-profile.mjs`
  - `lib/runtime/project-files.mjs`、`lib/runtime/web-delivery.mjs`
  - `lib/agentic/nodes/context.mjs`、`lib/agentic/coder.mjs`、`lib/agentic/coder/stage-loop.mjs`
  - 如暴露可选配置字段，同步更新 `lib/core/contracts.mjs` & `frontend/studio/contracts.ts`
  - 新增 `tests/project-profile.test.mjs`
- **禁止触碰**：C/D/E 独占文件；不得放松任何安全边界（路径穿越、符号链接、凭据字面量检查、Windows MXC 沙盒隔离必须保持原强度）
- **改造要求**：
  1. 定义 `ProjectProfile` 注册表，首批提供 2 个受控档位（默认保持向后兼容）：
     - `small-zero-dep`（默认档）：保持现有严格边界（60 文件 / 128 KiB / 2 MiB / 26 Turn / 80 Calls / 15 min），确保零破坏；
     - `medium-modular`（中型多模块零依赖档）：放宽至可配置上限（如 160 文件 / 256 KiB / 6 MiB，允许合理的子目录组织如 `src/modules/`、`public/components/`），并支持按 `taskPlan.tasks.length` 动态计算 `maxCoderTurnsPerAttempt`、`maxTotalCalls`、`timeoutMs`（设硬顶防无限烧钱）。
  2. 将 [project-files.mjs](../../lib/runtime/project-files.mjs#L9-L11) 中的写死常量和 [stage-loop.mjs](../../lib/agentic/coder/stage-loop.mjs#L75) 中的入口校验抽成读取当前 `profile`，不改默认调用方签名。
  3. 保持安全校验全量生效：无论哪个档位，路径规范化、禁止目录逃逸、禁用符号链接/硬链接、凭据扫描均不可关闭。
- **不许做**：本步**不要**开放 `npm install` 或任意外部依赖；不得取消预算硬顶。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S3-1** | 默认档位（未传 profile）与旧上限行为 100% 一致（61 文件被拒） | `node --test tests/project-profile.test.mjs` | 默认 61 文件抛错；`medium-modular` 下 80 文件合法通过 |
| **S3-2** | 安全边界在中型档位下依然 fail-closed | 同上测试 | 路径穿越（`../`）、超硬顶体积、保留目录（`.git` / `node_modules`）均被拒绝 |
| **S3-3** | 动态预算随任务数缩放且受硬顶约束 | 同上测试 | 任务数为 4 vs 12 时计算出的调用预算合理递增，且不超过 profile 最大硬顶 |
| **S3-4** | 全量仓库门禁通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 4：治“上下文爆炸（编码侧）”——子任务独立上下文 + 轻量 Repo Map + 按需检索
- **依赖状态**：🟢 **立即可做**（属于 A 范围 `coder/`，不碰 C/D/E 独占文件）
- **解决缺陷**：`D-06`（编码侧）
- **允许修改/新增范围**：
  - 新增 `lib/agentic/coder/repo-map.mjs`（纯静态/AST 解析文件树、导出符号、HTTP 路由、SQL 表名，生成紧凑文本摘要）
  - `lib/agentic/coder.mjs`、`lib/agentic/coder/stage-loop.mjs`、`lib/agentic/coder/tool-handlers.mjs`、`lib/agentic/coder/workspace.mjs`、`lib/agentic/prompts/coder.mjs`
  - 新增 `tests/coder-context-isolation.test.mjs`
- **禁止触碰**：C/D/E 独占文件
- **改造要求**：
  1. **轻量 Repo Map 生成器**：扫描工作区生成极简结构摘要（文件路径 + 行数 + 导出的函数/类 + 注册的 API 路径 + SQLite 表定义），总长度设严格字符上限（如 ≤ 4000 字符），避免塞入源码全文。
  2. **补齐绿地编码器按需检索工具**：参考 [brownfield.mjs](../../lib/agentic/brownfield.mjs#L16-L88)，确保绿地编码工具集具备 `grep_search` 和按行范围读取 `read_file(path, startLine, endLine)`，不再要求每次读整文件。
  3. **按层/按任务重置对话历史**：在 `runLayeredCoding` 切换 Layer 时（以及中型项目的子任务切换时），**不再把上一层的全部 tool call 历史一路滚雪球带进下一层**，而是开启干净对话窗口，仅注入：`冻结接口契约 + 最新 Repo Map + 当前层任务与 writePaths + 上一层提交摘要`。
  4. **单层即时自检门禁**：每层完成后先跑语法 + 本层相关单测 + 契约检查，通过后再 commit 进入下一层；某层失败先在本层局部重试（受局部 turn 预算限制），不拖到最后才爆。
- **不许做**：不得引入外部向量数据库或重型索引依赖（用仓库已有的 `acorn` 或轻量静态解析即可）；不得削弱 B 模块接入的 `checklistSelfCheck` 强制自检校验。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S4-1** | 40 个文件的模拟工作区生成 Repo Map，体积显著小于源码全文且包含关键导出/路由/表名 | `node --test tests/coder-context-isolation.test.mjs` | Repo Map 字符数 ≤ 预算上限（且 < 源码总长的 15%），关键路由与导出符号命中率 100% |
| **S4-2** | 切换 Layer 2 时，发给 LLM 的 `messages` 不包含 Layer 1 的冗长工具调用历史 | 同上测试（捕获 mock LLM 收到的 messages） | 断言 Layer 2 首轮输入仅含系统提示 + 契约 + Repo Map + 当前层指令，token/字符数明显低于滚雪球模式 |
| **S4-3** | `grep_search` 与行号区间 `read_file` 严格限制在工作区内且防越界 | 同上测试 | 正常检索返回精确行号；尝试逃出工作区直接报错拒绝 |
| **S4-4** | B 模块编码自检门禁（`checklistSelfCheck`）与全量测试全部保持通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 5：等待与合入 C / D / E 冲刺成果 + 复跑真实基线（🔴 协作同步门禁）
- **依赖状态**：🔴 **必须等待队友 C、D、E 完成并合入 `main`**
- **解决缺陷**：`D-09`（清零旧版所有假通过与写死兜底）
- **需等待合并的队友交付项**（按 [team_division_plan.md](team_division_plan.md)）：
  - **等 C 合入**：删除 `meeting.mjs` 套话兜底、`design-review.mjs` 写死 `pass`、补齐三席投票与 NFR 可测化；
  - **等 D 合入**：完成 D1–D5（删掉写死菱形 WBS `Layer 0 (1 task)`、可度量估算单位、Wideband Delphi、估实对比、动态 `risk.mjs`）；
  - **等 E 合入**：删除 `reports.mjs` RTM 兜底与 PIP 固定句、E2E 跳过不计通过、需求编号与测试用例一一对应、缺陷放大统计与核心单测；
  - **前端面板挂载与全量回归**：由 A 按集成顺序合入并记录至 [integration-log.md](integration-log.md)。
- **门禁验收条件（满足后才解锁 Step 6 ～ Step 8）**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S5-1** | C / D / E 全部 PR 合入 `main`，旧假通过关键字清零 | 按 `team_division_plan.md` 中 C-1/C-3、D-1/D-4、E-1/E-7 的 `rg` 命令核查 | 全部 0 命中 |
| **S5-2** | `main` 主干全门禁全绿 | `npm run check`、`npm run lint`、`npm test` | 0 失败（跳过项如实列出） |
| **S5-3** | 用 Step 1 的评测脚本在“真·无假通过”主干上复跑基线 | `node scripts/eval-pipeline.mjs ...` | 记录新的真实基线数据，作为 Step 6–8 架构深改的对照组 |

---

### Step 6：拆验收黑盒 + 三级局部回退 + 测试脚本分片生成
- **依赖状态**：🔴 **必须等 Step 5 中模块 E 合入 `main` 后执行**（直接涉及 `acceptance.mjs` 和验收编排）
- **解决缺陷**：`D-04`、`D-06`（测试生成侧）
- **允许修改/新增范围**：
  - `lib/agentic/delivery.mjs`、`lib/agentic/nodes/index.mjs`、`lib/agentic/nodes/acceptance.mjs`
  - 新增独立节点：`lib/agentic/nodes/api-test.mjs`、`lib/agentic/nodes/e2e-test.mjs`、`lib/agentic/nodes/review.mjs`
  - `lib/agentic/acceptance.mjs`（拆分测试生成，改按模块/需求组小批次生成）
  - 新增 `tests/split-acceptance-routing.test.mjs`
- **禁止触碰**：不得削弱 E 模块新增的 RTM 一一对应、E2E 跳过即不通过及 B 模块的证据核验/Bug 状态机
- **改造要求**：
  1. **拆回 3 个一等工作流节点**：去掉 [delivery.mjs](../../lib/agentic/delivery.mjs#L27-L34) 中把 `api_test / e2e_test / review` 全部映射成 `acceptance` 的折叠逻辑，改为独立 `DeliveryNodeHandler`，使画布/配置可单独启停、单独重试、单独统计耗时与拦截数。
  2. **分级短路与精准回退路由**：
     - `api_test` 失败 → **直接短路打回 `coding`**（附精准失败接口与栈），跳过本轮 `e2e_test` 和 `review`，节省大量无效调用；
     - 识别为 `verification_gap`（测试脚本自身缺陷）→ **仅重试测试生成节点**，不改动已通过语法的业务源码；
     - `review` 报阻塞缺陷 → 携带行号证据定向回退至对应模块返工，而非无差别重写。
  3. **测试脚本分片生成防截断**：将 [acceptance.mjs](../../lib/agentic/acceptance.mjs#L76-L148) 改为“先读 Repo Map + API 契约 + 按需读取目标文件”，并将 HTTP 与浏览器测试按需求分组拆成多次小调用分别生成再合并校验，彻底解决大项目 8192 token 截断。
  4. **节点效能统计埋点**：每个节点记录 `{ calls, durationMs, defectsCaught, causedRework, converged }`，直接服务于 Step 1 消融评测。
- **不许做**：不得把被跳过的 `e2e_test` 记为 `passed`；不得放宽 `assertNoScriptRelaxation` 防测试降级校验。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S6-1** | `api_test` 失败时短路回退，本轮不调用 `e2e_test` 与 `review` | `node --test tests/split-acceptance-routing.test.mjs` | 断言 `e2e_test` 与 `review` 调用次数为 0，直接进入第 2 轮定向修复 |
| **S6-2** | 仅发生 `verification_gap` 时只重修测试脚本，不触发 `coding` 返工 | 同上测试 | 断言 `coding` 调用次数不变，候选代码 `sourceHash` 未变 |
| **S6-3** | 工作流配置禁用 `e2e_test` 或 `review` 时，对应节点真实跳过且如实标注 `skipped` | 同上测试 | 对应节点不消耗模型调用，准出判定遵循 E 模块规则不伪装通过 |
| **S6-4** | 大需求集（≥ 15 条需求 / 30+ 文件）分片生成测试脚本，单次输入不含全量源码原文 | 同上测试 | 每次测试生成请求输入体积受控，合并后通过 `validateAcceptanceScript` |
| **S6-5** | 全量仓库门禁通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 7：治“报告洪水”——机器 JSON 契约与人类旁路报告分离 + 上下文制品引用化
- **依赖状态**：🔴 **必须等 Step 5 中 C / D / E 全部合入 `main` 后执行**（横跨所有节点交接格式）
- **解决缺陷**：`D-07`
- **允许修改/新增范围**：
  - `lib/agentic/context.mjs`、`lib/agentic/nodes/context.mjs`
  - 各节点 handoff 构造逻辑（`lib/agentic/nodes/*.mjs`）
  - 交付报告旁路渲染入口（与 E 后的 `lib/agentic/reports.mjs` 协同，不删除任何要求交付的报告文件，仅解耦“主链路传递”与“展示渲染”）
  - 新增 `tests/handoff-contract-budget.test.mjs`
- **禁止触碰**：不得删减任何面向用户的交付文档（PRD、架构设计、RTM、评审报告等仍需完整渲染落盘）
- **改造要求**：
  1. **定义紧凑机器交接契约（Machine Handoff Payload）**：给每个节点间交接定义严格的精简 JSON schema 和字节上限（例如 `spec -> planning` 只传结构化需求项/NFR/实体与接口表；`planning -> coding` 只传冻结契约 + 任务 DAG + `writePaths`；`review -> coding` 只传已核实的阻塞缺陷 JSON 列表），**严禁把长篇 Markdown 报告文本拼进下游 Prompt**。
  2. **Markdown 报告旁路化**：所有长篇 Markdown 报告仅由结构化产物在节点结束后旁路渲染并写入制品目录，供 UI 展示和打包交付，不作为下游节点输入。
  3. **`DeliveryContext` 制品引用化**：对于大体积产物（源码快照、长测试日志、完整 Prompt 记录），检查点 JSON 和内存上下文仅保留 `{ artifactPath, sha256, summary }` 引用，按需从磁盘加载。
- **不许做**：不得破坏前端工作台读取已有制品的接口格式；不得丢失审计追踪证据。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S7-1** | 任意下游节点收到的上游输入中不包含大段 Markdown 报告全文 | `node --test tests/handoff-contract-budget.test.mjs` | 捕获各节点 Prompt 输入，断言交接载荷体积低于上限且不含报告模板头 |
| **S7-2** | 面向用户的全部 Markdown 制品仍完整生成且内容准确 | 同上测试 + `npm run agentic:test` | 归档包与 tracer 制品列表齐全，无缺失 |
| **S7-3** | 中型项目检查点 JSON 文件体积较改造前大幅缩小（仅存引用与索引） | 对比测试输出 | 检查点文件不含全量源码与原始长日志正文 |
| **S7-4** | 全量仓库门禁通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 8：绿地接入多 Dev 并发编码与同层并发调度
- **依赖状态**：🔴 **必须等 Step 5（尤其 D 的非写死 WBS）+ Step 4（上下文隔离）+ Step 6（局部回退）全部稳固后再执行**
- **解决缺陷**：`D-08`
- **允许修改/新增范围**：
  - `lib/agentic/workflow/scheduler.mjs`（对显式声明 `parallelSafe: true` 的同层只读/隔离节点支持 `Promise.all` 并发）
  - `lib/agentic/coder.mjs`、`lib/agentic/nodes/coding.mjs`、`lib/agentic/parallel-coder.mjs`
  - 新增 `tests/greenfield-parallel-dev.test.mjs`
- **禁止触碰**：不得允许两个并发 Dev 写入重叠的 `writePaths`；合并冲突时必须 fail-closed（禁止自动盲解冲突）
- **改造要求**：
  1. **冻结公共契约层（Layer 0）**：第 0 层先由单 Dev 落盘共享目录骨架、数据表 Schema 和共享接口契约文件并锁定（只读）。
  2. **同层互不冲突任务多 Dev 并发（Layer 1+）**：复用 [parallel-coder.mjs](../../lib/agentic/parallel-coder.mjs) 的 `selectParallelWorktreeBatch` 逻辑——当同层存在 ≥ 2 个 `writePaths` 互不重叠的任务时，为每个任务分配独立 Git Worktree + `allowedWritePaths` 强校验并发编码；若任务少于 2 个或路径重叠，自动平滑回退为单 Dev 串行。
  3. **串行集成合并 + 本层门禁**：所有并行 Dev 完成后，在集成工作树按确定顺序 `--no-ff` 合并，立刻跑语法 + 契约 + 本层单测；任何单路越界写或合并冲突均 fail-closed 报错并保留现场证据。
  4. **调度器受控并发**：在 [scheduler.mjs](../../lib/agentic/workflow/scheduler.mjs#L80-L86) 中，仅对显式标记可并发且状态写槽位不冲突的同层节点并发执行，避免 `ctx` 竞态写覆盖。
- **不许做**：不得在未做路径隔离的情况下让多个 Dev 共享同一个工作目录；不得把并发失败静默吞掉。
- **验收条件**：

| 编号 | 检查项 | 验收命令 / 方式 | 通过标准 |
| --- | --- | --- | --- |
| **S8-1** | 同层 2–3 个不重叠任务在绿地模式下真实触发多 Worktree 并发编码并干净合并 | `node --test tests/greenfield-parallel-dev.test.mjs` | 断言并发 worker 数 ≥ 2、总耗时显著低于串行叠加、最终合并树包含各路文件 |
| **S8-2** | 任一 Dev 试图写入非自身 `writePaths` 文件时被当场拒绝 | 同上测试 | 越界写工具调用返回明确拒绝错误，工作区未污染 |
| **S8-3** | 同层任务路径重叠或任务数 < 2 时自动降级为单 Dev 串行 | 同上测试 | 平滑降级无报错，产物正常交付 |
| **S8-4** | 拿 Step 1 的 `03-medium-multi-entity` 中型靶子项目复跑对比 | 对比实验记录 | 相比 Step 4 单 Dev 版本，记录耗时、调用数与一次通过率变化 |
| **S8-5** | 全量仓库门禁通过 | `npm run check`、`npm run lint`、`npm test` | 0 错误、改动文件 0 lint 警告、0 测试失败 |

---

### Step 9（可选后期）：扩展受控构建型 `RuntimeAdapter`
- **依赖状态**：⚪ **可选，仅当 Step 1–8 跑完中型零依赖项目且真实业务需求倒逼需要构建工具/依赖时再立项**
- **解决缺陷**：`D-10`
- **改造方向**：
  - 在 Step 3 的 `ProjectProfile` 上扩展可插拔 `RuntimeAdapter` 接口（`validateWorkspace` / `build` / `runTests` / `startPreview`）；
  - 新增受控构建档位（仅允许本地预缓存白名单依赖 + 固定无网 build 命令 + 既有沙盒隔离），**严禁开放无限制联网 `npm install`**。
- **验收底线**：必须通过沙盒断网冷启动验收、构建产物哈希校验和原有全部零依赖回归测试。

---

## 四、给 Agent 派单的通用指令模板（复制即用）

每次让 Agent 执行某一步时，把下面这段填好步骤编号发给它即可：

```text
请严格按 docs/team/architecture-evolution-plan.md 执行【Step X】，先从最新 main 切出独立分支 feat/arch-step-x：

1. 先核对 git status --short --branch 与基线提交，确认不触碰本步列出的“禁止触碰文件”（特别是尚未合入的 C/D/E 独占文件）。
2. 仅实现【Step X】的改造要求，严格遵守“不许做”条款和 AGENTS.md 约定（绝不用默认值伪装通过、不修改已有测试断言掩盖回归）。
3. 新增的所有测试，先在改动前代码上运行确认失败，再在改动后运行确认通过，并保留新旧输出摘要。
4. 逐条执行【Step X】验收条件表中的所有命令，以及全量门禁：
   - npm run check
   - npm run lint
   - npm test
5. 最终按下面格式回报（缺真实命令输出视作未完成）：
   - 分支名与改动文件清单
   - 验收条件逐条核对表：【编号 | 实际运行命令 | 实际输出摘要 | 通过/未通过】
   - 新测试在旧代码上失败的证据摘要
   - 全量门禁结果（含跳过项及原因）
   - 遗留风险与是否建议进入下一步
```
