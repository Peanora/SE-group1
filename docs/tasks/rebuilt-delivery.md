# 需求到源码的自动交付

工作台「自动开发并交付」和 `npm run delivery` 使用同一执行器。目标为明确需求的小型本地 Web 项目，一次授权内完成设计、真实编码、独立验收、审查返工及可复现交付。当前目标程序使用 Node.js、原生页面和可选 SQLite。更早的计算器实跑与任务看板失败均属于历史版本。

| 阶段 | 交接内容及完成条件 |
| --- | --- |
| 需求输入 | 冻结项目的来源代数、原文摘要和一次授权。Windows MXC 预检通过后派发。 |
| 设计与规划 | 设计 Agent 逐条引用原文，给可观察的验收条件，产出有明确依赖与需求关联的任务。平台校验覆盖和执行顺序后固定设计摘要。 |
| 实现与自检 | 编码 Agent 依次执行任务。平台限制文件范围，建立父子 Git 提交，运行项目的真实 Node 测试以及 HTTP 启停检查。 |
| 独立验收 | 固定清单由平台提供，或由独立 Agent 根据原文和设计制定。平台执行 HTTP、Edge 与项目产物检查，失败证据进入返工。 |
| 独立审查与返工 | 同版业务测试通过后，独立 Review 核对源码。新意见要关联设计需求和当前源码，旧意见按编号逐条复核。修订后的候选重跑当前固定清单并再次审查。 |
| 封存与交付 | 生成绑定需求、清单和候选的 ZIP。在空目录解包运行普通 `npm start`，验证首页、正常停止及全套清单。全部通过后开放下载。 |

工作台把 SQLite 检查点作为新版运行的权威状态。模型请求和受控进程操作先记录意图，阶段完成后保存回执。重启核对已完成的证据，仍有不确定操作的运行进入待核对。本版采用本机单控制器和顺序任务执行。历史规划与旧版候选记录继续读取。

设计交接与不可变执行版本参照同学项目的架构说明。独立业务校验参照 ARC-Bench 的可运行应用与外部 Playwright 套件分离。平台复用本仓库的隔离、Git、HTTP、Edge、归档和模型回执模块。 [同学项目架构](https://github.com/ycwang-April/SE-TeamPrjoect/blob/main/workflow-orchestrator/docs/DESIGN-ALIGNMENT.md) · [ARC-Bench](https://github.com/code-philia/arc-bench#arc-bench)

## 操作

本机需 Node.js 22.21 或以上、Git、Windows MXC 和 Edge。工作台使用本机 Agent 角色配置。命令行需明确确认该次模型调用，可选提供固定独立清单和公开实现契约。

```powershell
npm run delivery -- start --requirements examples/calculator-delivery/requirements.md --contract examples/calculator-delivery/implementation-contract.md --acceptance-plan examples/calculator-delivery/acceptance-plan.json --env-file .env --confirm-model-usage

npm run delivery:verify -- --archive PATH/TO/delivery.zip --run PATH/TO/run.json
```

`--output` 指定运行或复验目录。`npm run delivery -- status --run PATH/TO/RUN` 读取已提交的运行检查点。`start --legacy` 保留旧版命令行行为。

可用 `npm run delivery:test` 执行离线模型回归。在已配置 `EXECUTION_SANDBOX_EXE` 的 Windows 上设置 `TASKFLOW_TEST_REAL_SANDBOX=1`，启用真实 Git、HTTP、Edge、目标项目测试和 ZIP 冷复验。
