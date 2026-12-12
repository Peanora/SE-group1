# Taskflow 状态与交接

## 当前基线

冲刺任务卡基线为 `62200b9`，分工文档修订至 `a978ea8`。本轮团队实现与验收按各自 PR 的提交和日志汇总。

| 当前入口 | 实现位置 |
| --- | --- |
| 本机服务和路由装配 | [服务入口](../server.mjs) |
| 交付运行生命周期、编排和工作流执行 | [交付服务](../lib/agentic/delivery/service.mjs)、[编排](../lib/agentic/delivery.mjs)、[工作流](../lib/agentic/workflow-engine.mjs) |
| 项目存储和索引 | [项目存储](../lib/core/store.mjs)、[SQLite 台账](../lib/core/sqlite-store.mjs) |
| 模型角色配置和凭据保存 | [角色设置](../lib/core/agent-settings.mjs) |
| 沙盒适配与独立检查 | [平台选择](../lib/runtime/sandbox-platform.mjs)、[验收执行](../lib/agentic/acceptance/runner.mjs) |

## 发布证据

- 阶段版本 `v0.3.0` 已发布，标签指向 `5bb2ac3`。发布条件和证据见[冲刺发布说明](team/release-notes.md)。
- `main` 集成基线 `c602b71` 已纳入 F、A 和 B。[主分支 CI](https://github.com/Peanora/SE-group1/actions/runs/48245393385) 中安装、前后端类型检查、lint 和全量测试通过，157 项中 145 通过、0 失败、12 环境跳过。
- `v1.0.0` 待 C、D、E 集成后复验。本次冲刺最终真实模型运行的编号、耗时、调用次数、ZIP SHA-256 和最终 CI 结果均待登记。过往结果见[历史交接记录](archive/STATUS-before-sprint.md)。

## 已知边界与范围外说明

交付范围为零依赖 Node 小型 Web 应用的自动交付。控制器运行在单机，本地 JSON 为项目主存储，SQLite WAL 提供索引和台账镜像。模型凭据使用本机同目录对称加密以避免明文存储，能读取密钥和密文的主体仍可解密。需求会议使用多角色并发调用。新建项目默认由一名独立审查员在 API 和 E2E 之后审查，每轮一次。

沙盒用例受平台、执行器及 `TASKFLOW_TEST_REAL_SANDBOX` 开关约束。任务卡列出的 12 项跳过是环境相关记录，每次回归按 TAP 日志分别登记跳过项和原因。已实现的接口与浏览器场景用于功能验收，压力与负载测试另需工作负载和独立环境。排程采用完成到开始（FS）关系，本期不建模其他依赖类型。需求到设计的确认由 PRD 和设计评审承担，本期没有单独的 SDR 角色与签核。团队按模块并行开发，并用带记录的异步 PR 交叉评审覆盖本期协作，无单列的结对编程或走查环节。进度用 WBS、甘特图和计划与实际对比，冲刺没有每日采集剩余故事点用于 Scrum 燃尽图。
