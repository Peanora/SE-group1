# 计算器交付接口约定

业务范围与预期结果以 `requirements.md` 为准。平台提供受控 HTTP 启动外壳和根 `package.json`。项目使用 Node.js 22 和原生 HTML、CSS、JavaScript。计算器不持久化数据，不使用平台提供的 SQLite 数据库路径。候选只提交业务源码和说明，不创建平台入口、安装依赖或启动监听进程。

| 项目相对路径 | 职责 |
| --- | --- |
| `src/app.mjs` | 导出 `async createApp({ databasePath })`，返回 `{ handle, close? }`。处理器接收 `{ method, path, headers, body }`，返回 `{ status, headers, body }`，其中响应正文为字符串或 Buffer。 |
| `src/calculation.mjs` | 独立的数学模块和输入验证，由请求处理器调用。 |
| `public/index.html` | 首页和语义化表单。 |
| `public/calculator.js` | 同源外置脚本，处理表单和结果状态。可另外使用同源外置 CSS。 |
| `tests/calculation.test.mjs` | 使用 `node:test` 实际调用数学模块，覆盖原需求中的运算和边界。 |
| `README.md` | 列出项目文件并说明技术取舍、`EXECUTION_SANDBOX_EXE`、`npm start`、在终端输出地址打开应用，以及如何运行项目测试。说明平台可提供 SQLite，但计算器无需持久化。 |

首页的 `data-testid` 在桌面和窄屏保持一致。每个定位符在页面中唯一。

| data-testid | 元素 |
| --- | --- |
| `first-operand-label` | 独立且可见的标签，文字为「第一个整数」，通过 `for` 关联输入框。 |
| `first-operand` | 第一个操作数输入框。 |
| `second-operand-label` | 独立且可见的标签，文字为「第二个整数」，通过 `for` 关联输入框。 |
| `second-operand` | 第二个操作数输入框。 |
| `operation-label` | 独立且可见的标签，文字为「运算」，通过 `for` 关联下拉框。 |
| `operation` | 原生下拉框，选项值为 `add`、`subtract`、`multiply`、`divide`。 |
| `calculate` | 提交按钮，显示「计算」。 |
| `result` | 成功时可见，只显示结果数字。发生错误时清除旧结果并隐藏该元素或移出 DOM。 |
| `error` | 失败时可见，只显示原需求指定错误文字。下一次成功时清除并隐藏或移出 DOM。 |

浏览器用客户端校验处理非法整数、越界和除零，并在表单提交时显示原需求的错误文字。浏览器控制台守卫会将网络错误输出视为失败，因此预期的用户输入错误在客户端拦截。服务端仍须独立执行同样的值域、类型与除零校验，并提供原需求规定的 HTTP 响应。
