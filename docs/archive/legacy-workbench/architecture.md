> 历史资料 · 对应旧版工作台 `b47a86a`，文中路径与测试结论仅适用于该版本。

# Taskflow 系统架构说明书

> **核心定位**：Taskflow 是一套 **证据门禁驱动的多 Agent 软件研发与交付流水线（Evidence-Gated Software Delivery Pipeline）**。
> 与常见的“任务 DAG 画布 + 定时器模拟状态流转”原型不同，Taskflow 编排的核心对象不是虚拟节点状态，而是 **不可变代码提交（Git Commit）、隔离沙盒封签（Worker Seal）、同提交三方独立核验（HTTP + 桌面/移动端 Edge + Code Review）与 Day-2 跨版本数据迁移交付**。

---

## 一、10 秒读懂：为什么 Taskflow 不同于常见编排原型？

| 维度 | 常见课程编排原型 | Taskflow（第一组） |
| :--- | :--- | :--- |
| **编排对象** | 静态任务卡片与前端定时器动画 | 不可变需求快照、规格/计划版本哈希、Git Commit、候选封签与实测证据包 |
| **需求澄清与评审** | 直接让模型硬拆任务或单轮问答 | 逐题澄清（快捷选项 + 自由补充 + 跨运行回答继承）+ 多 Agent 六节点规格评审 + 双人工审批门 |
| **执行隔离边界** | 主进程直接模拟或无隔离写文件 | 独立 Worker 子进程 + `windows-sandbox` 隔离边界，平台密钥绝不进入候选工作区 |
| **完成判定标准** | 模拟进度条走完即算完成 | **6 项硬交付门禁（Fail-Closed）**：同 Commit 必须同时通过 HTTP 实测、桌面/390px Edge 真机验收与 0 阻塞独立 Review |
| **返工与防复发** | 静态一次性排期或推倒重跑 | Review 阻塞问题按唯一 Issue ID + 源码行号追踪，返工生成新 Commit 逐条复核并记录 `checkedCommit`，复发自动拦截 |
| **交付与 Day-2 演化** | 仅产出计划 JSON 或 Markdown | 打包带可信运行时外壳的源码 ZIP，支持新目录冷启动独立复验、SHA-256 清单验签、离线验收报告导出，以及**旧数据副本迁移与成对激活回滚** |

---

## 二、四平面解耦架构（Four-Plane Architecture）

系统后端 `lib/`（104 个模块）与前端 `frontend/`（React 19 + TypeScript + Vite + `@xyflow/react`）在逻辑上严格解耦为 **四个核心架构平面** 与 **一个可选外部扩展口（Factory v1.0.5）**：

```mermaid
flowchart TB
    UI["Web 工作流工作台 (frontend/ + public/)\n流程总览 · 需求版本 · 规格与计划 · 可展开任务画布 · 交付门禁控制台 · 运行复盘"]
    CLI["Headless 独立验证与交付入口 (scripts/)\nacceptance · verify-planned-delivery · review-reservations · deliver-reservations"]

    subgraph P1["Plane 1 · 控制与账本面 (Control & Ledger Plane)"]
        C1["需求快照 / 澄清追问 / 多 Agent 规格评审\nplanner · clarification-sources · specification-meeting"]
        C2["工程规划 / 双审批门 / 修订与回执账本\nengineering-plan · planning-review · orchestrator · store · model-request-evidence"]
    end

    subgraph P2["Plane 2 · 隔离构建与执行面 (Build & Sandbox Plane)"]
        S1["独立 Worker 进程 / 租约 / 封签\nplanned-worker-client · planned-worker-seals · planned-worker-store"]
        S2["OS 沙盒与受控运行时\nwindows-sandbox · managed-process · web-runtime · web-worker"]
        S3["多文件编码 / 任务合并 / 自动交付编排\nplanned-web-executor · planned-task-executor · planned-task-merge · automatic-delivery"]
    end

    subgraph P3["Plane 3 · 独立核验与审查面 (Verification & Review Plane)"]
        V1["联合验收契约 / HTTP 分阶段实测\nverification-contract · http-scenarios · staged-http-verification"]
        V2["Playwright 桌面 & 390px Edge + SQLite 观测\nbrowser-scenarios · web-browser-tests · web-database-observer"]
        V3["同 Commit 独立 Code Review 与跨提交复核\nproject-review-model · planned-review-issues · candidate-acceptance"]
    end

    subgraph P4["Plane 4 · 交付与 Day-2 演化面 (Release & Evolution Plane)"]
        R1["6 项交付门禁 / 离线验收报告 / ZIP 验签\ndelivery-gates · delivery-report · planned-archive · web-delivery · zip"]
        R2["冷启动复验与受控本地预览\nplanned-cold-start · planned-preview · preview-output-recovery"]
        R3["Day-2 旧数据副本迁移与成对激活回滚\nplanned-evolution · planned-dataset · planned-migration-worker · planned-local-releases"]
    end

    EXT["可选外部扩展：Agentic Software Factory v1.0.5\nfactory-workbench · factory-handoff-store · factory-release\n仅通过规格交接协议接收已确认规格与 MCP 工具配置"]

    UI --> P1
    CLI --> P1
    UI -. 6项门禁 / ZIP验签 / 报告导出 .-> P4
    UI -. 展开单卡核对同版测试与Review .-> P3

    P1 -- "已确认 specRevision + planRevision + 验收清单" --> P2
    P2 -- "冻结不可变 Git Commit + Seal 封签" --> P3
    P3 -- "阻塞 Issue + 源码行号回流返工" --> P2
    P3 -- "同 Commit 三方硬证据全绿" --> P4
    P4 -- "Day-2 需求变更 / 迁移失败回滚" --> P1
    P1 -. 可选规格交接 (非主干依赖) .-> EXT
```

