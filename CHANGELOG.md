# 版本变更记录

## Unreleased（`feat/remediation-all`：阶段 4–6 集成 + 架构演进 Step 1–8 / Wave 0–4B）

- **6 模块全量合入 `main`（阶段 4–6，`5cc0b7c` / `e58ec7d`）**：完成 D（估算/Wideband Delphi/动态 WBS/RMMM 风险）、C（需求会议去兜底/共识投票/真实设计评审/NFR→RTM）、E（PSP 估实偏差、去 RTM 凑数、`[REQ-xxx]` 逐条映射、Pairwise、缺陷放大 DRE、Error/Defect 区分与集成测试计划）全部集成。
- **架构演进 Step 1–4（`b7d935c`）**：新增多项目梯度消融评测框架（`scripts/eval-pipeline.mjs` 与 `examples/eval-benchmarks/`）、迭代回归基线锁定与 `change_impact` 节点、`ProjectProfile` 规模档位（`small-zero-dep` / `medium-modular`）及编码侧 Repo Map 上下文隔离。
- **Wave 0（诚实性与安全止血，`aea8245` / `744d90f` / `e1fdbc4`）**：
  - 彻底清除 `normalizeTaskDag` 需求强塞与写死 `hasCycles: false`，`planning` 接入真实结构/覆盖门禁与有界修订；
  - 归档冷启动跳过时如实记 `passed: null` 与 `checks_passed_cold_start_skipped`，`releaseGate` 统一校验 RTM/集成状态/冷启/跳过门禁并诚实输出 `conditional_passed`（前端同步告警展示）；
  - 编码器贯通 `ProjectProfile` 超时与按剩余任务加权 turn 预算，停止均摊伪造单任务模型调用数；
  - 修复存量模式测试命令继承 `LLM_API_KEY` 环境变量的安全漏洞（改用白名单隔离环境）、修复存量 `e2e_test` 假通过、将 `eslint` 移入 `dependencies` 并让画布节点 `enabled` 开关与消融预设真实生效。
- **Wave 1（拆验收黑盒、三级精准回退与测试左移，`9a349af` / `8be0261`）**：
  - 拆出独立一等节点 `api_test`、`e2e_test`、`review`，实现 L1 API 短路、L2 E2E 短路/验证缺口同候选重修（修复耗尽误转 `rework_code`）、L3 四席审查按 `writePaths` 定向返工；
  - 在 `design_review` 左移冻结结构化 `test-cases.json`，大项目改用 Repo Map + 需求分片生成测试脚本；
  - 升级 `validation.mjs` 为基于 `acorn` AST 的校验器（拦截空测试/永真断言、强制 `[REQ-xxx]`/`[TC-xxx]` 与反放宽基线）；
  - 产物按 `a{attempt}-r{round}` 防覆盖留存，新增 E2E 失败自动 PNG 截屏（含前端预览）与标准 JUnit XML。
- **Wave 2（工程级 `task.md`、报告治理与 AST 审计，`9d02814` / `116140a`）**：
  - `task.md` 升级为完整工程任务卡（PERT/CPM、输入/输出、接口契约、DoD、`TC-xxx` 与 `RSK-xxx` 交叉引用）；
  - 引入字节有界机器 JSON 交接契约、检查点制品引用化与 ≤120 行的一页式 `executive-summary.md`（前端首屏默认展示）；
  - `static-audit.mjs` 升级为 Acorn AST 安全与复杂度扫描器；补齐 `meeting`/`coding`/`api_test` 三阶段取消测试，替换脆弱源码 AST 断言，CI 归档 `tests.tap` 与测试汇总。
- **Wave 3（绿地多 Dev 真并行与双轨收口，`20b1625`）**：
  - 将单 Dev 编码器封装为可复用子工作流并施加 `allowedWritePaths` 写白名单强校验；Layer 0 冻结契约后，Layer 1+ 互不重叠任务在独立 Git Worktree 并发运行多个单 Dev 子工作流，确定性 `--no-ff` 合并（冲突 fail-closed）并精确记录单任务实测；
  - 调度器支持 `parallelSafe: true` 同层受控并发；抽取绿地/存量共享前置阶段（`shared-stages.mjs`）；返工轮与四席审查启用大仓 Repo Map 压缩。
