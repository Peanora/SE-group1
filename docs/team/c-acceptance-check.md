# 模块 C 验收自查核对表（第四节第 1 步存档）

- **核对日期**：2026-12-10
- **核对范围**：[meeting.mjs](../../lib/agentic/meeting.mjs)、[design-review.mjs](../../lib/agentic/design-review.mjs)、[prompts/meeting.mjs](../../lib/agentic/prompts/meeting.mjs)、[prompts/design-review.mjs](../../lib/agentic/prompts/design-review.mjs)、[prompts/spec.mjs](../../lib/agentic/prompts/spec.mjs)，以及配合接入的 [planning.mjs](../../lib/agentic/planning.mjs)、[nodes/design-review.mjs](../../lib/agentic/nodes/design-review.mjs)、[nodes/release.mjs](../../lib/agentic/nodes/release.mjs)、[Modals.tsx](../../frontend/studio/Modals.tsx)、[api.ts](../../frontend/studio/api.ts) 与团队交付物 [product-brief.md](product-brief.md)。
- **同步纳入交接单**：D5 交接单 `handoff-C-design-review-7categories.md`（PPT09 7 类风险派生自 `risk.mjs`、删除 3 条硬编码默认风险、缺失概率/影响保持 `null`）。

## 一、逐条验收条件核对（C-1 ~ C-7 + C6 + D5 联动）

| 条件编号 | 运行的命令 / 测试名 | 实际输出摘要 | 结论 |
| --- | --- | --- | --- |
| **C-1** | `Select-String -Path lib\agentic\meeting.mjs -Pattern "相比零散文档\|基于本地 Node\.js 原生 HTTP 服务"` | `C1_MATCHES=0`（0 命中） | **达标** |
| **C-2** | `node --test tests/agentic-meeting.test.mjs` (`C1/C-2: normalizeModeratorOutput marks omitted nabcd/personas/scenarios/NFR as missing, renders ⚠ 未提供, and logs Open Issues`) | 模型漏掉 `nabcd` 等字段时 `fieldStatus.nabcd === 'missing'`，PRD 渲染 `⚠ 未提供`，`openIssues` 含对应条目且无旧套话 | **达标** |
| **C-3** | `Select-String -Path lib\agentic\design-review.mjs -Pattern "status: 'pass'"` | `C3_MATCHES=0`（0 命中）；所有检查项均基于输入计算，`DR-06` 强制 `deferred` | **达标** |
| **C-4** | `node --test tests/agentic-design-review.test.mjs` (`C2/C-4/D5-handoff: DR-02 fails when persistence lacks dataModel...`) | `persistenceRequired=true` 且 `dataModel=[]` 时 `DR-02` 为 `fail`；`DR-04` 实检窄屏流；`DR-05` 用 `sanitizePlannedFilePath` 拦截受保护路径；`DR-06` 为 `deferred`；JSON 解析失败判 `verdict: 'incomplete'` | **达标** |
| **C-5** | `node --test tests/agentic-meeting.test.mjs` (`C3/C-5: three seats cast per-requirement consensus votes and opposed items enter Open Issues`) | 会议纪要输出“逐条共识投票表”（同意/有保留/反对），反对票条目 `PRD-002` 自动进入 `prd.openIssues` 并在 PRD 与纪要展示 | **达标** |
| **C-6** | `node --test tests/agentic-design-review.test.mjs` (`C2 parse failure marks design review incomplete; C4/C-6 & C5/C-7 map NFRs into Test Matrix + RTM and render Test Plan Review`) | 每条 `NFR-001`/`NFR-002` 转可测条款（`P95 < 300ms`、`390px 宽度下无横向溢出`）进入 `testPlan.testMatrix`，并经 `appendNfrRowsToRtm` 在 RTM 占独立行 | **达标** |
| **C-7** | `node --test tests/agentic-design-review.test.mjs` (`...and render Test Plan Review`) | 设计评审报告渲染“三、测试计划评审（测试席位核验）”，逐条检查每条 REQ 的 `positive`/`negative`/`boundary` 覆盖与缺失类型 | **达标** |
| **C6（界面）** | `node --test tests/agentic-workbench-browser.test.mjs`（真实 Edge 桌面端测试） | 标准模板下 `#automatic-require-prd-approval` 默认勾选；用户取消勾选后 `#automatic-prd-gate-warning` 立即显示风险警告 | **达标** |
| **D5 联动（D-6）** | `node --test tests/agentic-design-review.test.mjs` + `tests/agentic-risk.test.mjs` | 删掉 `buildDefaultRisks` 后空输入 `risks.length === 0`；分类经 `normalizeRiskCategory` 归一至 PPT09 7 类/未分类；`design-review` 产出的“需求理解偏差”直接喂入 `advanceRiskRegister`，返工 3 轮概率 0.3 → 0.45、RE 重算 1.2 → 1.8 | **达标** |

## 二、问题清单逐项检查

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 数据缺失时用写死的默认值或固定文字伪装成通过/已核验 | **无** | `meeting.mjs` 缺失字段标 `missing` / `⚠ 未提供` 并入 Open Issues；`design-review.mjs` 删除 `buildDefaultRisks`、缺失 P/I 保持 `null`、解析失败判 `incomplete`、`DR-06` 强制 `deferred` |
| 测试被跳过或没有数据时，被算作通过 | **无** | `agentic-meeting.test.mjs`、`agentic-design-review.test.mjs`、`agentic-workbench-browser.test.mjs` 全部 0 跳过；NFR 无测试矩阵映射时 RTM 标 `uncovered`，无执行结果时标 `untested` |
| 随便挑数据充数（如 `slice(0, 3)`、`?? items[0]` 兜底） | **无** | 删除了 `meeting.mjs` 用 `inScope.slice(0, 3)` 编造场景与 `design-review.mjs` 编造 3 条默认风险的兜底 |
| 报告或界面中出现与实际计算无关的固定结论句 | **无** | 摘要与评审结论全部基于真实检查计数、投票结果与覆盖审计生成 |
| 空 `catch` 或吞掉异常后继续标记成功 | **无** | `design-review.mjs` JSON 解析失败显式置 `parseFailed: true` 并返回 `verdict: 'incomplete'`，绝不标记通过 |
| 修改了不属于本模块独占文件清单的文件 | **无（未授权修改）** | C 独占文件外仅协同改了 A 拥有的节点/前端/测试文件与 D 确认的 `planning.mjs` NFR 透传，未触碰 E 的 `reports.mjs` 与 B/F 独占文件 |
| 为了让测试通过而修改或删除了原有测试断言 | **无（反假通过契约升级除外）** | 仅将 `agentic-meeting.test.mjs` 中原先专门断言“旧套话兜底”的 1 条用例升级为断言 C-2 新契约，并将 `agentic-delivery-http.test.mjs` 旧 Mock 补齐 C3/C5 路由与精确调用数 `26` |

## 三、门禁复验结果

- `npm run check`：通过（`ui:typecheck` + `server:typecheck` + 150 脚本 + Markdown 断链 0 个）
- `LINT_BASE=origin/main npm run lint` / `npm run lint`：通过（157 文件，基线由 **86 收紧至 77**，改动文件 0 警告）
- `npm test`：全量 **209 项**通过（197 通过 / 0 失败 / 12 环境跳过）

## 四、剩余待人工补录项

1. [product-brief.md](product-brief.md) 第六节“真实用户调查”中的 **3 份同学/助教访谈记录**必须由真人访谈后手填（严禁 AI 编造）。
2. 模块 C 变更的正式交叉评审记录待 D（`QI-LGTM`）在 PR/复核记录中确认。
