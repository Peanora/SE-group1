# Taskflow

**可选试用，已做本地离线验证**　桌面「主管调度」支持在同一任务图里安排工程与资料工作。新建标准 Node Web 项目可以手动勾选[分阶段交付](docs/STAGE_COORDINATION.md)，安排 MVP、隔离开发、阶段验收与定向返工。该开关默认关闭，真实模型在复杂项目中的效果仍待验证。

分阶段交付会核对测试计划、处理受控工具请求的格式错误，并在开发停滞时按原任务交接草稿。可选择 V0 快检后提前开发 V1，或启用首错即停。派单、纠错和复验记录可在主管调度看板查看。

Taskflow 是一款本地多 Agent 工作台。在桌面版的[通用会话](docs/UNIFIED_AGENT.md)里，你可以直接提出目标、拖入文件，或者打开一个目录。主 Agent 可以自己处理，也可以让协作者并行研究、交稿和复核。交付后可以接着改，查看每轮读过哪些文件、使用了哪些模型、实际做过哪些检查。

**交付包里的代码和通过测试的代码是同一版吗？** 在默认 Web 流程中，Taskflow 记录候选提交、源码和测试脚本的指纹。打包后，它会把 ZIP 解压到干净目录，重新启动应用，再跑一遍原来的验收用例。