- **Wave 4A（文档对齐与仓库净化）**：重写 `PROTOTYPE_DESIGN.md`，同步 `README.md` / `API.md` / `STATUS.md`，移除失效示例，整体归档历史 `docs/tasks/` 至 `docs/archive/legacy-tasks/`，清除本机 `file:///` 绝对路径并在 `scripts/check-doc-links.mjs` 中设为硬性拦截规则。
- **Wave 4B（真实模型三项目梯度与四组消融实测，`cfca917`..`a55801b`）**：
  - 经用户授权使用 `.env` `deepseek-flash` 完成 `01-light-crud`（`full`/`no_design_review`/`no_review`/`no_e2e_test`）、`02-stateful-workflow` 与 `03-medium-multi-entity` 真实运行，实测验证了绿地双 Worktree 真并行与预写拦截、左移 `test-cases.json` 与分片测试生成（最高 49/49 与 51 条真实 API 测试）、L1/L2 短路、真实节点跳过开关及 `Stalled` 诚实止损（所有运行 `unknownUsageCalls = 0`，详见 `docs/VERIFICATION.md`）；
  - 随实测捕获并修复 7 项真实运行问题（多阶段 token 截断、非末层误跑完整冒烟、并行轮次与返工上下文截断、全量清单行号诊断、末层先验自检与单轮批量 `edit_file`）。
- **双轨自适应路由、L1/L2 重复失败评审甄别与 Gemini 3.5 Flash 实测（`0a51e76`..`e8616e9`）**：
  - 新增零 LLM 确定性复杂度路由器（`lib/agentic/complexity-router.mjs`）与 `POST /api/projects/:id/assess-complexity`：简单任务自动走 `simple` 单 Dev 精简轨（保留三席 `meeting` + 单 Dev 直连编码 `single_dev_direct`、`small-zero-dep` 80 调用 / 30 分钟）；复杂任务自动走 `complex` 多 Dev 并行复杂轨（`medium-modular` + 多 Worktree 并行单 Dev 子工作流 `multi_dev_parallel`，预算上限拉升至 260–600 调用、56–120 coding turns、5–8 尝试与 60–120 分钟超时）；
  - Studio 前端启动弹窗、运行态顶栏与 `intake`/`coding` 检视器全面如实区分双轨徽章、评分依据、人工覆写/降级告警、编码模式与实时预算进度；
  - L1/L2 连续两轮一致失败在判定 `stalled` 前允许 1 次有界升级至 `review` 甄别 `verification_gap` 与 `code_defect`；
  - 兼容 Gemini 3.x OpenAI 协议 `extra_content`（`thought_signature`）与 `LLM_REASONING_EFFORT`，并修复浏览器冒烟与 E2E 因 `networkidle` 导致的 SSE/轮询超时；
  - 经用户授权实测 `gemini-3.5-flash`：`01-light-crud`（`simple` 轨）首轮一次收敛封包（39/80 调用、327s、ZIP SHA-256 `2261fec6...`），`02-stateful-workflow`（`complex` 轨）一次跑通多 Worktree 并行编码与冒烟并在 `api_test` 由 AST 门禁诚实拦截空洞断言。
- **`v1.0.0` 发版待决**：合入 `main` 后在常规 Windows 桌面会话（`WinSta0\Default`）执行一次不带 `--local-runtime` 的完整 MXC 冷启封包复验并补齐团队人工访谈记录，随后打 `v1.0.0` 标签。

## [v0.3.0] - 2026-12-09

冲刺里程碑版本：完成阶段 1（F 质量门禁与文档治理）与阶段 2（A1–A7 编排核心重构、共享拓扑 DAG 调度、SQLite 关闭排空、自检修真与前后端契约/前端拆分），并完成 B 复验阻塞收口。
