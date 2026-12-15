# Taskflow Desktop

## 第一次打开

在 Windows x64 上完整解压便携包，保留 `Taskflow.exe` 同目录的文件和 `resources`，双击启动。界面使用包内 Electron。控制器优先使用系统 Program Files 下安装的 Node.js 22.21 及以上版本，找不到时使用包内 Node。无需另开终端或启动浏览器服务。当前构建为未签名的本地便携版。

1. 输入「做一个校园活动报名系统，允许学生报名和取消，管理员可以设置名额」，按 Enter 保存项目。也可先导入 Markdown、TXT 或 DOCX。创建项目和浏览文件不调用模型。
2. 需要查看已有项目时，点「打开目录」选择可信目录。右侧「文件」可读普通文本，「差异」对比已跟踪文件与 HEAD，「终端」输入 `help` 查看可用命令。关联可随时解除。
3. 需要咨询或运行时，点「本机 CLI → 分配角色」为五个角色分别选择本机工具，或在「模型设置」添加兼容 Chat Completions 的 API 服务后混合分配。也可以批量套用同一服务。点「保存并应用」。主管与需求分析共用 `spec` 角色。启动进程的环境变量仍有效，桌面端不会读取源码目录的 `.env`。
4. 选「咨询主管」，输入「如果加入候补队列，需要调整哪些需求，怎么验收？」。确认后，主管使用本次问题、最近对话和项目摘要作答。HTTP 模型支持流式显示，本机 CLI 按完整文本返回。可停止回复，或把建议带入编辑框再改。
5. 「开始开发」会展示需求、流程和选中的目录。勾选基于 Git 开发后，后端按提交建立独立工作树，未提交改动不作为开发基线。取消勾选可创建全新应用。标准流程默认在需求会议后等待人工确认。确认启动会授权后续工作流使用模型，可能产生费用。

完整交付依赖原有的运行条件，包括 Git、Node.js 22.21 或更高版本及 npm、Edge 和适用的执行沙箱。Windows 会尝试定位已安装的 Codex 桌面软件包。如果需要自行指定沙箱或本机模型程序，可在启动前分别设置 `EXECUTION_SANDBOX_EXE` 和 `TASKFLOW_CODEX_EXE`。检测到可执行文件不代表沙箱验证通过，也不代表角色已绑定。实测本机 Windows 沙箱下，使用便携目录内的 Node 时，应用派生独立子进程的测试会异常退出。请为完整运行安装系统版 Node 和 npm。

## 本机 CLI

**直接操作工具。** 选择左栏「本机 CLI」，选择可信的项目目录，点「启动」并在系统对话框核对工具和目录。可以在同一项目中开多个会话。返回列表时进程保留，点会话恢复显示，选中文字后用 Ctrl+Shift+C 复制。「结束」会停止进程，「移除」会清掉已退出会话的显示记录。每个会话在内存中最多保留约 52 万个字符供切换时回看。关闭应用会结束会话，CLI 自身可能另存历史。

**权限。** 原生会话直接在所选目录中运行，可修改未提交的文件、执行命令或使用网络。它使用工具自己的账户和权限，可能消耗额度，不经过 Taskflow 审批、沙箱或交付验证。Taskflow 不会自动发送需求、读取终端内容作为主管上下文或代替用户批准操作。不要在进行自动开发的目录里同时手动修改相同文件。原有「终端」仍只提供限定的查询命令。

**分配给研发角色。** 点击「分配角色」可使用下表前五款。检测到 Codex 和 Claude Code 时会检查登录，其他三款标注「登录待核实」。请先用相应 CLI 登录并选择默认模型。绑定本身不会发出模型请求。保存后，咨询和自动工作流会将本次请求交给绑定的工具，使用独立进程与临时目录。适配器请求禁用工具或拒绝操作，返回的函数请求由 Taskflow 核对本轮列表后交给原有执行器。它依赖本机工具正确执行权限选项，请只使用可信的版本和本机配置。启动失败、凭据失效、未授权工具请求或回执不完整时会报错，不能自动改用其他服务。已有角色绑定可重新选择，重启后保留。

| 工具 | 入口 | 环境变量中的代号 | 可分配角色 |
| --- | --- | --- | --- |
| Codex | codex | CODEX | 是，需原生程序并登录 ChatGPT |
| Claude Code | claude | CLAUDE | 是 |
| Pi | pi | PI | 是 |
| OpenCode | opencode | OPENCODE | 是 |
| Gemini CLI | gemini | GEMINI | 是 |
| Cursor Agent | cursor-agent 或 Cursor 目录中的 agent | CURSOR | 仅交互 |
| Antigravity | agy | AGY | 仅交互 |
| Kimi Code CLI | kimi 或 kimi-code | KIMI | 仅交互 |
| Hermes Agent | hermes | HERMES | 仅交互 |
| GitHub Copilot | copilot | COPILOT | 仅交互，VS Code 启动器可能提示安装 |
| Qwen Code | qwen | QWEN | 仅交互 |
| Factory Droid | droid | DROID | 仅交互 |
| Aider | aider | AIDER | 仅交互 |
| Amp | amp | AMP | 仅交互 |
| Cline | cline | CLINE | 仅交互 |
| Goose | goose session | GOOSE | 仅交互 |
| Kiro CLI | kiro-cli chat | KIRO | 仅交互 |

