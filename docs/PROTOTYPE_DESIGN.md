# 当前实现结构

本机服务由 [server.mjs](../server.mjs) 装配。项目的 HTTP 入口分别连接[项目路由](../lib/server/routes-projects.mjs)和[交付路由](../lib/server/routes-agentic.mjs)。工作台通过 [React 入口](../frontend/studio/App.tsx) 展示运行状态。

[交付编排](../lib/agentic/delivery.mjs) 调用[模型适配](../lib/agentic/llm.mjs)、[编码](../lib/agentic/coder.mjs)和[验收](../lib/agentic/acceptance.mjs)。项目记录的存储和索引分别位于 [store.mjs](../lib/core/store.mjs) 与 [sqlite-store.mjs](../lib/core/sqlite-store.mjs)。

HTTP 与 SQLite 验收使用平台的 Node 测试进程。[浏览器用例编排](../lib/agentic/acceptance/playwright-agents.mjs)通过[官方测试 MCP 服务](../lib/agentic/acceptance/playwright-session.mjs)分别执行计划、生成和失败现场调试。[Playwright Test 运行配置与报告读取](../lib/agentic/acceptance/playwright-native.mjs)供正式验收和[交付包复验](../lib/agentic/delivery/archive.mjs)共用。每条浏览器用例通过原生夹具获得独立数据库和浏览器上下文。

## 运行与恢复

- [会议](../lib/agentic/nodes/meeting.mjs)把原文片段、各席提案、交叉质疑、表决与 PRD 基线交给[会议视图](../frontend/studio/MeetingRoom.tsx)。后续每步按本次分工取用已定范围、排除项和验收条件。
- [检查点](../lib/agentic/delivery/checkpoint.mjs)绑定候选提交、源码指纹、测试策略和脚本。中断时保留增量提交、未完成任务草稿和已经调试的场景。重做接口测试会复跑下游，重做浏览器测试可保留同一版本的 HTTP 结果，仅重做审查可复用两类测试记录。已交付版本另开迭代。
- [接口夹具](../lib/agentic/acceptance/harness-source.mjs)向断言提供应用的原始 Cookie 名与属性，传输时沿用运行时的隔离前缀。重启保留当前作用域，重置更换作用域。独立执行统计每个用例的请求数、时延以及未执行项。
- [节点详情](../frontend/studio/NodeInspector.tsx)区分上游交接与实际模型请求。近期摘要放在运行记录，较早的摘要进一步压缩。[本机调用记录](../lib/agentic/delivery/prompt-archive.mjs)按运行保存压缩后的脱敏文本，读取时校验指纹。完整记录可能仍含需求内容，不应将数据目录上传或对外共享。
- [发布检查](../lib/agentic/delivery/release-policy.mjs)汇总单元、HTTP、桌面端到端、干净目录复验、核心需求与审查结果。解压复验失败会撤销交付资格。零模型复验会同步报告、运行记录及归档校验值。

版本演进和已替换设计见[历史设计说明](archive/PROTOTYPE-before-sprint.md)。
