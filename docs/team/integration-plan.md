# Taskflow 期末冲刺集成计划（模块 A）

> 对应课件：第 10 讲《集成与交付》
> 基线提交：`main`（`a978ea8`）
> 制定日期：2026-12-09
> 负责角色：角色 A（编排核心重构与集成）

---

## 一、集成策略选型与理由

本项目采用 **三明治增量集成（Sandwich / Hybrid Incremental Integration）** 策略，而非一次性大爆炸（Big-Bang）、纯自顶向下或纯自底向上集成。

| 备选策略 | 适用场景 | 对 Taskflow 本次 6 人冲刺的局限 / 优势 | 结论 |
| --- | --- | --- | --- |
| 大爆炸集成（Big-Bang） | 极小型项目 | 6 人改动横跨核心编排、审查、需求、估算、报告、CI 与前端；一次性合并会导致缺陷定位困难且无法区分回归来源 | **不采用** |
| 纯自顶向下（Top-Down） | 顶层控制逻辑极复杂且底层未就绪 | 需要为 B/C/D/E 编写大量临时桩（Stub），与现有完整 `tests/` 回归套件重复建设成本高 | **不采用** |
| 纯自底向上（Bottom-Up） | 底层库独立、上层尚不存在 | 若先合入 B/C/D/E 再改顶层编排 A1/A2，合并阶段易在 `delivery.mjs` 产生大面积冲突，且缺乏早期 CI 门禁保护 | **不采用** |
| **三明治增量集成（Sandwich）** | **顶层编排与底层子系统已有基线、6 人并行开发** | **先由底层质量门禁（F）与顶层编排骨架（A）分别就位并冻结接口，再按依赖由低到高逐个并入中间业务子系统（B → C → D → E），最后做前端新面板挂载与全链路端到端验证** | **采用** |

选择三明治增量集成的四个工程理由：
1. **质量门禁前置（F 先行）**：先合入 F 的 CI、ESLint、后端 `checkJs` 与 PR 模板，让后续每个 PR 自动受 `npm run check`、`npm run lint`、`npm test` 保护。
2. **契约与骨架稳定（A1/A5/A3/A6/A2/A7）**：角色 A 在不改 B–E 导出签名的前提下先完成 `delivery.mjs` 节点化重构、共享拓扑调度循环、SQLite 关闭竞态修复与前后端契约 1:1 对齐，消除集成期的核心冲突热点。
3. **单次单模块回归可归因**：B（审查）、C（需求与设计评审）、D（估算/进度/风险）、E（测试/验收/度量）独占文件互不重叠；每合入一个模块即跑一次全量回归，任何失败都能唯一归因于本次合并的模块。
4. **前端挂载后置防冲突**：各模块新界面按规则写在独立文件 `frontend/studio/panels/<模块>.tsx`，待后端字段与契约全部落位后，由角色 A 统一合入 `NodeInspector.tsx` / `Views.tsx` / `App.tsx` 的挂载点并跑真实 Edge 双视口 E2E。

---

## 二、集成顺序与阶段门禁

```mermaid
flowchart LR
  S0["0. 基线 main (a978ea8)"] --> S1["1. F1/F2/F3 质量门禁<br/>(CI + ESLint + checkJs)"]
  S1 --> S2["2. A 核心骨架<br/>(A1→v0.3.0→A5→A3→A6→A2→A7)"]
  S2 --> S3["3. B 代码审查子系统"]
  S3 --> S4["4. C 需求与设计评审"]
  S4 --> S5["5. D 估算/进度/风险"]
  S5 --> S6["6. E 测试/验收/度量报告"]
  S6 --> S7["7. 前端面板统一挂载<br/>+ 真实 Edge 双视口 E2E"]
  S7 --> S8["8. 全量回归 + 真实模型端到端<br/>→ 打标 v1.0.0"]
```

### 各阶段集成步骤与准入/准出条件

