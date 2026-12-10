# 旧质量评估样本归档

[源目录快照](quality-benchmarks-a978ea8.zip) 来自 `a978ea8`，保留 `examples/quality-benchmarks/` 下 17 个已跟踪文件的原始内容和目录结构。逐文件与 Git 对象核对通过。

SHA-256 `0e219235641987e831d530055d63927e3a2a592ae40e7f2933f2613b35873487`

现行平台代码、启动脚本及测试无该目录的运行时依赖。历史任务材料中的路径用于追溯对应版本。

## F8 引用核对

- 删除 `ProjectStore.getPersistedSimulations`。存储回归用 [现行持久化读取](../../lib/core/store.mjs) 核对旧模拟记录仍能读取，保留其他旧断言。
- [模型客户端](../../lib/agentic/llm.mjs) 仍调用 [Codex 适配器](../../lib/core/codex-provider.mjs)，[Agent 配置](../../lib/core/agent-settings.mjs) 也保留本机登录探测与历史绑定。现有代码中的这些运行时引用均有调用链。前端退役入口与后端兼容路径分别核对。
- [Windows 沙盒适配](../../lib/runtime/windows-sandbox.mjs) 的 CLI 版本检查和进程环境属于现行执行器入口。
