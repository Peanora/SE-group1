# 当前实现结构

本机服务由 [server.mjs](../server.mjs) 装配。项目的 HTTP 入口分别连接[项目路由](../lib/server/routes-projects.mjs)和[交付路由](../lib/server/routes-agentic.mjs)。工作台通过 [React 入口](../frontend/studio/App.tsx) 展示运行状态。

[交付编排](../lib/agentic/delivery.mjs) 调用[模型适配](../lib/agentic/llm.mjs)、[编码](../lib/agentic/coder.mjs)和[验收](../lib/agentic/acceptance.mjs)。项目记录的存储和索引分别位于 [store.mjs](../lib/core/store.mjs) 与 [sqlite-store.mjs](../lib/core/sqlite-store.mjs)。

HTTP 与 SQLite 验收使用平台的 Node 测试进程。[浏览器用例编排](../lib/agentic/acceptance/playwright-agents.mjs)通过[官方测试 MCP 服务](../lib/agentic/acceptance/playwright-session.mjs)分别执行计划、生成和失败现场调试。[Playwright Test 运行配置与报告读取](../lib/agentic/acceptance/playwright-native.mjs)供正式验收和[交付包复验](../lib/agentic/delivery/archive.mjs)共用。每条浏览器用例通过原生夹具获得独立数据库和浏览器上下文。

## 需求与设计

[会议记录](../lib/agentic/nodes/meeting-evidence.mjs)同时保存可阅读的 PRD 和结构化需求规格。审批、设计节点输入以及交付包使用同一轮记录。[本地转换](../lib/agentic/spec/requirements.mjs)只读数据，浏览器、[命令行](../scripts/derive-design.mjs)和控制器共用这套函数。功能条款形成逻辑模块。场景形成应用服务，服务按明确引用依赖一个或多个模块。场景步骤决定交互顺序。验收标准形成前提、触发和预期结果，非功能需求形成质量约束。

[设计节点](../lib/agentic/nodes/spec.mjs)和存量仓库流程复用[版本核对与条款映射](../lib/agentic/spec/design-basis.mjs)。原文登记时保留原文中的显式编号，讨论模式由详细设计返回对应的 PRD 编号。缺失引用保留待核对状态。只有详细设计阶段确定具体路由和数据结构。

[全流程 DAG 画布](../frontend/studio/dag/DagCanvas.tsx)按[调度拓扑](../lib/agentic/workflow/topology.mjs)和执行节点记录展示进度，支持缩放语义精简与关键路径切换。新建项目的验收处理器依次执行 HTTP、浏览器和审查。需求规格只显示文档状态，重试来源不明确时只显示目标。[任务编排视图](../frontend/studio/TaskDagView.tsx)整合全流程 DAG、甘特排期、任务清单与文档，用例靠显式编号关联。

## 运行与恢复

- [会议](../lib/agentic/nodes/meeting.mjs)把原文片段、各席提案、交叉质疑、表决与 PRD 基线交给[会议视图](../frontend/studio/MeetingRoom.tsx)。后续每步按本次分工取用已定范围、排除项和验收条件。
- [检查点](../lib/agentic/delivery/checkpoint.mjs)绑定候选提交、源码指纹、测试策略和脚本。中断时保留增量提交、未完成任务草稿和已经调试的场景。重做接口测试会复跑下游，重做浏览器测试可保留同一版本的 HTTP 结果，仅重做审查可复用两类测试记录。已交付版本另开迭代。
- [接口夹具](../lib/agentic/acceptance/harness-source.mjs)向断言提供应用的原始 Cookie 名与属性，传输时沿用运行时的隔离前缀。重启保留当前作用域，重置更换作用域。独立执行统计每个用例的请求数、时延以及未执行项。
- [节点详情](../frontend/studio/NodeInspector.tsx)区分上游交接与实际模型请求。近期摘要放在运行记录，较早的摘要进一步压缩。[本机调用记录](../lib/agentic/delivery/prompt-archive.mjs)按运行保存压缩后的脱敏文本，读取时校验指纹。完整记录可能仍含需求内容，不应将数据目录上传或对外共享。
- [发布检查](../lib/agentic/delivery/release-policy.mjs)汇总单元、HTTP、桌面端到端、干净目录复验、核心需求与审查结果。解压复验失败会撤销交付资格。零模型复验会同步报告、运行记录及归档校验值。

版本演进和已替换设计见[历史设计说明](archive/PROTOTYPE-before-sprint.md)。
