# 在 Taskflow 中运行 WebTestBench

这个命令单独评测测试环节。它使用 [WebTestBench 的真实样本和人工标注](https://huggingface.co/datasets/friedrichor/WebTestBench/tree/2feeec346c71f7adb30dff9c64e185bb4cdfc0fe)。开发、自动返工、工作台、SQLite 项目台账及发布流程均不参与。一次结果只说明该题的测试表现。

## 先验证接入

使用 Node.js 22.21 或以上版本和 Microsoft Edge。首次在独立检出目录执行 `npm ci`，其中开发依赖 `fflate` 用于在内存中解包经 SHA-256 校验的样本。已有服务运行时，在另一个检出目录操作，避免重装它正在用的依赖。

```powershell
npm run benchmark:webtest -- --case 0049
npm run benchmark:webtest -- --case 0040
npm run benchmark:webtest -- --case 0042
```

默认 `--smoke` 不读取模型配置，不调用模型。首次需要联网下载题库、样本和 npm 依赖，以后在同一根目录可加 `--offline`。每次均在新临时目录构建，缓存只存放下载的文件和 npm 缓存。应用内容不会写回题库。

| 样本 | 固定脚本的检查 | 完成条件 |
| --- | --- | --- |
| 0049 办公资源预约 | 两次预订同一会议室同一天同一时段，然后在新页面打开预约表单、检查页面 | 复现第二条预约被接受，冲突断言按预期失败，其余两条通过 |
| 0040 团队任务看板 | 创建任务并查见新卡片，检查交互页面 | 两条通过 |
| 0042 多项目看板 | 新建项目并查见项目名，检查交互页面 | 两条通过 |

默认根目录在 Windows 为 `D:\Codex\Taskflow-WebTestBench`，其他系统为 `output/webtestbench`。可用 `--root <目录>` 覆盖。`work/` 存放缓存和独立工作目录，`outputs/<模式-时间-随机串>/WebTestBench_编号/` 存放报告，每次运行保留独立记录。进程使用本机随机端口和临时浏览器上下文，正常退出或取消时回收。并行运行仍会共享处理器、内存、网络和磁盘资源。

只有上述三题启用自动构建。程序固定题库版本、索引哈希和三个压缩包哈希，按样本锁文件执行 `npm ci --ignore-scripts`，使用受控的 Vite 构建配置，不启动样本开发服务器。其余题目可传入该题已经构建的静态站点目录，需含 `index.html`。站点使用独立副本，不能有符号链接。请仅传公开的构建产物目录，避免夹带私有数据。需要服务端的项目不能仅凭静态目录复现。

```powershell
npm run benchmark:webtest -- --case 0029 --dist D:\Bench\WebTestBench_0029\dist
```

传入 `--dist` 时固定脚本仅检查站点能否打开和交互。样本专用站点允许前端组件的动态样式。浏览器仍阻断外部请求，0040 和 0042 的已知 DiceBear 头像、Google 字体加载限制写入 `blocked-assets.jsonl`。涉及这些资源的视觉表现未验证。工作台的内容安全策略保持原样。

## 评测模型

需要用量授权。`--live` 会将题目原文和页面快照发送给配置的模型。每次运行都会重新生成用例，勾选评分会产生额外请求。命令不读取工作台项目设置，也不会自动载入工作区的 `.env`。

### 通过本机 Codex 并行运行三题

```powershell
npm run benchmark:webtest -- --case "0049,0040,0042" --parallel 3 --live --codex --model gpt-6.3-astra --effort high --judge
```

`--codex` 使用本机 Codex CLI 已登录的 ChatGPT 账户，联网消耗该账户的额度。默认模型为 `gpt-6.3-astra`。程序优先使用桌面应用提供的 `CODEX_APP_RUNTIME_CLI_PATH`。独立终端可把 `TASKFLOW_CODEX_EXE` 设为支持该入口的 Codex 可执行文件绝对路径。登录或调用失败时不会切换到工作台模型。测试生成与评分分别发起纯文本请求，均使用指定模型。

`--case` 接受英文逗号分隔的不重复题号。`--parallel` 控制同时运行的题数，默认 1，最多 4。同一题内部按顺序规划、分批生成、执行和匹配。每题独立构建并启动浏览器，报告归入同一运行目录。单题失败不影响其他题，已完成的结果会保留。`report.json` 中的 `requests` 按阶段记录模型、耗时及令牌数，`usage` 汇总请求和未知用量。`--dist` 仅支持单题。

### 通过 API 环境变量运行

未指定 `--codex` 时使用启动进程的 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY` 等。需要时使用 Node 的 `--env-file` 指定自己的配置文件，文件应放在 Git 之外。选择以下一条命令即可。

```powershell
# 仅运行测试模型，导出结果
npm run benchmark:webtest -- --case 0049 --live

# 运行测试模型，另调用同一配置的模型匹配测试项
npm run benchmark:webtest -- --case 0049 --live --judge
```

### 运行与判分

1. 先读取首页，再在独立的临时页面中试点最多六个入口，记录表单、弹窗和选择器的可见变化。查看 `interaction-pages.txt` 了解实际看到的控件，`report.json` 的 `missedProbes` 记录探测异常。黑盒模式仅传需求与当次页面观察，候选源码、固定脚本和标准答案不进入测试提示词。为保留首次结果，关闭白盒修复。
2. 使用受控夹具在 Edge 桌面 1280×800 串行执行所有生成场景，不在首个业务失败处中断。每项使用全新浏览器上下文。查看 `plan.json`、`tests.mjs`、`initial-page.txt` 和 `evidence.json` 核验预期、脚本、错误及快照。生成脚本依赖运行器夹具，应通过平台执行。
3. 每个场景的最后一条语句应是直接验证目标行为的断言。按源码位置与 Playwright 运行事件逐一核对，`evidence.json` 记录实际断言行列及结果。前置失败、跳过、标题不符、未执行目标断言、定位歧义、操作超时和环境异常等记 `unknown`，不写入官方结果的失败格。`fail` 仍可能来自错误的测试假设，需复核目标行为与实际操作。退出码 0 表示评测完成，样本可以存在缺陷。异常、未完成或固定结果偏离预期时返回非零。
4. 仅在 `--judge` 时，执行后将双方检查项描述交给单独的一次语义匹配请求，隐藏双方通过与否和人工缺陷说明。每个预测映射到一个标准编号或空值。同一编号下有一条失败即视为报告缺陷。未命中的标准失败项仍计入漏报，未匹配的告警单列，未判定项不计覆盖。

## 如何理解分数

打开 `report.md` 查看结论，`report.json` 提供样本与站点哈希、浏览器版本、模型名、显式指定的推理强度、请求数、未知用量、每项状态和耗时。仅 Codex 支持 `--effort low|medium|high|xhigh`，对规划、生成、修正和评分同时生效。启用评分时还有原始匹配关系及逐项对照。

| 指标 | 含义 |
| --- | --- |
| Coverage | 匹配到有效检查的标准项数 / 全部标准项数 |
| Precision | 真实命中 /（真实命中 + 误报） |
| Recall | 真实命中 /（真实命中 + 漏报） |
| F1 | 精确率和召回率的调和平均值 |

本地结果参考[论文的评测口径](https://arxiv.org/html/2603.25226v1)，分母为零时记 0。不同语义匹配模型、提示词或浏览器环境可能产生不同分数。固定脚本不评分。含 `unknown` 的局部成绩不应用作完整成绩。只用已知三题调试也不能推断全部题目的表现。

要与官方设置复核，可把 `outputs` 和下级运行目录名分别作为[官方评分器](https://github.com/friedrichor/WebTestBench/blob/main/eval/scoring.py)的 `--output_root` 和 `--version`，指定相同版本的对应题目数据。`--live` 有有效执行记录时写出 `WebTestBench_编号/result_extracted.md`，其中 `[x]` 表示通过，空格表示失败。官方工具另需 Python 环境和评分模型用量授权，使用前检查其日志与密钥配置。
