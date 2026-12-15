<h1 align="center">
  <img src="docs/readme/taskflow.svg" width="50" height="50" alt=""><br>
  Taskflow
</h1>

<p align="center"><strong>从需求评审到交付复验，让不同的编程 Agent 在同一个项目里协作。</strong></p>

<p align="center">
  <kbd>Windows x64</kbd> <kbd>Node.js ≥ 22.21</kbd> <kbd>17 款 CLI</kbd> <kbd>5 个角色</kbd>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入模型">接入模型</a> ·
  <a href="#从需求到交付">示例</a> ·
  <a href="#应用与技术栈">技术栈</a> ·
  <a href="#排障与恢复">排障</a> ·
  <a href="#开发与文档">文档</a>
</p>

[![Taskflow 桌面端。左侧切换项目，中间补充校园活动报名规则，右侧预览十步标准流程。](docs/readme/desktop.png)](docs/readme/desktop.png)

Taskflow 是一款运行在本机的多 Agent 研发工作台。你可以在桌面端直接使用熟悉的 CLI，也可以把需求、设计、测试、编码和审查分别交给不同模型，自己决定什么时候批准、退回或继续。

做报名系统时，**有人取消报名，空出来的名额给谁？** 你可以在需求会议里定下递补规则，沿着任务图找到实现这条规则的提交，再对照测试记录和交付包，核实候补顺序。

<table>
<tr>
<td width="50%" valign="top">
<strong>在项目里切换 CLI</strong><br>
同一目录下可以打开多个交互会话。返回列表后进程继续运行，切回来还能看到刚才的输出。文件、Git 差异和流程进度就在旁边。
</td>
<td width="50%" valign="top">
<strong>给每个角色选模型</strong><br>
让 Claude Code 梳理需求，Codex 编码，再由另一个模型审查。也可以把同一服务套用到全部角色，沿用已有的兼容 API。
</td>
</tr>
<tr>
<td valign="top">
<strong>先看计划，再放行</strong><br>
产品、架构、测试三方讨论需求。确认后查看任务依赖、甘特图和关键路径，也可以调整审批点，锁定工作流版本。
</td>
<td valign="top">
<strong>沿着失败记录返工</strong><br>
从失败用例查看脚本、执行日志和候选提交。修订后重跑受影响的步骤，封包后再到干净目录验证，保留每次运行的记录。
</td>
</tr>
</table>

## 快速开始

