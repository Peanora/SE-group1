# 用一句话交给 Agent，按证据验收

在桌面版「自动」模式直接发消息即可。程序运行、协作和验收都在原会话。原生 Codex 与自研 API Agent 使用相同的文件、计算、执行、浏览器、协作及验收工具。可以统一选一个执行方，也可以在「配置协作模型」里把研究、分析和复核分别交给不同服务。

## 先试一次

打开「本轮设置」，点击「检查运行环境」。看到 Node 和 Python 版本后，可以选一项试做。检查本机环境不需要模型请求。实际发送前看输入框下方的服务与用量。

| 场景 | 发给 Agent 的话 | 交付时可以查什么 |
| --- | --- | --- |
| 修复代码 | 打开这个目录，先跑原始的 Node 测试，修好错误再跑一次。只给我修改后的源码。 | 初次失败的堆栈、最终测试结果、两版文件摘要 |
| 数据清洗 | 把原表按部门汇总为费用表，负数代表退款。用 Python 计算，每个部门独立对账，生成 Excel。 | 脚本、输入摘要、实际行数和逐组合计。可由 Python 生成中间文本，再用表格工具创建 Excel |
| 多人交接 | 请安排两位协作者。第一位从原件中提取统计并生成 JSON，第二位在它完成后读原件与成果逐项核对，有问题就退回。 | 依赖关系、候选稿及纳入记录、复核者实际读取的版本和结论 |
| 网页交互 | 生成一个离线计分板，点加分后能清零，帮我在手机和桌面宽度操作一遍。 | 页面是否报错、点击记录、两个宽度的截图。自动打开页面只能证明页面可用，关键规则要看实际点击结果 |

点击「执行与验收」查看分工、执行和最终检查。若同一输入、命令和验收条件先失败，后来通过最终复验，界面显示前后结果。点「只看异常记录」查看首次错误。点「查看临时程序」可读脚本。完整开发、改写外部仓库及 MCP 调用继续遵守原审批流程。

## 直接用已有测试验收

普通聊天可直接拖入测试文件，点附件上的「用作验收」再发送。标记可在发送前取消。文件名不会自动触发这项交付检查。仅选择你信任的 `node:test` 或 Python `unittest` 文件。需要开启程序运行，且本次允许产生交付文件。按服务设置，模型可以读取附件与失败提示，测试里请勿包含凭据。

