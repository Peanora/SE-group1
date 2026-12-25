# 账单清洗、核销与对账 CLI

Node.js 22 ESM，直接运行，无需安装依赖：

```sh
node src/cli.mjs --orders orders.csv --payments payments.json --out out
# 等价的位置参数形式
node src/cli.mjs orders.csv payments.json out
node src/cli.mjs --help
```

订单 CSV 必须有 `orderId`、`orderTime` 和 `amount`（元，最多两位小数）或 `amountCents`（整数分）列。日期使用 `YYYY-MM-DD` 或带时间的 ISO 风格日期。订单号始终按文本保存，包括前导零和超长数字。空白行跳过；缺字段、非法日期、非法金额及列数不符的记录写入异常文件。CSV 异常的 `lineNo` 是表头后从 1 开始的**物理行号**，跨行记录按起始行定位。

支付 JSON 是数组或 `{ "payments": [...] }`，每项需要 `paymentId`、`paymentTime`、`amount`（元）或 `amountCents`（分），可选字符串数组 `orderIds`。支付异常的 `lineNo` 是从 1 开始的数组序号。支付按 JSON 顺序处理；每笔先按 `orderIds` 的顺序匹配，再按订单时间、CSV 行序 FIFO 分配余额。负数支付冲抵已核销金额，先显式订单再 FIFO，最多冲抵到零。相同 `paymentId` 和金额的有效后续记录被忽略；同 ID 不同金额为致命错误，即使其中一条记录的日期无效或缺失。日期无效的同金额记录仍写入异常明细。超出可分配订单的支付余额不会制造负的订单余额。

输出目录中生成：

- `summary.json`：固定键序的整数计数。`ordersTotal` 只计有效订单；`paymentsTotal` 计有效支付记录（含被去重的记录）；`paymentsApplied` 计至少应用到一笔订单的唯一支付；`refundsApplied` 计至少冲抵一笔订单的退款。
- `reconciled.csv`：按订单号文本、CSV 行序稳定排序，列为 `orderId,orderAmountCents,reconciledCents,remainingCents,status,paymentIds`；状态是 `FULL`、`PARTIAL`、`UNMATCHED`。
- `anomalies.json`：按文件、行号和错误码稳定排序的数组，包含 `file`、`lineNo`、`reasonCode`、`reason`、`raw`。

退出码 `0` 表示全部成功，`2` 表示有可隔离异常但结果已完整生成，`1` 表示致命错误。致命输入错误不会发布本次结果，已有完整结果保留。输出先写入同目录临时文件，再原子重命名；输入文件仅以只读方式打开。

验证：`node --check src/cli.mjs` 和 `node --test`。

## 交付与复验

[原始需求](requirements.md) · [独立契约](contract.json) · [外部黑盒复验](verify.mjs)

从本目录使用 Node.js 24 执行以下命令，不调用模型。测试会在临时目录生成合成账单。

~~~sh
node --test tests/cli.test.mjs
node verify.mjs
~~~

2026-12-25 在 Windows 上使用 Node.js 24.16.0 验证。示例单测 6/6，外部黑盒 11/11，使用本次运行所用的增强版 CLI 验收引擎重放契约 13/13。仓库基线的引擎尚不支持 repeatLine、repeatCompare、unchangedTree 和 jsonRows 等字段，不能用它复现全部契约。上面两条命令独立可用。

Taskflow 自动识别为 node-ts-cli，fast 流程在 DeepSeek 工具请求 JSON 解析失败后，由原生 Codex gpt-6-sol medium 从编码节点恢复。第一轮审查发现无效日期能掩盖同一支付 ID 的金额冲突，自动返工后先判冲突再隔离脏记录。更新独立验收引擎后，人工从原候选的验收节点恢复。自动修订移除了错误要求脏行不得输出警告的断言，保留退出码、行号和输出文件校验。最终审查无阻塞，平台正式 ZIP 解压复验 13/13。外部复测 100000 笔订单合计 12300000 分，采样复跑 585 ms，峰值工作集约 129.62 MiB。

- 运行编号 2ca94e0d-8099-45eb-a1a7-49b5af1f937c
- 平台候选 4df4d38c962c84dc1691af1120a8256c6e65d968
- 原始 ZIP SHA-256 9c93daa2a6cba92b98056ca6d0599d815bf3971d7434bbac9c91790c38b6dffd
- 平台累计 15 次模型调用，9 个原生回合，1 次用量未知，已统计输入 1246665、输出 88091 tokens，耗时 1956.363 秒。

示例为满足仓库复杂度检查拆分了日期、CSV、核销和支付校验等函数。上面的哈希仅标识历史交付包。示例未包含平台补丁、用户输入或运行目录。
