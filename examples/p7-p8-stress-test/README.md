# P7 / P8 压测记录与独立复验工具

本目录汇总两道压测题的结论、证据口径，以及**整理进仓库的交付源码、随包单测与独立复验工具**。**不是** `-delivery` 成功交付案例：P7 取得正式 ZIP；P8 终态为 `failed` / `quality_gate`，正式可下载 ZIP 未提供。除默认流程外，其余结果均为「复现组员跑法、非默认流程」，**不能**当作平台默认流程的验收结果。

## 基线与范围

| 项目 | 值 |
| --- | --- |
| 本地压测基线 | `4ebba041`（`stress-test-project-catalog.md` 自称 `a3ea6185`，以实际 `git rev-parse` 为准） |
| 汇总分支基线 | `origin/main` 的 `944af236`（仅 fetch，未改动平台代码） |
| 应用形态 | P7 `ts-npm-sdk` / `package-contract`；P8 `node-mcp-bot` / `bot-mcp` / `http-process`，`effectiveRuntimeMode=native` |
| 本地服务 | `http://127.0.0.1:4317/`（默认实例）；P8 补丁复跑用 4318 独立实例与独立数据目录 |
| 模型 | `deepseek-flash`（环境默认）；P7/P8 复跑把 `coding` 角色改绑 `deepseek-v4-pro` |
| 题卡 | `stress-test-project-catalog.md` 的 P7（优惠券计价 SDK）、P8（Webhook / MCP 服务） |

## 结果速览

| 题目 | 流程 | 终态 | 正式 ZIP | 独立复验 |
| --- | --- | --- | --- | --- |
| P7 默认 | `standard`（10 节点） | `failed` / `design_review` | 未提供（DR-04 要求无 UI SDK 提供 `uiFlows`） | 不适用 |
| P7 复跑 | `fast` + `coding=deepseek-v4-pro` | `completed` | `delivery.zip`，119117 字节，SHA-256 `4470b68e0d99ec78e63f883e2001d8a6b400605e513161c384a31c1b71b2dfe9` | `npm test` 25/25，独立埋雷 6/6 |
| P8 默认 | `standard` | `failed` / `design_review` | 未提供（`FEAS-HTTP` 与同轮评审报告结论冲突） | 不适用 |
| P8 复跑 | `fast` + 本地确定性补齐 + 合成测试密钥 | `failed` / `quality_gate` | **未提供**（封存元数据 127046 字节，但 `download` 返回 409） | 候选源码 `node --test` 22/22，独立埋雷 10/10 |

## 本目录内容与源码来源

| 文件 | 来源 | 说明 |
| --- | --- | --- |
| `p7/package.json`、`p7/src/index.mjs`、`p7/tests/sdk.test.mjs` | P7 正式 `delivery.zip` 解压后的 `package.json` / `src` / `tests` | 运行 `8fbae3e0-…`，候选提交 `695733b308f7d66c5fef20411dcd01fc6397309e` |
| `p8/package.json`、`p8/src/server.mjs`、`p8/tests/server.test.mjs` | P8 失败运行的候选源码 checkpoint 导出（3 文件） | 运行 `f399ec44-…`，候选提交 `856e949855a8811b05c9846717c04ca15bb8bcba`，**不是 ZIP 成品** |
| `verify-p7.mjs`、`verify-p8.mjs` | 本机独立复验脚本参数化改造 | 不引用随包测试，可对本目录源码直接运行 |

- P7 原始 ZIP：`delivery.zip`，119117 字节，SHA-256 `4470b68e0d99ec78e63f883e2001d8a6b400605e513161c384a31c1b71b2dfe9`。P8 只有封存元数据（127046 字节，SHA-256 `def35848f5404943f270308561970d00459072d74e37937c22cf929592f7c8b8`），`download` 返回 409，**没有可下载 ZIP**。ZIP 二进制本体与含 `runId`、内部路径、哈希的 `delivery/*`、`docs/*` 运行输出不提交，与已合入案例的做法一致。
- 为满足 `scripts/lint.mjs` 对变更文件「零告警」的要求，两份 `src` 做了**等价整理**：删除未使用的 `textResponse` / `finalSubtotal`，把权重排序、尾差补齐、上限截断、最优券组合、退货项校验、请求体读取、Webhook 验签与事件处理等分支抽成独立函数，未改变任何计算顺序、状态码、错误文案或业务分支。共消除 8 条 lint 告警（6 处 `complexity` 超限、2 处 `no-unused-vars`）。整理后复跑随包单测仍为 P7 25/25、P8 22/22，独立复验仍为 6/6、10/10，与整理前一致。
- `p7` 与 `p8` 各自的 `package.json` 只是原交付包的清单，便于 `node --test` 复验；不影响仓库根 `package.json` / `npm ci`。

## P7：成功运行与干净目录复验

