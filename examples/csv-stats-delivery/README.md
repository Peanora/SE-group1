# CSV 数据统计工具交付案例

使用 Node.js 22 或 24，无需安装第三方库。从仓库根目录运行以下命令。

```sh
cd examples/csv-stats-delivery
node src/cli.mjs --help
node src/cli.mjs 测试.csv
node src/cli.mjs 测试.csv --column 总分
```

[合成成绩表](测试.csv) 有 24 条记录、17 列。总分最大值 438，最小值 331，合计 9235，平均值约 384.79。可将文件名和列名换成自己的数据，详见[需求](requirements.md)和[命令行契约](implementation-contract.md)。

## 本地复验

继续在案例目录运行。第二条命令复用仓库的 CLI 验收引擎，第三条需要 Python 3，执行后在当前目录生成 blackbox.json。

```sh
node --test tests/cli.test.mjs
node verify-contract.mjs
python verify_stats.py src/cli.mjs
```

| 检查 | 通过数 | 覆盖范围 |
| --- | --- | --- |
| 随包单测 | 11/11 | 解析、统计、命令行进程和错误分支 |
| [CLI 验收计划](acceptance-plan.json) | 21/21 | 两批独立用例合并复验，保留原断言 |
| [外部黑盒测试](verify_stats.py) | 22/22 | 与 Python CSV 解析结果对照，检查数值、中文路径、输出流、退出码及输入文件完整性 |

## 交付过程与边界

2026-12-17，Taskflow 的 fast 流程以 node-ts-cli 原生模式交付。首次编码空闲超时，返工时平台又丢失技术栈，误走 Web 自检。修复恢复参数后从规划重跑。首批 CLI 验收通过 5/12，另 7 项的错误 JSON 空格不匹配。统一格式后第二批通过 9/9，但审查摘要遗漏 CLI 结果，第二批也遗漏部分异常场景。修复平台证据传递和用例复用后，人工追加异常输入回归要求，Taskflow 生成最终候选并通过独立审查。ZIP 在新目录冷启动复验 21/21，与上表契约为同一批用例。

本案例记录有人协助恢复的历史交付。平台修复和原始运行数据未随示例提交，当前分支复验只运行冻结的代码和测试，不调用模型。原运行累计 13 条模型回执，未知用量 0 条。输入 667187 Token，其中缓存 540189，输出 28299。原生会话内部请求次数未知。

- 运行编号 `aec24aef-cf96-4d3e-83c0-66f51d192a8a`
- 候选提交 `1bf388c325e97ff1d5d7b48542437062fdcbb87f`
- 原始 ZIP SHA-256 `fd2f639e328fc3130c77dceae5a2cc003a57b994abca98935d934c6f1ddad24b`

仓库示例将原交付版本的 parseCsv 拆分为引号内外两个读取函数，以符合仓库复杂度限制。上面的哈希仅对应历史 ZIP。