**使用 Windows x64 便携包**　完整解压后双击 `Taskflow.exe`，保留同目录的 `resources` 和其他文件。当前便携版未签名。第一次体验可直接跳到[校园报名示例](#从需求到交付)。

**从源码启动**　准备 Git、Node.js **22.21.0 或更高版本**和 npm，在仓库根目录打开 PowerShell。首次安装会下载 Electron。

```powershell
npm ci
npm run desktop
```

看到「新建会话」后就能输入需求。创建项目、补充需求和预览流程都不会调用模型。完整跑通默认 Web 流程还需要 Microsoft Edge、可用的执行沙箱和已配置的模型。详见[桌面端使用与打包](docs/DESKTOP.md)。

| 使用入口 | 如何打开 | 项目和设置 |
| --- | --- | --- |
| 桌面客户端 | `npm run desktop` 或 `Taskflow.exe` | 默认保存在 `%APPDATA%\Taskflow Desktop` |
| 桌面端内的完整工作台 | 点击左下角「完整工作台」 | 与当前桌面会话共用项目，能查看编排、测试与交付详情 |
| 单独启动的浏览器版 | 安装依赖后运行 `npm start`，访问 [127.0.0.1:4317](http://127.0.0.1:4317) | 默认使用仓库下的 `data/`，与桌面端分开保存 |

<details>
<summary><strong>暂时没有模型账户？先用内置样例从需求生成逻辑设计</strong></summary>

在仓库根目录运行下面的命令。只需要 Node.js，无需启动服务、配置密钥或安装 CLI。

```powershell
node scripts/derive-design.mjs examples/periodical.srs.json --markdown
```

终端会输出「设计规格（逻辑设计） · 校园期刊投稿」。找到 `SVC-SCN-002`，可以看到修改稿服务依赖的模块。复制[示例规格](examples/periodical.srs.json)，把 `PRD-012` 加到副本中 `SCN-002` 的 `relatedPrdIds`，再对副本执行同一命令。该服务的依赖里会多出回执模块 `MOD-PRD-012`。

也可以将工作台导出的 `srs.json` 交给[转换程序](lib/agentic/spec/requirements.mjs)。用 `--json` 输出机器可读的设计。程序根据显式引用推导依赖，具体路由、数据表和页面留给详细设计阶段。

</details>

## 接入模型

桌面端可以直接打开已安装的 CLI，也可以给研发角色分配 CLI 或兼容 API。便携包不包含第三方 CLI，需要先安装并登录要使用的工具。

- **直接对话**　在「本机 CLI」选择可信目录，点「启动」。CLI 使用自己的权限，可直接读写文件、运行命令。手动会话不经过工作流审批和验收。
- **角色分工**　点「本机 CLI → 分配角色」，按行选择或「套用到全部」，再点「保存并应用」。Taskflow 校验本轮允许的工具请求，再交给工作流执行。
- **兼容 API**　在「模型设置 → API 服务」填写基础地址、模型名和所需密钥，再到「Agent 角色」绑定。选择兼容 Chat Completions 且支持所需工具调用的服务。

<table>
<tr>
<td width="50%" valign="top">
<a href="docs/readme/cli.png"><img src="docs/readme/cli.png" alt="本机 CLI 列表，显示安装、登录和角色分配状态"></a>
<strong>本机检测</strong> · 示例机器发现了三个入口，其中两个已登录。Copilot 启动器可能仍需安装工具。
</td>
<td width="50%" valign="top">
<a href="docs/readme/roles.png"><img src="docs/readme/roles.png" alt="五个角色分别绑定 Claude Code 与 Codex 的配置示例"></a>
<strong>混合分工</strong> · 需求、测试和审查使用 Claude Code，设计和编码使用 Codex。主管与需求分析共用一个配置。
</td>
</tr>
</table>

### 支持的 CLI

点击工具名称查看官方说明。安装后在「本机 CLI」点「重新检测」。

| 接入方式 | 工具 |
| --- | --- |
| 交互终端及角色分配 · 5 款 | [Codex](https://github.com/openai/codex) · [Claude Code](https://code.claude.com/docs/en/overview) · [Pi](https://pi.dev/) · [OpenCode](https://opencode.ai/docs/cli/) · [Gemini CLI](https://github.com/google-gemini/gemini-cli) |
| 交互终端 · 12 款 | [Cursor Agent](https://cursor.com/cli) · [Antigravity](https://antigravity.google/docs/getting-started/?tab=cli) · [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) · [Hermes Agent](https://hermesagent.com/docs) · [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) · [Qwen Code](https://github.com/QwenLM/qwen-code) · [Factory Droid](https://docs.factory.com/droid-cli/quickstart) · [Aider](https://aider.chat/) · [Amp](https://ampcode.com/docs) · [Cline](https://docs.cline.bot/usage/cli-overview) · [Goose](https://goose-docs.ai/docs/quickstart/) · [Kiro CLI](https://kiro.dev/docs/cli/) |

Codex 的角色适配需要原生程序和 ChatGPT 登录。Taskflow 会检查 Codex 与 Claude Code 的登录状态。Pi、OpenCode 和 Gemini CLI 检测到程序后显示「登录待核实」。具体入口与环境变量见[本机 CLI 对照表](docs/DESKTOP.md#本机-cli)，接入范围以[程序目录](desktop/cli/catalog.mjs)和[角色适配器](desktop/cli/model.mjs)为准。

> **用量与权限**　咨询主管、启动工作流、部分重试和直接操作 CLI 都可能消耗模型额度。直接启动 CLI 不会自动发送项目需求。自动流程会把完成该步所需的上下文交给选中的服务。绑定的 CLI 不可用时，Taskflow 会提示检查配置，不会自动改用其他 API。

<details>
<summary><strong>配置路径、API 和数据目录</strong></summary>

浏览器版可以从 [.env.example](.env.example) 创建本地 `.env`。桌面客户端不读取源码目录的 `.env`，优先在界面配置，也可在启动前设置进程环境变量。

- `HOST`、`PORT`　浏览器版默认监听 `127.0.0.1:4317`。桌面控制器使用独立的本机随机端口。
- `DATA_DIR`、`TASKFLOW_DESKTOP_HOME`　分别指定浏览器版数据目录和桌面端数据根目录。桌面端请填写绝对路径。
- `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`　默认 API 地址、模型名和凭据。基础地址不含 `/chat/completions`。
- `LLM_JSON_MODE`、`LLM_THINKING`　可选。前者使用 `1` 或 `0`，后者在服务支持时设为 `enabled` 或 `disabled`。
- `LLM_MAX_TOKENS`　完整设计规格的输出上限，默认 16384。首次至多请求 8192，因长度截断时可能再次请求并产生用量。
- `TASKFLOW_<代号>_EXE`、`TASKFLOW_<代号>_MODEL`　覆盖本机 CLI 入口和角色使用的模型，例如 `TASKFLOW_CLAUDE_EXE`、`TASKFLOW_CODEX_MODEL`。
- `EXECUTION_SANDBOX_EXE`　指定支持 Windows MXC 的原生执行器绝对路径。安装 CLI 与沙箱预检通过是两项独立检查。

项目和运行记录保存在本机，SQLite 维护索引与台账。界面保存的 API 密钥在本地加密，能同时读取密文和密钥文件的人仍能解密。请保护整个数据目录，不要提交 `.env`、账户凭据、项目数据或用户输出。

</details>

## 从需求到交付

### 1. 建一个校园报名系统

在桌面端「新建会话」粘贴这段需求，按 Enter 保存。也可以导入 UTF-8 的 `.md`、`.txt` 或标准 `.docx` 正文。单份文档提取后最多 100,000 个字符，DOCX 最大 3 MiB，JSON 请求最大 6 MiB。

> 校园活动报名系统
>
> 管理员发布活动并设置名额。学生可以报名、取消报名，查看自己的报名状态。名额已满时，按申请顺序进入候补队列。

接着补充「有人取消报名时，按顺序递补第一位候补学生。重复提交不能多占名额，服务重启后仍要保留候补顺序。」并发送。点「流程预览」即可看到首页截图中的状态。这时只是保存了需求，尚未开发。

想换个项目，可以导入[工单协作系统](examples/issue-tracker.md)或[校园图书借阅系统](examples/library-system.md)。

### 2. 确认规则，再开始开发

先在「本机 CLI → 分配角色」或「模型设置」配置服务。选择「标准流程」，点「开始开发」，核对工作目录和模型授权。默认会在需求会议结束后等待你确认。

可以把下面这条意见发回会议，请各角色写出可执行的验收条件。

> 活动只有一个名额。小林报名成功，小陈和小周依次候补。小林取消后，小陈转为已报名，小周仍排第一。重启服务后再查一次，结果应保持不变。

| 流程 | 适用场景 | 会发生什么 |
| --- | --- | --- |
| 标准流程 | 规则有歧义，需要先评审 | 产品、架构和测试三方提案、质疑与表决，主持人汇总需求，后续生成设计和任务计划 |
| 快速流程 | 范围清楚的小型原型 | 直接登记需求，省去多角色会议、模型拆解任务和前置设计评审，保留开发、验收、审查和封包复验 |
| 自定义流程 | 需要调整审批时机 | 在完整工作台打开「工作流配置」，修改允许调整的节点和依赖，保存校验后锁定版本。新运行使用选定版本，历史记录保持原样 |

**已有 Git 仓库**可先「打开目录」，再在启动时勾选「基于这个 Git 仓库的提交开发」。Taskflow 从已提交的基线建立独立工作树。未提交改动不会自动带入。仓库测试、回滚和合并按该仓库的运行记录单独处理。

### 3. 在完整工作台核对结果

| 工作区 | 围绕候补规则，可以检查什么 |
| --- | --- |
| **需求与设计** | 会议是否约定了递补顺序？需求条款能否追到对应的设计与原文？ |
| **执行与编排** | 报名和取消接口依赖哪些任务？打开任务编排图、甘特图或增量提交查看。 |
| **测试与审查** | HTTP 用例是否覆盖重复报名和服务重启？浏览器里小陈的状态是否更新？失败时能否找到对应日志？ |
| **交付与复盘** | 独立审查是否仍有阻塞项？解压后的同一份 ZIP 是否通过复验？按本轮记录预览成品、浏览源码或下载。 |

[![工作流配置中的标准十步流程。可查看节点依赖、审批选项、校验结果和版本锁定。](docs/readme/workflow.png)](docs/readme/workflow.png)

<details>
<summary><strong>标准 Web 流程的 10 个执行节点与产物</strong></summary>

| 步骤 | 节点 | 主要产物或检查 |
| --- | --- | --- |
| 01 需求录入 | `intake` | 原始需求、版本与内容指纹 |
| 02 需求会议 | `meeting` | 提案与表决、产品需求文档（PRD）、`srs.json` 和审批记录 |
| 03 设计规格 | `spec` | 从需求规格推导 `design-base.json`，再细化成 `spec.md` 和 `spec.json` |
| 04 任务规划 | `planning` | 任务依赖图（DAG）、PERT 三点估算、关键路径与 `schedule-plan.md` |
| 05 设计评审 | `design_review` | 设计检查表、`test-plan.md` 和 `risk-register.md` |
| 06 增量开发 | `coding` | 受控工作区中的实际改动、自测、增量提交和候选版本 |
| 07 接口测试 | `api_test` | HTTP 用例、响应时间、SQLite 数据与重启检查 |
| 08 浏览器验收 | `e2e_test` | Playwright 场景、脚本和真实 Edge 桌面执行记录 |
| 09 独立审查 | `review` | 对照需求、候选源码、脚本和结果，区分实现缺陷、测试缺口与文档建议 |
| 10 封包复验 | `release` | `DELIVERY-SUMMARY.md`、专题附录、需求追踪矩阵、ZIP 的 SHA-256 和干净目录复验结果 |

任务图中单列的「需求规格」是带轮次的文档，与 PRD 共用确认记录，因此画布上的卡片数可能多于执行步骤。计划允许并行，也要看实际写入范围和开发配置。默认轻中型任务由一名开发 Agent 执行，符合条件的独立任务才可并行。详见[节点定义](lib/agentic/workflow/node-registry.mjs)和[并行计划](lib/agentic/coder/parallel-plan.mjs)。

</details>

<details>
<summary><strong>浏览器场景怎样生成、修复和复验？</strong></summary>

1. Planner 通过本机 Playwright 工具查看实际页面，对照分给界面的需求和测试矩阵，保存场景计划。
2. Generator 在干净页面上逐个操作，读取操作日志并生成原生 Playwright 用例。工作台给场景分配编号，记录脚本指纹。
3. Healer 调试未通过的场景。修订记录保留原始错误，应用异常仍需核查。正式 Web 验收在 Edge 的 1280 × 800 桌面视口串行执行，关闭自动重试，首错停止。漏跑、跳过和空用例不能算通过。
4. 工作台按计划、用例 ID 和执行步骤核对结果。解压后用受信任的夹具重跑已冻结的 HTTP 与浏览器脚本，不重新调用模型生成测试。

[验收实现](lib/agentic/acceptance.mjs)会检查候选提交、源码和脚本指纹。旧版 `node:test` 浏览器脚本需要迁移，缺少 Playwright 夹具的旧包不能直接按新流程复验。功能用例只说明已执行场景的结果，不能代替负载测试或完整业务验收。

</details>

## 应用与技术栈

桌面会话默认从零依赖 Node.js + SQLite Web 应用开始。需要其他类型时，从完整工作台的「新建项目」选择应用类型和技术栈。当前[应用目录](lib/stacks/archetypes.mjs)登记 **9 类应用**，[技术栈目录](lib/stacks/catalog.mjs)提供 **19 套配置**。部分配置可跨类型复用。

| 应用类型 | 可原生运行 | 需要 Docker 的选项 | 验收入口 |
| --- | --- | --- | --- |
| 全栈 Web | Node.js + SQLite | React / Vue + Express、FastAPI 全栈 | HTTP 与浏览器 |
| 后端 API | — | FastAPI、Node TS、Go、Spring Boot | HTTP |
| 纯前端工具 | Canvas | React SPA、Vue SPA | 浏览器 |
| 命令行 CLI | Node CLI | Python CLI、Go CLI | 命令行输入输出与退出码 |
| 数据管道 | Node CLI | Python CLI、Go CLI | 命令行契约 |
| SDK / 库 | npm SDK | Python 包 | 包接口契约 |
| 浏览器插件 | Manifest V3 | — | 浏览器 |
| Bot / MCP | Node MCP/Bot | Python Bot、FastAPI、Node TS | HTTP |
| 网页小游戏 | Canvas | React SPA | 浏览器 |

表里的「命令行 CLI」指要开发的应用，开发助手见[支持的 CLI](#支持的-cli)。运行前先在「运行环境」检查本机执行器或 Docker 服务。表中列出注册的配置和验收入口，逐项运行情况见各次报告。

## 排障与恢复

| 遇到的情况 | 下一步 |
| --- | --- |
| 装好 CLI 却没有显示 | 点「重新检测」。更改 PATH 后重启桌面端。Windows 支持原生程序和已知 npm 包的 JS 入口，忽略 `.cmd`、`.bat`、`.ps1` 包装脚本。 |
| 已登录却不能开始开发 | 核对五个角色是否「保存并应用」，再查看「运行环境」。Windows 完整交付建议安装系统版 Node.js 和 npm，便携包内 Node 在沙箱中派生子进程可能失败。 |
| 需求会议等待确认 | 核对当前轮次、原文和未解决的分歧。批准当前版本，或填写可操作的意见退回修订。 |
| 开发中途改需求 | 请求暂停，等到检查点后点「返工」，核对起始节点及影响范围。受影响的下游结果和审批将失效。 |
| 接口或浏览器测试中断 | 从对应节点重试。源码和脚本指纹匹配时可复用已有证据，重做接口测试会重新执行下游验收。 |
| 审查中断或 ZIP 冷启动失败 | 审查中断可从审查节点继续。若仅封包复验失败，可在交付节点对已封存的 ZIP 重新复验，无需模型。 |
| 已交付后还要改 | 从交付版本发起迭代，新运行记录父版本，保留原版交付物。 |

## 开发与文档

在仓库根目录运行以下命令。常规测试使用本地测试数据和模拟模型。真实模型连通性检查 `npm run model:check` 会发送请求并产生正常用量，按需单独执行。

```powershell
npm run check
npm run lint
npm test
npm run desktop:test
```

<details>
<summary><strong>开发、分层测试、沙箱与打包命令</strong></summary>

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 构建前端并监听服务端文件变化 |
| `npm run ui:watch` / `npm run ui:build` | 持续或单次构建前端到 `public/ui/` |
| `npm run check` / `npm run lint` | 前后端类型、脚本语法和文档路径检查，以及 ESLint 检查 |
| `npm run test:unit` / `npm run test:integration` | 分别运行单元和集成测试 |
| `npm run test:e2e` / `npm run agentic:test` | 分别运行端到端测试和核心研发流程测试 |
| `npm test` | 构建前端并运行全量自动化测试，部分真实沙箱用例按平台和环境开关决定是否执行 |
| `npm run desktop:test` | 用临时配置、模拟模型和真实 Electron 窗口检查交互 |
| `npm run desktop:pack -- ".\output\Taskflow"` | 在 Windows x64 打包到一个尚不存在的目录 |
| `npm run factory:install` | 按需安装独立的 [Factory 工作台](docs/FACTORY_WORKBENCH.md) |

Windows 下已有支持 MXC 的原生 Codex 时，可以在新的 PowerShell 窗口启用真实沙箱测试。若命令解析到其他程序，请改用已核实的可执行文件绝对路径。

```powershell
$env:EXECUTION_SANDBOX_EXE = (Get-Command codex.exe).Source
$env:TASKFLOW_TEST_REAL_SANDBOX = "1"
npm test
```

</details>

| 想了解什么 | 从这里开始 |
| --- | --- |
| 安装、快捷键和数据位置 | [桌面端指南](docs/DESKTOP.md) · [配置示例](.env.example) |
| 实现和接口 | [架构与数据流](docs/PROTOTYPE_DESIGN.md) · [HTTP API](docs/API.md) · [服务入口](server.mjs) |
| 客户端与模型 | [桌面界面](frontend/desktop/index.tsx) · [完整工作台](frontend/studio/App.tsx) · [CLI 适配](desktop/cli/model.mjs) · [角色设置](lib/core/agent-settings.mjs) |
| 可选集成 | [Factory 与 MCP 指南](docs/FACTORY_WORKBENCH.md) · [集成模块](lib/integrations/) |
| 工作流与验收 | [需求会议](docs/SPECIFICATION_MEETING.md) · [交付编排](lib/agentic/delivery.mjs) · [独立验收](lib/agentic/acceptance.mjs) · [四类验收引擎](lib/agentic/acceptance/engines/index.mjs) · [封包复验](lib/agentic/delivery/archive.mjs) |
| 进展与证据 | [项目状态](docs/STATUS.md) · [历史验证记录](docs/VERIFICATION.md) · [更新日志](CHANGELOG.md) |
| 协作与课程材料 | [开发约定](AGENTS.md) · [分工与验收](docs/team/team_division_plan.md) · [设计说明](docs/DESIGN.md) · [软件工程实践清单](docs/SE_UPGRADE_TODO.md) |
