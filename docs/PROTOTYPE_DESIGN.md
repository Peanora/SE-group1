# 当前实现结构

本机服务由 [server.mjs](../server.mjs) 装配。项目的 HTTP 入口分别连接[项目路由](../lib/server/routes-projects.mjs)和[交付路由](../lib/server/routes-agentic.mjs)。工作台通过 [React 入口](../frontend/studio/App.tsx) 展示运行状态。

[交付编排](../lib/agentic/delivery.mjs) 调用[模型适配](../lib/agentic/llm.mjs)、[编码](../lib/agentic/coder.mjs)和[验收](../lib/agentic/acceptance.mjs)。项目记录的存储和索引分别位于 [store.mjs](../lib/core/store.mjs) 与 [sqlite-store.mjs](../lib/core/sqlite-store.mjs)。

版本演进和已替换设计见[历史设计说明](archive/PROTOTYPE-before-sprint.md)。