- 运行 ID `8fbae3e0-3d10-4124-a0b3-a90a74b50cd4`，约 8.5 分钟，107 次调用（99 次 `deepseek-v4-pro`、8 次 `deepseek-flash`）；候选提交 `695733b308f7d66c5fef20411dcd01fc6397309e`。
- `fast` 是平台内置开关（`complexity-router.mjs` 的 `design_review: workflowTemplate !== 'fast'`）；`ts-npm-sdk` 不触发 spec 侧 HTTP 计划冻结，任务计划走模板 `STACK_PLAN_PATHS`，避开了先前 `writePaths` 与自检契约冲突。
- 平台内验收链：编码自检通过（3 文件、577 SLOC、单测 25 通过）；静态规范 0 严重违规 / 1 警示；接口与契约验收 1 通过；`e2e_test` 按「通用工具库 / SDK 包」**诚实跳过**，不是假通过；独立代码审查 4 分片无阻塞；原子封存后全新空目录解包冷启与双套件复验通过。
- ZIP 解压到全新空目录后 `npm test` 25 通过 / 0 失败 / 0 跳过 / 0 空用例，`npm run check` 通过；`verify-p7.mjs` 不引用随包测试，固定随机种子 `20261225` 直接调交付包导出函数，6 项全 PASS：折后门槛防作弊、1000 组随机金额尾差守恒与行实付非负、互斥组确定性与 `autoPickBest` 同价一致、分次退尽与退尽后抛错及配置快照隔离、入参深度冻结、非法输入全部抛结构化错误。
- 未覆盖/不适用：纯函数 SDK 无共享状态，并发项不适用；Codex 原生 Agent、真实浏览器 E2E、Docker 复验均未提供或未验证；1000 组随机压测属平台自述范围外，仅作独立验。

## P8：越过 spec 门禁后仍被质量门禁拦截

- 运行 ID `f399ec44-2ea2-4dc6-8867-4968222fc64a`，105 次调用（87 次 `deepseek-v4-pro`、18 次 `deepseek-flash`），编码 3 轮、节点恢复 3 次、人工裁决 0 次。
- **默认与提示词路线判死**：`design-review.mjs` 的 `resolveNormalizedTestPlan` 丢弃不合规用例后置 `invalidBusinessCases: true`，`freezeBusinessContract` 把它传播成 `invalidCases: true`，`validateBusinessContract` 于是把整批（含合法用例）判为无效。从 `spec` 带精确反馈重试 10 轮、并把 `spec` 角色换成 `deepseek-v4-pro`，失败点仍在 `TM-001 / TM-002 / TM-005 / TM-006 / 业务需求缺少对应矩阵行` 之间来回。
- **本机补丁（均已还原，未进仓库）**：① 按平台自身规则确定性补齐验收计划（剔除 `UNLINKED` 行、补缺行、按 `spec.apiRoutes` 派生业务用例）；② 给 `startNativeHttpRuntime` 注入合成 `WEBHOOK_SECRET` 并只放行该键。原因：候选服务按题卡在缺 `WEBHOOK_SECRET` 时 fail-closed 退出，而平台验收运行器既不给 `extraEnv`、又过滤键名含 `KEY|TOKEN|SECRET|PASSWORD` 的项，导致 `/healthz` 探活 0/1、业务用例全未执行。
- 补丁后从 `api_test` 恢复，真实执行 **18 通过 / 0 失败**；`releaseVerification.status=checks_passed`、`coldStart` HTTP 200 / `terminationConfirmed` / `sourceUnchanged`；`e2e_test` 按「机器人 / MCP 工具服务」跳过。
- **终态 `failed` / `quality_gate`**：`交付已拦截，未通过「核心需求验证」。缺失必测矩阵项：TM-002 签名不匹配或缺失签名头、TM-003 时间戳偏差超过 300 秒、TM-008 写操作缺少或使用无效 confirmationToken、TM-010 请求体超过 1 MiB、TM-011 畸形 JSON、TM-012 重启后已消费 deliveryId 与令牌不可重放、TM-NFR-001 …`。这是平台正确拦截：确定性补齐的 17 条用例全部退化为 `GET /tools` 的 200 探测，`matrix-gap.mjs` 明确禁止「仅向无关用例代填标签」；独立代码审查 Agent 也如实指出用例退化与「确认令牌的签发入口缺失」。**未再打补丁去糊该门禁**。
- 封存阶段算出交付包元数据（`…f399ec44-delivery.zip`，127046 字节，SHA-256 `def35848f5404943f270308561970d00459072d74e37937c22cf929592f7c8b8`，23 文件），但 `lifecycle-runner.mjs` 只在 `completed` / `verifying_archive` 时写盘，`/automatic-delivery/download` 返回 409「该交付尚未通过完整验收与干净目录复验，不能下载正式源码包」。**元数据不等于 ZIP 成品**。

## P8 可复验成果（不冒充 completed ZIP）

