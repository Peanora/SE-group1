# 小型 Web 项目交付主线

计算器是本轮端到端验收对象。输入是原始需求文件。一次授权后，由实际模型在受控脚手架上完成实现，无需在编码前生成逐任务验收剧本。所有业务检查在候选启动并固定 Git 提交后执行。通过后交付源码包，再从空目录解包复验。

## 阶段与交接

1. 读取原始 MD 并保存文本与文件摘要。预先核对可信的验收定义，安全预检通过后才派发模型。
2. 平台提供固定启动外壳以及可修改的入口与页面初稿。编码收到完整原文、公开实现契约、当前业务文件和上一轮实测失败，无权改变独立验收及保护文件。
3. 平台固定候选 Git 提交并真实启动。独立代码审查、HTTP、双视口 Edge 与项目证据均绑定该版本。失败发生在代码侧时，把具体证据交回开发，并用原验收定义检查新版本。
4. 通过验收后封存代码及版号。独立复验从正式 ZIP 解包，验证源码摘要与受控启动资源，再重跑固定验收。实际停止需核对进程确认。

借鉴 [app.build 的阶段验证和返工](https://github.com/neondatabase/appdotbuild-agent/blob/e36261505814fec89d227a8ada4ae38e73639d81/agent/trpc_agent/actors.py#L389-L526)、[ARC 的独立 Playwright 验收](https://github.com/code-philia/arc-bench) 和 [TDDev 的实测返工](https://github.com/yxwan123/TDD/blob/4f986bef4e93f61e2d8410acc6624d9fc49637f8/tddev/strategies.py#L178-L236)。代码沿用本仓库的受控运行器、HTTP、Edge、归档及模型回执模块。

## 操作

本机需 Node.js 22.21 或以上、Git、Windows MXC 和 Edge。复制或复用现有本地配置，配置必须给出应用隔离程序及模型角色所需的连接参数。模型用量由启动参数一次确认。

```powershell
npm run delivery -- start --requirements examples/calculator-delivery/requirements.md --contract examples/calculator-delivery/implementation-contract.md --acceptance-plan examples/calculator-delivery/acceptance-plan.json --env-file .env --confirm-model-usage

npm run delivery:verify -- --archive PATH/TO/delivery.zip --run PATH/TO/run.json
```

可用 `--output` 为运行与复验指定本机目录。通用 `start` 可以省略固定清单，改由独立 Agent 在同候选代码上制定和核对验收。本轮计算器使用固定清单做可重复对照。工作台原规划会话有独立的存储和入口。本轮实施先以本地 CLI 为入口。