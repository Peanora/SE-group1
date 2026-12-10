# Taskflow 平台集成测试计划（Integration Test Plan）

> - **文档归属**：模块 E（测试、验收与度量报告）团队交付物（对应 `docs/team/team_division_plan.md` 第 3 节 E 模块交付要求）。
> - **被测对象**：**Taskflow 平台本身**（`SE-group1` 端到端多 Agent 研发编排与自动交付平台，基线 `main` `b76a686` 及后续集成版本）。
> - **编写口径**：所有测试范围、命令、用例矩阵与准出条件均对应仓库内真实存在的模块与脚本，不编造未运行的实测结果；未在当前环境启用的环境项（如受限沙箱/浏览器套件）如实标注 `SKIP` 或 `待执行`。

---

## 一、测试范围（Scope）

### 1.1 纳入集成测试的 6 大子系统

| 模块 | 覆盖范围 | 关键入口与集成契约 | 对应自动化测试 |
| --- | --- | --- | --- |
| **A｜编排核心** | 绿地/存量编排调度、DAG 拓扑分层编码、PRD 审批门禁、ZIP 封包与发布节点 | `lib/agentic/delivery.mjs`、`lib/agentic/nodes/` | `tests/agentic-delivery-http.test.mjs`、`tests/release-rtm-handoff.test.mjs` |
| **B｜代码审查** | 取消伪造清单兜底、源码行号与引文核验、增量 diff 审查、规范席、清单命中累计与 Bug 关闭验证 | `lib/agentic/acceptance/review.mjs`、`lib/agentic/review/` | `tests/agentic-review-evidence.test.mjs`、`tests/agentic-review-process.test.mjs` |
| **C｜需求与设计评审** | 取消 NABCD/Persona 套话兜底、真实 DR-01～DR-06 检查、三席投票共识、NFR 映射、结构化 `exitCriteria` | `lib/agentic/meeting.mjs`、`lib/agentic/design-review.mjs` | `tests/agentic-meeting.test.mjs`、`tests/agentic-design-review.test.mjs` |
| **D｜估算、进度与风险** | 可度量三点估算、两轮 Wideband Delphi、需求驱动 WBS/DAG 校验、逐任务偏差与 PIP 跨运行历史、7 类风险登记册与三时间点快照 | `lib/agentic/schedule.mjs`、`lib/agentic/planning.mjs`、`lib/agentic/risk.mjs` | `tests/agentic-schedule.test.mjs`、`tests/agentic-wideband-delphi.test.mjs`、`tests/agentic-wbs-dag.test.mjs`、`tests/agentic-estimate-deviation.test.mjs`、`tests/agentic-risk.test.mjs`、`tests/agentic-risk-integration.test.mjs` |
| **E｜测试、验收与度量报告** | `[REQ-xxx]` 逐条映射、RTM 去兜底、Pairwise 环境矩阵、结构化准出、PSP 偏差/缺陷放大 DRE/Error vs Defect 区分 | `lib/agentic/reports.mjs`、`lib/agentic/acceptance/`、`lib/agentic/prompts/acceptance.mjs` | `tests/agentic-reports.test.mjs` |
| **F｜工程化与质量门禁** | 前后端类型检查、语法检查、ESLint 基线门禁、文档失效链接校验、CI 阻断 | `scripts/lint.mjs`、`scripts/check-syntax.mjs`、`scripts/check-doc-links.mjs` | `npm run check`、`npm run lint`、`npm test` |

### 1.2 排除范围（Out of Scope）
- 外部云端模型供应商（DeepSeek / OpenAI / Anthropic / Gemini）的线上可用性与计费稳定性（在集成回归中统一使用确定性 Mock LLM 隔离，真实模型仅在发版前做 1 次端到端实机验证）。
- Windows 与 macOS 之外的操作系统（Linux 仅作为可选参考，不作阻塞门禁）。

---

## 二、测试环境（Test Environments）

| 环境维度 | CI 门禁环境（GitHub Actions） | 本地开发与联调环境 |
| --- | --- | --- |
| **操作系统** | Windows Server（`windows-latest`） | macOS / Windows 11 |
| **Node.js 运行时** | Node.js 22.x（内置 `node:sqlite` 与 `node:test`） | Node.js >= 22.x |
| **构建与静态检查** | `npm ci` → `npm run check`（`tsc --noEmit` + `tsc --project tsconfig.server.json` + `check-syntax` + `check-doc-links`）→ `npm run lint` | 同左 |
| **自动化测试执行** | `npm test`（`node --test tests/*.test.mjs`） | 专项单测 + 全量回归 |
| **沙箱与浏览器** | CI 无真实 Edge / MXC 沙箱时相关用例显式标记 `# SKIP`（12 项），不伪装为通过 | 本机启用 macOS Seatbelt / Windows MXC 与 Microsoft Edge（1280×800 桌面 + 390×844 窄屏） |
| **持久化隔离** | 每个测试使用独立 `mkdtemp` 临时目录与独立 SQLite 文件，测试结束显式关闭句柄并清理 | 同左 |