候选提交 `856e949855a8811b05c9846717c04ca15bb8bcba` 的 3 个文件（`package.json`、`src/server.mjs`、`tests/server.test.mjs`）导出到全新空目录后：`node --test` **22/22 通过**；`verify-p8.mjs` 真实启动服务、真实发 HTTP 请求并真实杀进程重启，**10/10 PASS**：原始字节验签与篡改字节、±301 秒时间戳、`<!-- taskflow-bot -->` 防循环、确认令牌缺 / 篡改 / 重放、1 MiB 与畸形 JSON 与脱敏、6 并发 `deliveryId` 幂等、重启后 `deliveryId` 与令牌不可重放、只读工具直连、缺密钥 fail-closed。

- **A 表业务 Bug（1 个）**：`POST /tools/confirm` 对无 `ticketId` 的 `ticket.create` 签发令牌返回 `500`。根因是 `confirmation_tokens.targetTicketId TEXT NOT NULL` 与 `handleToolConfirm` 传入 `args.ticketId || null` 冲突；随包 22 个单测与平台 18 项探测用例都没覆盖。脚本中以「④a 签发入口业务 Bug 复现」明确标注，不写成业务验收通过。
- **B 表平台问题**：验收运行时密钥注入死锁；spec 侧整批用例判无效且模型不收敛；`quality_gate` 与独立审查本次均正确发挥作用，未伪造通过。默认流程下 P8 原有的 `FEAS-HTTP`、spec 侧 HTTP 计划冻结、DR-04、`writePaths` 冲突、PRD 语义误报、Flash 编码空转等问题依然存在，复跑只是绕开，不是修复。
- **C 表跳过 / 未提供 / 未验证**：正式可下载 ZIP 未提供；`e2e_test` 按形态不适用/跳过；Docker、真实浏览器 E2E、Codex 原生 Agent 未提供或未验证；人工干预为节点恢复与补充说明，PRD 审批在 `fast` 下自动跳过。

## 复验工具用法

两个脚本都不引用交付包自带测试，默认直接复验本目录整理好的源码，开箱即可运行：

```bash
# 随包单测（各自在子目录内跑，与 ZIP / 候选导出结果一致）
(cd examples/p7-p8-stress-test/p7 && node --test)   # 25/25
(cd examples/p7-p8-stress-test/p8 && node --test)   # 22/22

# 独立复验：固定随机种子的函数级埋雷 + 真实 HTTP 黑盒
node examples/p7-p8-stress-test/verify-p7.mjs       # TOTAL 6 PASS 6 FAIL 0
node examples/p7-p8-stress-test/verify-p8.mjs       # TOTAL 10 PASS 10 FAIL 0
```

若要用本机原始 ZIP 解压目录 / 其他候选导出目录复验，可用环境变量或第一个参数覆盖默认值：

```bash
P7_SRC=/path/to/unzipped/src/index.mjs node examples/p7-p8-stress-test/verify-p7.mjs
P8_CANDIDATE_DIR=/path/to/candidate-verify node examples/p7-p8-stress-test/verify-p8.mjs
```

`verify-p7.mjs` 固定随机种子 `20261225`，直接调用交付包导出函数；`verify-p8.mjs` 会自动挑选空闲端口、设置合成 `WEBHOOK_SECRET` 与临时 `DB_PATH`、启动 `node src/server.mjs`、执行用例后清理进程与临时目录；输出 `TOTAL 10 PASS 10 FAIL 0` 即复验通过（其中一项是业务 Bug 的确定性复现，不代表业务验收通过）。

## 用量与成本

| 范围 | 调用次数 | 输入 token | 缓存命中 | 输出 token | 空闲估算 | 高峰估算 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 全部 8 个运行 ID | 452 | 4,675,968 | 2,433,920 | 369,465 | ¥8.23 | ¥16.47 |
| P7 成功单轮 | 107 | 1,279,730 | 636,928 | 45,340 | ¥3.32 | ¥6.64 |
| P8 补丁复跑 | 105 | 1,077,721 | 584,448 | 109,487 | ¥2.92 | ¥5.85 |

单价按 DeepSeek 官方人民币价（元/百万 tokens）：`deepseek-flash` 空闲/高峰 未命中输入 1/2、缓存命中 0.02/0.04、输出 4/8；`deepseek-v4-pro` 4.5/9.0、0.15/0.30、13.5/27.0。以 DeepSeek 后台实际账单为准。

## 边界声明

- 本 PR 只新增 `examples/p7-p8-stress-test/` 下的文档、源码、单测与两个复验工具，**不改平台源码、不改门禁、不放宽任何验收规则**；本机 4 处临时补丁已用备份还原，`git status` 干净。
- `.env`、API key、运行凭据、`data/`、ZIP 二进制本体、含 `runId` 与内部路径的 `delivery/*` 与 `docs/*` 运行输出**均未提交**；`p8` 源码是失败运行的候选 checkpoint，不是 `completed` 交付包。
- 平台 Bug 的现象 / 位置 / 严重级别草稿与逐运行日志摘要在本机记录中，未直接提交到仓库；是否登记为 GitHub Issue 由团队按分工文档的流程决定。