例如要求「东架 8 件，西架 12 件。交付 stock.json，字段为 east、west 和 total」，把下面的内容保存为 `stock.test.mjs`，拖入后选作验收。即便文件总数正确，只要两个货架的分配有误，测试仍会失败。

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('逐架核对库存', () => {
  const stock = JSON.parse(readFileSync('stock.json', 'utf8'));
  assert.deepEqual(stock, { east: 8, west: 12, total: 20 });
});
```

平台按原始字节锁定测试，每个验收附件单独在断网副本中运行，副本中只提供该测试和本轮最终交付文件。其他附件与来源目录不会自动放进这个副本。测试文件不能和交付文件同名。失败时交回 Agent 修正，剩余额度不足时保留草稿。程序运行本身不请求模型。修改后的新答复遵守本轮用量授权。

对项目里已有的测试，若 Agent 先用 `node-test` 或 `python-test` 跑了原测试，随后交付同路径的程序，平台会用新程序、保留的测试原件和原依赖再跑一次。测试只覆盖实际挂载过的依赖。不会扫描整个项目并执行所有同名脚本。

| 状态 | 确认范围 |
| --- | --- |
| 已回读文件 | 可读性、内容摘要和版本 |
| 自动检查通过 / 已实测页面 | 列出的格式、程序试跑、页面宽度或交互记录 |
| 原测试通过 | 交付程序已通过本轮实际使用的原测试 |
| 指定检查通过 | 用户给定的验收项全部通过，包括选中的测试附件 |

上面的范围都以记录的检查为准。未覆盖的业务规则仍要另行验证。

## 一条任务怎样执行

1. [会话控制器](../lib/agentic/assistant/hub.mjs)固定工作目录、模型、附件、权限、用量和用户指定条件。文件和工具结果按数据处理。已读取的原件发生变化时，旧结果不能继续交付。
2. 原生 Codex 通过 [app-server 适配器](../desktop/cli/lead.mjs)在回合内请求工具。API Agent 用[结构化回复](../lib/agentic/assistant/protocol.mjs)提交动作，平台把结果带到下一次请求。两条路径都走[同一执行循环](../lib/agentic/assistant/loop.mjs)。一次原生回合可能包含多次内部推理，当前按可观察的回合和托管请求计量。
3. [工具目录](../lib/agentic/assistant/catalog.mjs)按本轮权限返回可用动作。主 Agent 可直接操作，也可按任务依赖分派。程序运行、检查、读取和浏览器实测本身不增加模型请求。工作中如有疑问，在原对话中补充即可。
4. [交付检查](../lib/agentic/assistant/gates.mjs)针对最终版执行。失败信息送回 Agent，在剩余额度内可以改错和重排。超额或停止时保留草稿。完成后，导出还要核对[本地凭据](../lib/agentic/assistant/ledger.mjs)。

## 开发者参考

下方动作由模型生成，普通用户无需输入 JSON。动作对象都在 `actions` 数组里。可用范围由本轮实际授权、输入和程序环境共同决定。

### 执行程序

`discover` 可以返回允许使用的动作、实际启动的解释器、常用 Python 包的发现结果、技能、协作角色和已授权外部工具。包名代表可以被环境找到，实际导入结果以程序运行记录为准。

```json
{
  "tool": "run",
  "command": "node-test",
  "path": "range.test.mjs",
  "paths": ["@/range.mjs"]
}
```

- `path` 指入口，也可用 `script` 写完整临时程序。原件用相对路径，附件用 `attachment:` 前缀，会话成果用 `@/` 前缀。在副本中前缀被去掉，路径重名直接拒绝。只有入口和明确指定的 `paths` 被复制。程序可用 `args`、`stdin`、`expect` 和 `outputs`。参数均按字面值传递。
- `node` 和 `python` 运行完整程序。另支持 `node-check`、`python-check`、`node-test` 和 `python-test`。后四种要求提供文件，不接受额外参数、输入和输出文件。测试框架为 node:test 和 unittest。Node 的语法检查不包含完整 TypeScript 类型检查。
- [运行器](../lib/runtime/isolated-program.mjs)在每次试跑和复验前建立新的断网临时副本。环境隔离自检失败就停止。Windows 使用 MXC，Python 仅识别受支持路径下的独立安装。未开放任意宿主终端、联网安装、Unity 编辑器或通用桌面控制。
- 一次执行默认 20 秒，最多 128 个文件、32 MiB 输入、24 项输出，导入合计最多 8 MiB。可导入声明的 UTF-8 文本及受支持的图片。使用文档工具创建 DOCX、XLSX。只读任务可以在副本里试跑，不能导入结果。可单独关闭执行权限。关闭后仍可使用另行允许的隔离计算。
- 运行记录包含入口、代码摘要、输入文件摘要、退出码、截断显示的参数与输出、产物摘要及耗时。改错不会擦掉原有错误。没有断言和产物的失败临时探针可由相同输入条件下的成功探针替换。已经通过的补充断言和用户验收仍会复验。

### 按能力分配任务

```json
{
  "tool": "route",
  "tasks": [
    { "id": "prepare", "goal": "从原件提取统计", "needs": ["read", "write"], "outputs": ["report.json"], "publish": true, "calls": 1 },
    { "id": "audit", "goal": "对照原件复核每个数字", "needs": ["review"], "after": ["prepare"], "calls": 1 }
  ]
}
```

- [任务图](../lib/agentic/assistant/router.mjs)由主 Agent 管理。节点有 `actions` 时就地运行工具。其余节点按 `needs`、角色、可用执行方、运行环境和历次尝试分配。`executor` 可指定 `native` 或 `managed`。自动选择只能使用本轮已绑定的角色。
- 每轮图中最多 12 个节点，含重排至多 40 次安排，协作者最多 12 项、同时最多 3 项、委派最多两层。所有人共用确认的请求额度。托管主 Agent 为获取分工结果和收尾预留一次请求。原生主 Agent 可在当前回合内接收结果。
- `publish: true` 仅将已核验的指定候选纳入主任务。未选择时可先检查候选再纳入。同名成果不能被另一个候选直接覆盖。子任务看不到其他协作者的私有草稿。
- 重新提交同一个失败节点可调整执行办法，保留尝试历史。成功节点复用，依赖解除后继续。`retry: true` 只在明确失败、有余额且没有复核裁决时允许自动再分配一次。服务回执不明时不自动重发。
- 图中复核者必须检查前置成果，并提交 `{"tool":"verdict","accept":true,"reason":"具体依据"}` 或 `accept:false`。没有读到内容、只取文件摘要、缺少结论或复核后内容变化都会拦截。退回后须保留复核职责和原依赖。人工审批仍由用户决定。委派不等于独立的业务正确性证明。

### 锁定验收

「本轮设置 → 本次单独确认」支持指定验收条件。每个 `required` 项包含文件名及一个或多个检查。下面是几个独立例子。

```json
[
  { "path": "freight.mjs", "cases": [{ "stdin": "17", "stdout": "36" }] },
  { "path": "range.mjs", "test": "range.test.mjs" },
  { "path": "out.csv", "reconcile": { "source": "raw.tsv", "column": "金额", "target": "费用", "groupBy": "部门" } },
  { "path": "result.json", "json": { "keys": ["summary", "count"], "equals": 7 } }
]
```

原测试和对账来源在确认时按内容锁定。程序用例比较实际标准输出，忽略行尾格式和末尾单次换行。可用 `args` 传参。每个程序可有 1 至 8 组样例。表格分组模式要求每组恰好一行，逐组与总计均核对。成果分组列改名时增加 `targetGroup`。JSON 支持嵌套字段或用空数组核对整个值。详细规则见[验收条件解析](../lib/agentic/assistant/criteria.mjs)。

普通聊天中没有预填条件时，平台仍执行文件回读、网页检查、程序语法、约定命名的测试和已登记的补充检查。已交付程序相关的试跑、直接生成且仍被采用的产物和完整纳入的候选程序会在交付前复跑。没有客观标准的描述性问答只能确认已回复。文件格式正确也不能证明所有业务含义正确。

## 复现评测

在仓库根目录执行。两次指定相同种子，普通聊天和预设验收使用相同输入。默认运行不会发出真实模型请求。实际运行程序和浏览器检查需要已配置的本机隔离环境、可用 Python 和 Edge。桌面端会尝试定位已安装的 Codex，单独运行命令行评测时需指定支持 MXC 的程序。下例适用于安装了 Windows 版 Codex 的电脑。

```powershell
if (-not $env:EXECUTION_SANDBOX_EXE) {
  $install = (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation
  $env:EXECUTION_SANDBOX_EXE = Join-Path $install 'app\resources\codex.exe'
}
npm run desktop:test:core
npm run benchmark:core -- --seed 283107491 --profile chat
npm run benchmark:core -- --seed 283107491 --profile locked
npm run benchmark:controls -- --seed 19661229
```

[题目与独立检查](../scripts/core-bench/cases.mjs)覆盖流水分组、Word 和 Excel、区间算法、跨天时间、网页游戏、跨角色交接、购买规则和乱序事件。每次使用新的临时目录。可用 `--out` 指定根目录。最终查看 `summary.md`、`summary.json` 和各题的 `assessment.json`。[评分器](../scripts/core-bench/runner.mjs)验证输入未被改写，重新打开 ZIP 核对文件和内容，并按题目追加未公开测试。会话完成与评测通过分列记录。

默认 `fixture` 使用预写模型回复，用于验证执行设施。真实模型评测需明确用量授权、选择 `--engine native` 或 `--engine api`、通过 `--case` 指定一道题并通过 `--limit` 限定本次用量。原生使用已登录的 Codex，可选 `--model` 和 `--effort`。API 从进程环境读取 `LLM_BASE_URL`、`LLM_MODEL` 和服务要求的 `LLM_API_KEY`。真实运行前先确认目标服务、隐私范围和额度，不要把凭据写进仓库。各次运行另见[验证记录](VERIFICATION.md)。

### 怎样检验评分器

[`benchmark:controls`](../scripts/benchmark-core-controls.mjs) 只在本地使用预写回复。同一题、同一批原件，先做正确交付，再故意引入一处业务错误。程序分别在普通聊天和预设验收下执行，记录正例和反例的运行编号与判定位置。

- `delivery` 表示工作台在交付前就按指定条件拦截。
- `grader` 表示工作台允许导出，评测程序对 ZIP 追加了独立检查后才发现错误。日常聊天没有题库评分器，用户不会自动得到这些额外保障。
- 没有通过的正例、没有成功注入的错误及与预期无关的执行故障均计为实验失败。核对 `controls.json` 里的 `ok`、`stage`、`positiveRun` 和 `challengeRun`。每个样例的完整运行记录在相应子目录。