---

## 三、测试矩阵（Test Matrix）

### 3.1 模块联调与场景矩阵（Module × Scenario）

| 用例编号 | 联调链路 | 覆盖场景 | 输入特征 | 预期结果 | 验证方式 |
| --- | --- | --- | --- | --- | --- |
| **ITP-01** | C → A → E | 需求会议与设计评审传递结构化 `exitCriteria` 至集成测试报告 | 含 `key` 的结构化 `exitCriteria` + 旧字符串条目 | 带 `key` 条目按对应门禁真值判定；旧字符串保留为 `UNVERIFIED` 且 `overallPassed=false` | `tests/agentic-design-review.test.mjs`、`tests/agentic-reports.test.mjs` |
| **ITP-02** | A → E | 发布节点将同版本 `ctx.rtmReport` 透传至封包前与封包后两次集成报告 | 封包前 `releaseVerification=null`；封包后 `checks_passed` 且 `coldStart.skipped=false` | 封包前包内报告显示 `PENDING（待复验）`；封包复验通过后最终报告显示 `PASS` 且 `overallPassed=true` | `tests/release-rtm-handoff.test.mjs`、`tests/agentic-reports.test.mjs` |
| **ITP-03** | E（Runner）→ E（RTM） | `[REQ-xxx]` 逐条映射与缺测/跳过拦截 | `REQ-001` 通过、`REQ-002` 缺失或仅 `test.skip`、裸编号 `REQ-002` 无方括号 | `REQ-002` 均判为 `untested`，覆盖率下降，`p0_verified=false`，`overallPassed=false` | `tests/agentic-reports.test.mjs` |
| **ITP-04** | B → E | 独立审查阻塞与 RTM 隔离 | `REQ-001/002` 用例全通过，仅 `REQ-003` 有审查阻塞缺陷 | `REQ-001/002` 保持 `verified`，`REQ-003` 为 `failed`，`no_blocking_review=false` 拦截总准出 | `tests/agentic-reports.test.mjs` |
| **ITP-05** | D → A → E | 估算偏差与跨运行 PIP 历史透传 | `actuals` 含估算缺失或为 0 的指标 + `deviationHistory` 1 条往期记录 | 实际列独立保留实测值，历史对比展示 `runCount=1`、历史 MAE 与建议校正系数 | `tests/agentic-estimate-deviation.test.mjs`、`tests/agentic-reports.test.mjs` |
| **ITP-06** | D → A | 风险登记册三时间点快照与返工概率上调 | planning → 第 3 轮 rework → review | 至少 3 份快照，`RE` 重算并触发排序变化，同轮次不重复上调 | `tests/agentic-risk-integration.test.mjs` |
| **ITP-07** | A → B → E | 端到端 HTTP 交付、返工闭环、ZIP 封存、下载与干净目录 HTTP 复验（注：该自动化用例显式配置 `agenticColdStartCheck: false`，不执行真实冷启动） | 首轮缺空值校验返工，二轮修复通过 | 完整产出 `rtm-matrix.md`、`integration-test-report.md`、`psp-postmortem.md` 与 SHA-256 校验一致的 ZIP | `tests/agentic-delivery-http.test.mjs` |
| **ITP-08** | E（PSP） | 缺陷放大统计（DRE）与 Error/Defect 区分 | 多阶段发现问题 + 首次交付 vs 迭代交付 | 准确输出 6 阶段发现/归因/逃逸/DRE 表及 Error/Defect 分项；无证据时显示「未提供」 | `tests/agentic-reports.test.mjs` |
| **ITP-09**（待执行） | A → E（发版演练） | 真实干净目录 ZIP 冷启动 + 桌面/窄屏 Edge 浏览器 E2E 复验 | 在本地 macOS Seatbelt 或 Windows MXC 沙箱 + Microsoft Edge 环境启用 `coldStartCheck: true` 与 `runBrowser: true`，用真实模型完整跑通 1 次交付 | 干净目录解包启动返回 `coldStart.httpStatus === 200` 且 `STOP_CONFIRMED`，`zip_verified === true`、`e2e_not_skipped === true`，运行编号、调用次数与 ZIP SHA-256 归档至 `docs/STATUS.md` | 发版前真机演练（待全组合完后执行） |

### 3.2 环境组合矩阵（Pairwise 削减）