| 阶段 | 合入内容 | 关键接口/契约核对点 | 必须执行的验证命令 | 准出条件 |
| --- | --- | --- | --- | --- |
| 阶段 1 | F：CI 门禁、ESLint、后端类型检查、PR 模板 | `package.json` 新增 `lint`、`check` 含后端类型检查 | `npm run check`、`npm run lint`、`npm test` | CI 拦截失败 PR 与 >150 行函数 |
| 阶段 2 | A：A1 →（F 打 `v0.3.0`）→ A5 → A3 → A6 → A2 → A7 | B–E 函数调用签名零破坏；`contracts.mjs` 与 `contracts.ts` 一致；`tests/` 连续 5 次无 `EBUSY` | `npm run check`、`npm test`、5× `agentic-delivery-http.test.mjs`、`a7-contracts-consistency.test.mjs`、`npm run ui:build` | 全量测试 0 失败，`typeof agenticDelivery.` 为 0 |
| 阶段 3 | B：审查行号证据、规范席位、清单自查、Bug 验证关闭 | `runAgenticAcceptance` / `reviewCandidateAndTests` 导出签名兼容；审查结果字段仅新增可选字段 | `npm run check`、`npm run lint`、`npm test` | B-1 ~ B-8 全部达标，无历史回归 |
| 阶段 4 | C：去套话兜底、真实设计评审、共识投票、NFR 可测条款 | `runRequirementsMeeting` / `runDesignReviewGate` 签名兼容；NFR 条款格式与 E 对齐 | `npm run check`、`npm run lint`、`npm test` | C-1 ~ C-7 全部达标，无历史回归 |
| 阶段 5 | D：可度量估算、Wideband Delphi、动态 WBS、风险持续评估 | `generatePmTaskPlan` / `computeCpmSchedule` 签名兼容；`risk.mjs` 接入规划/返工/审查节点 | `npm run check`、`npm run lint`、`npm test` | D-1 ~ D-7 全部达标，无历史回归 |
| 阶段 6 | E：需求-测试绑定、去 RTM 兜底、Pairwise 矩阵、缺陷放大、核心单测 | 读取 C 的 NFR 条款与 B 的根因字段；`reports.mjs` 导出签名兼容 | `npm run check`、`npm run lint`、`npm test` | E-1 ~ E-8 全部达标，C↔E、B↔E 跨模块联调通过 |
| 阶段 7 | 前端新面板统一挂载（A 合入 `NodeInspector.tsx` / `Views.tsx` / `App.tsx`） | 仅挂载 `frontend/studio/panels/*.tsx`，不改动业务计算逻辑 | `npm run check`、`npm run ui:build`、`npm test`（含 Edge 1440×900 & 390×844 E2E） | 0 console error、0 pageerror、横向溢出 ≤ 2px |
| 阶段 8 | 全量收口与真实模型验收 | 无开放阻塞 Issue；12 项沙盒跳过项在日志中明示原因 | 全量 `npm test` + 1 次真实模型完整交付运行 | 产出已验证 ZIP SHA-256，更新 `docs/STATUS.md`，由 F 打 `v1.0.0` |

---

## 三、跨模块接口与冲突管理规则

1. **导出签名冻结**：A 重构 `delivery.mjs` 与 `workflow-engine.mjs` 时保持调用 B–E 的导出函数签名不变；B–E 修改内部实现时亦不破坏对外导出签名。若确需扩展入参/返回值，采用向后兼容的可选字段，并先在群内同步。
2. **共享契约单点写入**：`lib/core/contracts.mjs` 与 `frontend/studio/contracts.ts` 由角色 A 统一写入，只允许新增可选字段，两个文件必须在同一个 PR 内同步修改并通过 `tests/a7-contracts-consistency.test.mjs`。
3. **单次 PR 评审与禁止自合并**：每个子任务独立分支 `feat/<代号>-<短名>`，由对应评审人审阅通过且 CI 全绿后合并；严禁作者合并自己的 PR。
4. **集成冲突与回归回退策略**：
   - 合并后若全量回归出现失败，优先在 1 个小型修复提交内定位根因并补充回归测试，记录到 `docs/team/integration-log.md`；
   - 若涉及跨模块语义冲突（如 C 的 NFR 字段与 E 的 RTM 解析不一致），暂停后续模块合入，开 GitHub Issue 由相关双方对齐字段后再继续，绝不“先合入再说”或临时放宽测试断言。

---

## 四、集成记录与交付物跟踪

- 每次正式合并与回归的提交号、命令输出与冲突处理记录在 [integration-log.md](integration-log.md)。
- 全部模块完成合并与联调后，按“集成 → 集成测试 → 修正 → 回归”完整实测证据形成 `docs/team/integration-test-report.md`（未执行合入前不预先伪造结果）。
