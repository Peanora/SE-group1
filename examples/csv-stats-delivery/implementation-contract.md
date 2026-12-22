# 命令行契约

| 需求 | 输入与预期行为 |
| --- | --- |
| REQ-001 | 读取 UTF-8 CSV，首行作表头。rowCount 不含表头，columnCount 为列数，columns 保留列名顺序。支持引号中的逗号和换行。 |
| REQ-002 | 用 --column 或 -c 指定列名。statistics 返回 column、max、min、sum、average。列不存在或包含非法数字时返回错误。 |
| REQ-003 | --help 显示用法。正常结果为标准输出上的 JSON，退出码 0。错误 JSON 写到标准错误，退出码非零。 |

[验收计划](acceptance-plan.json) 保留两批 CLI 用例的全部断言。用例 ID 加入序号以区分两次生成的同名编号。