[快速开始](#快速开始) · [示例](#一次需求变更) · [模型与 CLI](#模型与-cli) · [项目类型](#项目类型) · [排障](#排查问题) · [开发](#开发文档)

## 快速开始

在 Windows 上准备 Git、Node.js 22.21.0 或更高版本和 npm。在仓库根目录运行以下命令，首次安装会下载 Electron。

```powershell
npm ci
npm run desktop
```

打开桌面版，直接输入一句话，按 Enter 开始，Shift+Enter 换行。比如拖入一张表，说「找出重复记录，保留原始行号，导出可编辑表格」。等它发来成果，再说「把这张表做成可以筛选的离线页面」。如果它追问，直接在原输入框回答，也可以补附件。默认「自动」模式会替你创建会话并选择工具。

原生 Codex 和自研 API Agent 可以共用[程序运行、任务图和交付验收](docs/AGENT_CORE.md)。例如打开含有源码和测试的目录，说「先复现错误，修好后用原测试验证，只给我改好的文件」。点开「执行与验收」能对照出错时和修好后的输出。若需确认本机条件，打开「本轮设置」点「检查运行环境」，这一步不消耗模型次数。

有现成测试时，直接拖入聊天并点「用作验收」。平台会用这份 Node 或 Python 测试检查最终交付文件，失败时在剩余额度内退回修改。普通聊天仍可直接发送。状态栏会区分文件回读、自动检查和用户指定检查。

**发送前看一眼输入框下方的服务和用量。** 默认每次发送最多授权 6 次托管请求或原生回合，所有协作者共用。API 可能计费。只打开应用不会发出模型请求。用量上限、只读分析、协作开关和可选的详细验收都在「本轮设置」里。[查看使用方法与限制](docs/UNIFIED_AGENT.md)。

需要完整的研发审批与测试时，可以在通用会话里要求「整理借用规则，按规则做一个网站，验收通过后给我交接说明」。主 Agent 可以把[研发工作流放进任务图](docs/UNIFIED_AGENT.md#从聊天进入研发再回到原任务)。确认开发方案和用量后，原会话会显示分工、审批和验收记录。交付凭据通过核对后才可继续后续工作。

也可以在新会话的模式菜单选「软件开发」，输入需求或导入 `.md`、`.txt`、`.docx`，然后点「流程预览」。创建项目和预览流程不调用模型。只想看需求怎样影响设计时，可以运行[离线示例](#离线示例)。

若想直接按本地规则制作交互展览、数据报告或文献阅读页，点击输入框下方的[离线资料工具](docs/WORKSPACE_AGENTS.md)。也可以在会话中说明要制作的作品和验收标准，交给主 Agent 选择具体工具。原始目录保持只读。

- **Windows x64 便携包**　完整解压后双击 `Taskflow.exe`，保留同目录的 `resources` 和其他文件。当前构建未签名。详见[桌面端指南](docs/DESKTOP.md)。
- **浏览器版**　装好依赖后运行 `npm start`，打开 [127.0.0.1:4317](http://127.0.0.1:4317)。它有独立的数据目录。要查看桌面端当前项目的详情，请在客户端点「完整工作台」。

## 一次需求变更

校园期刊的投稿系统已经能给初稿发回执。编辑想把这条规则延伸到退修后的稿件。

> 作者按编辑意见重新提交稿件后，也要拿到一张新回执。旧回执还能查到原稿。

### 离线示例

在仓库的[示例规格](examples/periodical.srs.json)里，只有「提交初稿」关联了「生成回执」（`PRD-012`）。给「提交修改稿」（`SCN-002`）加上这条引用，再运行[设计生成器](lib/agentic/spec/requirements.mjs)。对比两次结果，可以看到哪些流程用到了回执模块。

```diff
- 生成回执  提交初稿
+ 生成回执  提交初稿 / 提交修改稿
```

<details>
<summary><strong>在 PowerShell 里复现这个差异</strong>　只在内存中修改示例</summary>

在仓库根目录粘贴运行。脚本从同一份规格生成两次逻辑设计，取出使用回执模块的场景名称。

```powershell
@"
import spec from './examples/periodical.srs.json' with { type: 'json' }
import { deriveDesign } from './lib/agentic/spec/requirements.mjs'

function receipts() {
  const { modules, interactions } = deriveDesign(spec)
  const receipt = modules.find(m => m.prdId === 'PRD-012')
  const uses = interactions.filter(s => s.moduleIds.includes(receipt.id))
  return receipt.title + '  ' + uses.map(s => s.title).join(' / ')
}

console.log('-', receipts())
spec.scenarios.find(s => s.id === 'SCN-002').relatedPrdIds.push('PRD-012')
console.log('+', receipts())
"@ | node --input-type=module
```

要查看全部服务依赖、交互流程和验收条件，运行下面的命令。也可以换成工作台导出的 `srs.json`，或用 `--json` 输出结构化设计。

```powershell
node scripts/derive-design.mjs examples/periodical.srs.json --markdown
```

</details>

### 在工作台里验收

上面的差异只能说明设计中建立了关联。要验证作者确实能拿到正确的回执，可以把下面这段需求粘贴到新会话里。

> 做一个校园期刊投稿系统。作者填写标题和正文提交初稿。编辑可以退回稿件，退回时必须填写意见。作者查看意见后可以提交修改稿。
>
> 每次成功提交都生成一个新回执。旧回执仍能查到旧稿，新回执能查到修改稿。重启服务后，两张回执都应有效。

[配置模型](#模型与-cli)后选择「标准流程」，点「开始开发」，保留「需求会议结束后等我确认」。授权后工作流会调用模型，可能产生费用。跑完默认 Web 流程还需要 Microsoft Edge 和可用的执行沙箱。

1. **确认需求。** 产品、架构和测试三方讨论后，在「需求与设计」核对会议结论。如果只写了“支持查询回执”，可以退回并要求补充“旧回执不能指向最新稿件”。
2. **检查实现。** 在「执行与编排」打开任务编排图，找到保存稿件版本和按回执查询的任务。点开增量提交，核对哪些文件发生了变化。
3. **检查证据。** 在「测试与审查」查看 HTTP 用例和浏览器步骤。用两段不同的正文投稿，分别查询两个回执。只检查“查询成功”会漏掉两次都返回新稿的错误。
4. **核对交付。** 在「交付与复盘」查看独立审查结论和 ZIP 解压复验结果。要确认重启后仍可查询，还应核对测试是否真的重启服务并比较了两份正文。

也可以导入[工单协作系统](examples/issue-tracker.md)或[校园图书借阅系统](examples/library-system.md)的需求。支持 UTF-8 文本和标准 DOCX 正文，提取后最多 100,000 个字符，DOCX 文件最大 3 MiB。

<details>
<summary><strong>标准流程、快速流程和已有 Git 仓库怎么选？</strong></summary>

- **标准流程**适合需要先讨论业务规则的项目。需求会议后默认等你批准，随后生成设计、拆解任务并评审。
- **快速流程**适合范围清楚的小型原型。直接登记输入条款，省去多角色会议、模型拆解任务和前置设计评审，保留开发、独立验收、审查和封包复验。
- **已有 Git 仓库**先点「打开目录」，在启动时勾选「基于这个 Git 仓库的提交开发」。系统从已提交的基线建立独立工作树，未提交的修改不会自动带入。仓库测试、回滚和合并按该仓库的记录处理。

若团队需要额外的人工审批，在完整工作台的「工作流配置」调整允许修改的节点和依赖。保存校验后锁定版本，下一次运行再选择使用。

</details>

<details>
<summary><strong>标准 Web 项目每一步会留下什么？</strong></summary>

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

「需求规格」与 PRD 共用审批记录，任务图会把这份文档单独画出来。任务之间没有依赖，也要检查写入范围。轻中型项目默认由一名开发 Agent 执行，满足[并行条件](lib/agentic/coder/parallel-plan.mjs)的任务可分开处理。

浏览器验收由 Planner 规划场景，Generator 生成 Playwright 用例，Healer 调试失败项。正式验收在真实 Edge 桌面视口（1280 × 800）串行运行，关闭自动重试，首错停止。跳过、漏跑和空用例不能算通过。

交付时，工作台将已封存的 ZIP 解压到干净目录，重新启动应用并运行冻结的脚本。复验能确认交付包通过了这些检查。没有纳入场景的业务规则、压力和负载仍需单独验证。

</details>

## 模型与 CLI

桌面端支持 [17 款本机 CLI](#支持的-cli)，其中 6 款可以参与自动研发。只想直接使用工具时，点「本机 CLI」，选择可信目录后点「启动」。可以同时打开多个会话，切回列表时进程继续运行。

### 为本轮开发选模型

下表适用于软件开发流程。[通用会话的分工](docs/UNIFIED_AGENT.md)按任务需要临时决定，原生 Codex 可直接负责主会话。全程使用本机 Codex 时无需填写 API 地址。

桌面输入框左下有两个选项。先选执行方式，再选模型。第一次开发、返工或开始新一轮时，可以在确认框里复核。运行过程中切换输入框模型只影响之后的咨询和新操作，不会改掉正在跑的任务。

| 选择 | 需求、设计、测试与审查 | 谁写代码 |
| --- | --- | --- |
| Taskflow 托管 + API | 使用所选服务，或按角色分配 | 模型提出工具调用，Taskflow 检查并执行 |
| Taskflow 托管 + 本机 CLI | CLI 提供模型响应 | Taskflow 执行工具并验证结果 |
| Antigravity 原生 Agent | 用已登录的本机 `agy`，可选模型和推理强度 | 在独立副本中修改代码，请求沙箱执行命令，再由 Taskflow 检查和验收 |
| Codex 原生 Agent | 本机 Codex 提供模型响应，不用填写 API 地址 | Codex 在临时副本中使用原生工具。Taskflow 核对改动并独立测试、审查和交付 |
| 按步骤配置 | 输入框的执行模式菜单可选全程托管、混合开发或全流程 Codex | 可分别指定需求、设计、规划、编码、测试及审查的模型。原生分析只读，编码仅可写副本 |

使用反重力时，先在「本机 CLI」启动 `agy` 并登录，再点「重新检测」。在输入框点「Taskflow → Antigravity 原生 Agent」，或把 Antigravity 分配给指定角色使用托管模式。

想让 Codex 直接读写代码时，在输入框点「Taskflow → Codex 原生 Agent」，选模型与推理深度，再点「开始开发」。需本机原生 Codex 和 ChatGPT 登录。原生模式的文件范围、停止与旧任务恢复见[桌面指南](docs/DESKTOP.md#原生-agent)。

### 分配角色

在「本机 CLI → 分配角色」里逐行选择模型，或选中一个服务后点「套用到全部」。点「保存并应用」后生效。输入框选「按角色分别使用模型」时，主管使用需求分析角色的配置。直接选择一个模型会将它用于这次咨询或整轮工作流，不会覆盖角色设置。

| 角色 | 在投稿系统里负责什么 |
| --- | --- |
| 需求分析 | 追问退修后是否要发新回执，整理作者和编辑的业务规则 |
| 工程设计 | 设计稿件、版本和回执之间的关系，拆分实现任务 |
| 测试设计 | 设计两次查询，分别检查新旧回执返回的正文和版本 |
| 编码 | 在工作区实现提交、退回、重投和查询，运行自测 |
| 代码审查 | 对照需求、改动与测试证据，检查是否会覆盖旧稿或错误复用回执 |

### 支持的 CLI

**可分配角色，也能在终端中直接使用**

<a href="https://github.com/openai/codex"><kbd>Codex</kbd></a>
<a href="https://code.claude.com/docs/en/overview"><kbd>Claude Code</kbd></a>
<a href="https://pi.dev/"><kbd>Pi</kbd></a>
<a href="https://opencode.ai/docs/cli/"><kbd>OpenCode</kbd></a>
<a href="https://github.com/google-gemini/gemini-cli"><kbd>Gemini CLI</kbd></a>
<a href="https://antigravity.google/docs/getting-started/?tab=cli"><kbd>Antigravity</kbd></a>

**仅支持交互终端**

<a href="https://cursor.com/cli"><kbd>Cursor Agent</kbd></a>
<a href="https://github.com/MoonshotAI/kimi-code"><kbd>Kimi Code CLI</kbd></a>
<a href="https://hermesagent.com/docs"><kbd>Hermes Agent</kbd></a>
<a href="https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli"><kbd>GitHub Copilot</kbd></a>
<a href="https://github.com/QwenLM/qwen-code"><kbd>Qwen Code</kbd></a>
<a href="https://docs.factory.com/droid-cli/quickstart"><kbd>Factory Droid</kbd></a>
<a href="https://aider.chat/"><kbd>Aider</kbd></a>
<a href="https://ampcode.com/docs"><kbd>Amp</kbd></a>
<a href="https://docs.cline.bot/usage/cli-overview"><kbd>Cline</kbd></a>
<a href="https://goose-docs.ai/docs/quickstart/"><kbd>Goose</kbd></a>
<a href="https://kiro.dev/docs/cli/"><kbd>Kiro CLI</kbd></a>

点击名称可查看官方说明。安装并登录所需工具后，到「本机 CLI」点「重新检测」。找不到入口时可[手动指定程序路径](docs/DESKTOP.md#本机-cli)。

Taskflow 会检查 Codex 和 Claude Code 的登录状态。给角色分配 Codex 需要原生程序和 ChatGPT 登录。Pi、OpenCode、Antigravity 和 Gemini CLI 的登录状态请在工具内确认。

### 使用 API

打开「模型设置 → API 服务」，填写兼容 Chat Completions 的基础地址、模型名和所需密钥，再到「Agent 角色」绑定。需要工具调用的角色应选择支持相应能力的服务。不同角色可以混用 API 和 CLI。

> **权限与费用**　直接打开的 CLI 可以修改所选目录的文件、运行命令，不经过 Taskflow 的审批或沙箱。自动流程中的 CLI 通过独立进程回复，工具请求由 Taskflow 按当前步骤校验。咨询、开发、部分重试和直接使用 CLI 都可能消耗账户额度。绑定失败时不会自动换用其他服务。

<details>
<summary><strong>本地配置、数据目录和环境变量</strong></summary>

桌面端默认把数据保存在 `%APPDATA%\Taskflow Desktop`，不加载源码目录的 `.env`。单独启动的浏览器版默认使用仓库下的 `data/`，可参照 [.env.example](.env.example) 创建本地 `.env`。

- `HOST`、`PORT`　浏览器版默认监听 `127.0.0.1:4317`。桌面控制器使用独立的本机随机端口。
- `DATA_DIR`、`TASKFLOW_DESKTOP_HOME`　分别指定浏览器版数据目录和桌面端数据根目录。桌面端请填写绝对路径。
- `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`　默认 API 地址、模型名和凭据。基础地址不含 `/chat/completions`。
- `LLM_JSON_MODE`、`LLM_THINKING`　可选。前者使用 `1` 或 `0`，后者在服务支持时设为 `enabled` 或 `disabled`。
- `LLM_MAX_TOKENS`　完整设计规格的输出上限，默认 16384。首次至多请求 8192，因长度截断时可能再次请求并产生用量。
- `TASKFLOW_<代号>_EXE`、`TASKFLOW_<代号>_MODEL`　覆盖本机 CLI 入口和角色使用的模型，例如 `TASKFLOW_CLAUDE_EXE`、`TASKFLOW_CODEX_MODEL`。
- `EXECUTION_SANDBOX_EXE`　指定支持 Windows MXC 的原生执行器绝对路径。安装 CLI 与沙箱预检通过是两项独立检查。

工作台使用本地文件保存项目与运行记录，SQLite 维护索引和台账。界面配置的 API 密钥加密保存在本机，有权同时读取密文和密钥文件的人仍能解密。请勿提交个人配置、运行数据或凭据。

</details>

## WebTestBench 独立评测

在已安装依赖的检出目录运行 `npm run benchmark:webtest -- --case 0049`。默认用固定脚本检查预约冲突及两项正常操作，不调用模型。命令使用独立的临时目录和本机随机端口，可与工作台并行运行。首次运行会下载公开样本和构建依赖。

参见 [WebTestBench 接入与评分](docs/WEBTESTBENCH.md)，了解如何运行另外两题、显式启用模型、导出官方评分输入和核对未执行项。

## 项目类型

桌面端选「软件开发」并新建应用时默认使用零依赖 Node.js + SQLite。在「完整工作台 → 新建项目」还可以按成品类型选择技术栈。下表列出[应用目录](lib/stacks/archetypes.mjs)中的 9 类项目和[技术栈目录](lib/stacks/catalog.mjs)里的 19 套配置，部分技术栈可以复用。通用会话不要求预先选择应用类型。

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

这里的「命令行 CLI」是要开发的程序。要用来写代码的 CLI 见[模型与 CLI](#模型与-cli)。运行前，在「运行环境」检查所选技术栈需要的执行器或 Docker 服务。实际通过了哪些检查，请以该版本的运行记录为准。

## 排查问题

**本机已经装了工具，为什么找不到？**

改过 PATH 后请重启应用。Windows 识别原生可执行文件和已知 npm 包的 JS 入口，会跳过 `.cmd`、`.bat` 和 `.ps1` 包装脚本。也可以在「未检测到的工具」里查对应的路径变量名。

**CLI 能打开，为什么还不能开始开发？**

检查五个角色是否已保存配置，再检查「运行环境」。Windows 完整交付建议使用系统安装的 Node.js 和 npm。便携包内的 Node 在沙箱中派生子进程可能失败。

**开发中途改了需求，之前的工作还能保留吗？**

运行中先请求暂停。到达检查点后，点「返工」，核对起始步骤和影响范围。受影响的后续结论与审批将失效。已经交付的项目可以从该版本发起迭代，新运行会记录父版本。

**测试中断，需要从头开始吗？**

从失败节点重试。源码与脚本指纹匹配时，工作台可以复用已有证据。重做接口测试会重新执行下游验收。审查中断可以单独重试审查。若只有交付包复验失败，可以直接复验已封存的 ZIP，无需模型。

在「测试与审查」顶部的测试报告中，可按分层筛选或搜索失败用例并勾选定向返工，再在「返工对比」中按测试层和唯一用例名对照返工前后的修复情况（历史快照仅供对比，不参与交付判定）。

## 开发文档

从[服务入口](server.mjs)可以找到控制器装配和路由。两个客户端共用[交付编排](lib/agentic/delivery.mjs)，桌面端另有[本机 CLI 目录](desktop/cli/catalog.mjs)和[角色适配器](desktop/cli/model.mjs)。

- **客户端**　[桌面端](frontend/desktop/index.tsx) · [完整工作台](frontend/studio/App.tsx) · [角色设置](lib/core/agent-settings.mjs)
- **架构**　[实现与数据流](docs/PROTOTYPE_DESIGN.md) · [HTTP API](docs/API.md) · [Factory 与 MCP](docs/FACTORY_WORKBENCH.md)
- **研发流程**　[需求会议](docs/SPECIFICATION_MEETING.md) · [节点定义](lib/agentic/workflow/node-registry.mjs) · [独立验收](lib/agentic/acceptance.mjs) · [验收引擎](lib/agentic/acceptance/engines/index.mjs) · [封包复验](lib/agentic/delivery/archive.mjs)
- **项目记录**　[当前状态](docs/STATUS.md) · [历史验证](docs/VERIFICATION.md) · [更新日志](CHANGELOG.md)
- **参与开发**　[开发约定](AGENTS.md) · [分工与验收](docs/team/team_division_plan.md) · [设计说明](docs/DESIGN.md) · [课程实践清单](docs/SE_UPGRADE_TODO.md)

### 本地验证

```powershell
npm run check
npm run lint
npm test
npm run desktop:test
npm run desktop:test:assistant
npm run desktop:test:materials
npm run benchmark:materials
```

常规测试使用本地数据和模拟模型。若要检查真实模型连接，可单独运行 `npm run model:check`，该命令会发送真实请求并产生用量。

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