便携包不捆绑上述工具。程序从本机 PATH 和常见安装位置识别，Windows 使用 .exe 或已知 npm 包的 JS 入口，忽略 .cmd、.bat、.ps1 包装脚本。请先自行安装 CLI 并在工具内登录。Taskflow 不向本机进程注入已保存的 API 密钥。单独依赖环境变量密钥登录的工具可能需要另配账户。安装到已有目录后点击「重新检测」。修改 PATH 或覆盖路径后要重启应用。

可用 `TASKFLOW_<代号>_EXE` 指向本地程序的绝对路径，可选 `TASKFLOW_<代号>_MODEL` 指定角色使用的模型，默认为 CLI 自身设置。以下示例从解压目录运行，按实际安装位置修改路径。

```powershell
$env:TASKFLOW_GEMINI_EXE = "$env:APPDATA\npm\node_modules\@google\gemini-cli\dist\index.js"
.\Taskflow.exe
```

## 会话与运行

| 场景 | 操作与结果 |
| --- | --- |
| 新项目 | 发送补充要求会使用当前需求版本创建并应用一笔变更，旧版本冲突时需刷新。 |
| 执行中 | 输入修改要求后确认暂停，在检查点停下。点「返工」核对起点、受影响的步骤和意见，再确认执行。点「继续运行」沿用原任务。 |
| 等待审批 | 核对当前轮次和需求条目，点「查看详情」打开完整工作台。输入意见可退回修订，也可以批准当前版本。 |
| 失败或暂停 | 从执行过的步骤中选择返工起点。后端根据工作流和检查点决定能否恢复。 |
| 交付后 | 通过复验后，可按运行提供的能力下载、预览、基于该版本迭代及对比归档文件。 |

「项目主管」模式根据问号和常见提问开头区分咨询与修改。可手动切换模式。主管无法自行执行命令或改变运行，左侧每个角色展示其节点记录。执行中新增意见在暂停后通过返工进入工作流。侧栏按 Ctrl+B 切换，Ctrl+K 搜索，Ctrl+N 新建会话，Shift+Enter 换行，Esc 关闭工程面板。

## 数据和权限

- 数据默认保存在 `%APPDATA%\Taskflow Desktop`。可通过 `TASKFLOW_DESKTOP_HOME` 指定另一个绝对路径。项目、模型配置与原浏览器版隔离。关闭桌面窗口会停止本次控制器，运行中的任务可能中断。重新启动可恢复项目、目录关联和已保存会话。
- `desktop.json` 保存所选项目和本机目录路径。`projects/desktop-chats` 按项目保存会话正文和已知用量。会话文本属于本地项目数据，请勿写入密码或令牌。请勿把个人数据目录放进发布包。
- [主进程](../desktop/main.mjs)只向获准窗口附加临时请求令牌。主窗口使用隔离上下文，设置和原工作台不暴露桌面桥接。目录读取由[本地文件模块](../desktop/files.mjs)限制，拒绝上级路径、链接、常见凭据文件及超过 1 MiB 的文本。Git 差异和提交记录可能包含敏感内容，请自行确认后再引用。
- [主管](../desktop/supervisor.mjs)使用有限的项目摘要和同轮对话，不自动附带所选目录下的文件和终端输出。运行和审批继续使用[原工作流接口](API.md)。预览只打开控制器提供的独立本地地址。

## 开发和复验

在仓库根目录使用 PowerShell。首次安装 Electron 需要下载对应平台的运行时。`node-pty` 提供本机伪终端，`@xterm/xterm` 和 `@xterm/addon-fit` 负责终端显示与窗口适配。`diff` 用于对比两次交付中的文本。

```powershell
npm ci
npm run desktop
```

运行桌面端专项测试和真实窗口检查。后者使用临时数据目录、临时 Git 仓库及本机测试服务，模拟目录选择、流式回复和需求会议。测试用本地脚本模拟 Pi，验证原生伪终端的输入、切换、输出回看、退出、角色绑定和主管回复。它会验证未授权请求被拒绝、失败后返工、修订、批准、窗口切换和重启恢复。不会使用真实模型。

```powershell
node --test tests/desktop*.test.mjs
npm run desktop:test
npm run check
npm run lint
npm test
```

在 Windows x64 用新目录打包。打包脚本会获取当前 Node 版本的许可证，也可预先用 `NODE_LICENSE_FILE` 指定对应的本地文本。目标目录已存在时脚本会停止，以免覆盖旧包。将整个目录一起分发。

```powershell
npm run desktop:pack -- ".\output\Taskflow"
node desktop/smoke.mjs ".\output\Taskflow\Taskflow.exe"
```