针对 Taskflow 交付产物的 3 因素 × 3 取值环境空间（全组合 $3 \times 3 \times 3 = 27$ 组）：
- **视口**：`桌面 1280×800`、`平板 768×1024`、`移动 390×844`
- **数据状态**：`空数据`、`常规数据`、`边界数据`
- **登录角色**：`访客`、`普通用户`、`管理员`

通过 `lib/agentic/reports.mjs` 中的贪心算法 `generatePairwiseMatrix()` 削减：
- **削减前**：`27` 组全组合
- **削减后**：`9–10` 组（削减约 `63%–67%`）
- **两两覆盖率**：`27/27`（`100%`，`allPairsCovered=true`），已由 `tests/agentic-reports.test.mjs` 独立枚举全部 27 对两两组合自动验证。

---

## 四、结构化准出条件（Exit Criteria）

按分工文档第 2.3 节与第 5 节，将**普通模块 PR 合入**与**正式发版（`v1.0.0`）**的准出门禁明确区分，**禁止以跳过或缺失数据伪装为通过**：

### 4.1 普通模块 PR 合入准出条件（每个 PR 必须满足）

| 准出项 ID | 准出标准 | 验证命令 / 判定依据 | 阻塞级别 |
| --- | --- | --- | --- |
| **`ci_check_pass`** | 前端 TypeScript、后端 `tsconfig.server.json`、语法与文档链接全部 0 错误 | `npm run check`（含 `scripts/check-doc-links.mjs` 0 失效路径） | 阻塞 |
| **`ci_lint_zero_changed`** | 改动文件 0 条 ESLint 告警，全仓告警数不超过基线 | `npm run lint` | 阻塞 |
| **`unit_and_integration_pass`** | 自动化单测与集成回归 0 失败，跳过项单独列出原因 | `npm test` | 阻塞 |
| **`peer_review_approved`** | 至少 1 名对应评审人 Approve，禁止合并自己的 PR，标为「阻塞」的意见全部关闭 | GitHub 分支保护与 PR 评审记录 | 阻塞 |
| **`no_fake_fallbacks`** | 报告与评审模块无兜底伪造（E-1 / B-1 / C-1 关键检索均为 0 匹配） | 对应 `rg` 检索命令无输出 | 阻塞 |

### 4.2 正式发版（`v1.0.0`）真机交付验收准出条件（全组合完后在发版演练阶段采集）

在满足 4.1 全部 PR 门禁基础上，于全量合并后的**发版真机演练阶段**（对应 ITP-09）使用真实模型跑通 1 次端到端交付，采集以下交付产物准出证据并记入 `docs/STATUS.md`：

| 准出项 ID | 准出标准 | 证据采集环节与判定依据 | 阻塞级别 |
| --- | --- | --- | --- |
| **`p0_verified`** | 所有 P0 核心需求在 RTM 中均有实际执行且通过的 `[REQ-xxx]` 用例（无 `untested` / `uncovered` / `failed`） | 交付运行 `rtm-matrix.md` 与 `buildIntegrationTestReport().exitCriteria.p0_verified === true` | 阻塞（发版） |
| **`no_blocking_review`** | 代码审查开放阻塞缺陷为 0 且结论为 `pass`，所有阻塞证据通过源码行号核验 | 交付运行 `review-report-r*.md` 与 `exitCriteria.no_blocking_review === true` | 阻塞（发版） |
| **`e2e_not_skipped`** | 桌面（1280×800）与窄屏（390×844）Edge E2E 浏览器测试真实执行且 0 失败（跳过判为未满足） | 发版真机运行（`runBrowser: true`），`exitCriteria.e2e_not_skipped === true` | 阻塞（发版） |
| **`zip_verified`** | 干净目录 ZIP 解包冷启动复验真实执行且通过（冷启动跳过判为未满足） | 发版真机运行（`coldStartCheck: true`），`exitCriteria.zip_verified === true` 且 ZIP SHA-256 写入 `docs/STATUS.md` | 阻塞（发版） |

---

## 五、全量集成后 Bug 登记与回归闭环流程

全组 6 个模块合入 `main` 后，由 E 执行全量回归与真机冒烟，发现的平台缺陷按以下流程闭环：

1. **登记为 GitHub Issue**：标题注明 `[Bug][模块]`，正文写明复现步骤、现象、代码位置（文件与行号）、严重级别（`Sev1` 阻塞 / `Sev2` 主要 / `Sev3` 次要）以及是 `Error`（发版前）还是 `Defect`（发版后）。
2. **修复与回归**：由对应模块独占负责人提修复 PR 并补回归单测；评审人复验 `npm run check`、`npm run lint`、`npm test` 全部通过后合并。
3. **验证关闭**：只有对应回归测试在新提交上通过**且**复查未再现时，才关闭该 Issue，并在 Issue 评论中附上修复提交号与回归输出。