---

## 三、自研核心 vs. 官方 Factory v1.0.5 边界说明

仓库支持可选启动官方 **Agentic Software Factory v1.0.5**（位于顶栏「Factory 全流程」与「MCP 工具」入口），其与 Taskflow 自研核心的边界严格分离：

| 归属 | 覆盖范围 | 核心代码位置 |
| :--- | :--- | :--- |
| **Taskflow 自研核心（主干）** | 需求导入与版本管理、逐题澄清（快捷点选 + 回答继承）、多 Agent 规格评审、工程规划与依赖画布（含单卡展开同版测试/Review/返工子图）、逐任务隔离 Worker 与沙盒、HTTP + 桌面/窄屏 Edge 独立验收、Git Commit 级跨提交 Code Review、6 项交付门禁控制台、ZIP SHA-256 验签与离线验收报告、冷启动复验、Day-2 旧数据迁移与成对激活回滚 | `server.mjs`、`frontend/`、`public/`、`lib/`（除 3 个 `factory-*` 文件外全部 101 个模块）、`scripts/`、`tests/` |
| **Factory v1.0.5 外部扩展（可选）** | 仅作为可选外部执行后端与 MCP External Tools 生态入口，通过只读规格交接存储接收 Taskflow 已确认的设计规格；不安装 Factory 二进制不影响 Taskflow 任何原生研发、验收与交付能力 | `lib/factory-handoff-store.mjs`、`lib/factory-release.mjs`、`lib/factory-workbench.mjs`、`frontend/tools/factory.tsx`、`scripts/install-factory.mjs` |

---

## 四、后端模块分组索引（`lib/` 104 个模块）

为保持多人分支协作零合并冲突，`lib/` 当前采用扁平组织，逻辑上清晰归属五个功能域：

### 1. 控制与账本面（Control & Ledger）
* **规划与规格**：`planner.mjs`、`agent-planner.mjs`、`clarification-sources.mjs`、`documents.mjs`、`engineering-model.mjs`、`engineering-plan.mjs`、`engineering-planner.mjs`、`engineering-route-contracts.mjs`、`workflow-module.mjs`、`platform-defaults.mjs`
* **多 Agent 规格评审与双审批门**：`specification-meeting.mjs`、`specification-meeting-model.mjs`、`planning-review.mjs`、`specification-failure.mjs`、`specification-receipts.mjs`
* **状态编排、需求变更与审计账本**：`orchestrator.mjs`、`store.mjs`、`task-store.mjs`、`requirement-changes.mjs`、`source-change-service.mjs`、`planned-checkpoint.mjs`、`planned-call-history.mjs`、`planned-command-evidence.mjs`、`planned-readonly-ledger.mjs`、`planned-model-cost.mjs`、`planned-failure-help.mjs`、`model-content-guard.mjs`、`model-request-evidence.mjs`、`agent-settings.mjs`、`team-access.mjs`、`project-files.mjs`
* **教学模拟（与真实账本严格隔离）**：`simulated-tasks.mjs`

### 2. 隔离构建与执行面（Build & Sandbox）
* **独立 Worker 与封签**：`planned-worker-client.mjs`、`planned-worker-contract.mjs`、`planned-worker-seals.mjs`、`planned-worker-store.mjs`、`planned-worker-evolution.mjs`、`planned-worker-evolution-binding.mjs`
* **编码执行与合并**：`planned-execution-service.mjs`、`planned-web-executor.mjs`、`planned-task-executor.mjs`、`planned-task-base.mjs`、`planned-task-merge.mjs`、`planned-source.mjs`、`project-code-model.mjs`、`code-model.mjs`、`task-executor.mjs`、`task-write-validation.mjs`、`automatic-delivery.mjs`、`automatic-usage.mjs`、`web-execution-service.mjs`、`web-executor.mjs`
* **沙盒与受控运行时**：`windows-sandbox.mjs`、`managed-process.mjs`、`execution-profile.mjs`、`execution-runner.cjs`、`web-runtime.mjs`、`web-worker.cjs`、`web-protocol.mjs`、`web-profile.mjs`

