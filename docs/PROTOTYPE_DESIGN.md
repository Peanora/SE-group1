# 当前实现结构

本机服务由 [server.mjs](../server.mjs) 装配。项目的 HTTP 入口分别连接[项目路由](../lib/server/routes-projects.mjs)和[交付路由](../lib/server/routes-agentic.mjs)。工作台通过 [React 入口](../frontend/studio/App.tsx) 展示运行状态。

[交付编排](../lib/agentic/delivery.mjs) 调用[模型适配](../lib/agentic/llm.mjs)、[编码](../lib/agentic/coder.mjs)和[验收](../lib/agentic/acceptance.mjs)。项目记录的存储和索引分别位于 [store.mjs](../lib/core/store.mjs) 与 [sqlite-store.mjs](../lib/core/sqlite-store.mjs)。

HTTP 与 SQLite 验收使用平台的 Node 测试进程。[浏览器用例编排](../lib/agentic/acceptance/playwright-agents.mjs)通过[官方测试 MCP 服务](../lib/agentic/acceptance/playwright-session.mjs)分别执行计划、生成和失败现场调试。[Playwright Test 运行配置与报告读取](../lib/agentic/acceptance/playwright-native.mjs)供正式验收和[交付包复验](../lib/agentic/delivery/archive.mjs)共用。每条浏览器用例通过原生夹具获得独立数据库和浏览器上下文。

版本演进和已替换设计见[历史设计说明](archive/PROTOTYPE-before-sprint.md)。
