# Taskflow SE 平台量化评测与机制对照报告（Benchmark Evaluation）

> **维护人**：E 同学（成员 6 · 独立验收、软工度量与质量评测）  
> **数据口径**：全部数据均来自 `Peanora/SE-group1` 实机运行日志、CI 巡检（`benchmark-patrol-bot`）与隔离目录 ZIP 冷启复验，不包含未实测的推测数字。

---

## 1. 平台能力边界与实机案例实测汇总

| 案例项目 | 应用形态 / 技术栈 | 复杂度等级 | 执行模式与模型 | 代码规模（SLOC） | 关键实测结果 |
| :--- | :--- | :---: | :--- | :---: | :--- |
| **活动报名 / 个人记账 / Todo** | 全栈 Web (`node-zero-dep-web`) | Light / Medium | 托管 / 原生 API | 600–1,400 | CI 巡检与基线交付稳定通过 |
| **共享设备预约与候补调度系统** | 全栈 Web (`node-zero-dep-web` + SQLite) | Complex | `standard` 完整 10 步 | 1,800+ | HTTP 5/5 + 桌面/窄屏 Edge 2/2 + 独立审查 0 阻塞 + ZIP 冷启复验通过 |
| **3D 海滩冲浪游戏** | 网页 3D 小游戏 (`web-canvas-game`) | Medium | **Antigravity (`cli-agy`) 原生编码** | **2,717**（8 文件） | 第 1 轮编码 2,605 SLOC → 独立审查检出 `app.js:253` 最高分持久化真缺陷 → **自动第 2 轮返工修复** → 单测 3/3 + E2E 1/1 + 5/5 独立审查通过 → 封存 353 KB ZIP 并冷启复验 `checks_passed` |

---

## 2. 关键工程机制对照实验（消融与根因分析）

### 2.1 托管大 JSON 编码 vs 原生 CLI 编码（Antigravity `cli-agy` 实测）

| 维度 | 托管模式（Managed JSON 协议） | 原生模式（Native CLI 沙盒落盘） | 根因与工程优化 |
| :--- | :--- | :--- | :--- |
| **大文件任务（2,600+ SLOC）** | 单次输出 23,979 字符 JSON 易出现转义语法错误并触发 `coding_timeout` | 逐文件直接落盘并执行自检命令，**1 Turn 完成 8 个文件** | 已在 `desktop/cli/workflow.mjs` 与 `service-state.mjs` 将工作台编码自动升级为原生 CLI，并将默认超时由 4m 放宽至 15m |
| **托管模式安全守卫** | 未对齐 `agy` 内置工具名时易误触发 `cli_native_forbidden` | 沙盒白名单受控执行，变更通过独立 Git 快照导入复验 | 已在 `desktop/cli/antigravity.mjs` 补全 `view_file`/`write_to_file`/`list_dir`/`run_command` 禁用清单 |
| **模型参数兼容性** | `gemini-4-neon-high` 叠传 `--effort medium` 直接退出码 1 | 自动识别自带档位后缀并省略冲突 `--effort` | 已加入单测覆盖（`tests/e-self-improving-loop.test.mjs`） |

### 2.2 独立代码审查与自动返工闭环（缺陷拦截实测）

在 **3D 海滩冲浪游戏** 实机运行（Run `6871e215`）中：
- **第 1 轮编码自测**：语法 6/6、单测 2/2、静态扫描 0 严重违规、运行时冒烟 HTTP 200；
- **独立代码审查（3 分片并发）**：在业务自测已全绿的情况下，分片 1 独立检出真实状态一致性缺陷——`public/app.js:253` 暂停重开/刷新前未持久化局内最高分，导致下一局低分结算时最高分回退；
- **全自动定向返工**：无需人工介入，系统自动触发第 2 轮编码修复 `public/app.js` 并补充回归用例（单测增至 3/3），随后 5/5 分片审查全部通过。

### 2.3 平台级自我进化闭环（Self-Improving Loop）

- **自动沉淀**：在 `release` 节点结束时，`lib/agentic/memory/self-improving-loop.mjs` 自动从 `psp-postmortem` PIP 建议、高频阻塞缺陷和失败根因中提炼规则，去重写入 `project-memory.sqlite`（同时沉淀本项目库与 `__platform__` 跨项目共享库，按技术栈隔离）；
- **实机验证证据**：Run `6871e215` 交付结束日志实测记录 `memory_feedback_recorded`：**本项目沉淀 6 条，平台共享 5 条（去重跳过 0 条）**；
- **可视化与人工治理**：工作台「交付与复盘」面板新增 `SelfImprovingMemoryPanel`，支持按项目/平台范围筛选、关键词搜索、查看持久化角色会话，并可通过 `POST /api/projects/:id/memory/:entryId/retire` 一键淘汰过时规则。

---

## 3. 持续质量巡检与回归门禁

- **定时 Benchmark 巡检 Bot**：`.github/workflows/benchmark-patrol.yml` + `scripts/benchmark-patrol-bot.mjs` 持续追踪交付成功率、耗时、Token、RTM 覆盖率与质量退化；
- **核心自动化测试套件**：
  - `tests/e-self-improving-loop.test.mjs`（自我进化闭环、去重、淘汰、Antigravity 参数与禁用工具清单、macOS/Windows Unity 6 路径解析）
  - `tests/e-stability-guards.test.mjs`（中间层校验完成保护、Playwright E2E 缺失用例修复）
  - `npm run check`（UI + Server TypeScript + 683 个脚本语法检查）与 `npm run postcheck`（文档断链 0 失效）