### 3. 独立核验与审查面（Verification & Review）
* **联合验收规划与契约**：`verification-planning-service.mjs`、`verification-contract.mjs`、`verification-model.mjs`、`verification-recovery.mjs`、`verification-task-scopes.mjs`、`verification-login-continuation.mjs`、`verification-login-revision.mjs`、`verification-browser-coverage.mjs`、`strict-http-wire.mjs`
* **HTTP / Edge / 数据库实测**：`http-scenarios.mjs`、`staged-http-verification.mjs`、`browser-scenarios.mjs`、`browser-scenario-contract.mjs`、`browser-create-race.mjs`、`web-tests.mjs`、`web-browser-tests.mjs`、`web-database-observer.cjs`、`web-recheck.mjs`、`independent-tests.mjs`、`planned-verification-dataset.mjs`
* **同 Commit 独立代码审查与验收**：`project-review-model.mjs`、`review-model.mjs`、`planned-review-issues.mjs`、`candidate-acceptance.mjs`、`acceptance.mjs`

### 4. 交付与 Day-2 演化面（Release & Evolution）
* **交付门禁、验签与离线报告**：`delivery-gates.mjs`、`delivery-report.mjs`、`planned-delivery.mjs`、`planned-archive.mjs`、`web-delivery.mjs`、`web-archive.mjs`、`zip.mjs`
* **冷启动复验与本地预览**：`planned-cold-start.mjs`、`planned-preview.mjs`、`preview-output-recovery.mjs`
* **Day-2 演化与旧数据迁移**：`planned-evolution.mjs`、`planned-evolution-source.mjs`、`planned-dataset.mjs`、`planned-migration-contract.mjs`、`planned-migration-worker.cjs`、`planned-local-releases.mjs`

### 5. 可选外部扩展（Factory Bridge）
* `factory-workbench.mjs`、`factory-handoff-store.mjs`、`factory-release.mjs`

---

## 五、五大工程不变量（Invariants）

1. **强身份版本绑定**：每一次编码、测试、审查与交付均绑定完整的身份字段（`projectId`、`runId`、`specRevision`、`planRevision`、`candidateCommit`、`sourceHash`、`manifestHash`、`browserPolicyHash`、`reviewPolicyHash`、`executorPolicyHash`），旧版本审批与过期测试结论无法跨版本复用。
2. **先封签、后核验（Freeze Before Verify）**：测试子 Agent 与 Review 子 Agent 针对同一冻结 Commit 独立核验，核验期间主 Agent 禁止修改候选源码。
3. **跨提交问题闭环（Cross-Commit Issue Closure）**：阻塞审查意见带唯一编号与源码行号；返工产生新 Commit 后按原编号复核并记录 `checkedCommit`，已关闭问题复发自动拦截。
4. **6 项交付门禁默认关闭（Fail-Closed Release Gate）**：只有全部 6 项硬条件通过且后端确认进程干净退出（`terminationConfirmed === true`），才允许预览、下载源码 ZIP 或读取交付清单。
5. **Day-2 安全演化与回滚**：需求变更基于已验收版本与真实旧数据副本执行独立迁移 Worker（`planned-migration-worker.cjs`），验证通过后才允许成对激活新版本，异常可受限回滚。

---

## 六、前端架构（`frontend/` + `public/`）

* **构建栈**：React 19 + TypeScript + Vite 8 + `@xyflow/react` 13 + Lucide Icons，输出同源静态资源至 `public/ui/`。
* **核心视图分层**：
  * `frontend/workspace/overview.tsx`：顶部共享「流程总览」与运行控制面板；
  * `frontend/workspace/panels.tsx`：五大主工作区（需求版本 / 规格与计划 / 任务编排 / 执行验收 / 运行复盘）；
  * `frontend/canvas/task-canvas.tsx`：按依赖分层排布的模块工作流画布，支持点击单卡展开同版测试、独立 Review、集成与返工子图，宽屏下右侧并排展示吸顶任务详情检查器；
  * `frontend/workspace/delivery-station.tsx`：交付门禁控制台（6 项硬条件矩阵、版本哈希一键复制、ZIP SHA-256 在线验签、Markdown/HTML 离线报告导出）；
  * `frontend/workspace/run-trace.tsx` & `run-evidence.tsx`：跨阶段运行复盘与候选证据追踪；
  * `public/planning-issue.js`：需求澄清快捷点选选项胶囊与一键采纳推荐。
