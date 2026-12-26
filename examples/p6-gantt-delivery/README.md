# 序刻 · 离线排班与甘特编辑器

用 Edge 打开 [public/index.html](public/index.html) 即可开始，运行无需联网或安装依赖。新建任务时设置日期、分组和前置任务，拖动色条改期，拖动两端缩放。窄屏可左右滚动时间线。任务保存在当前浏览器的 localStorage 中，移动文件、换浏览器或清理数据前请先导出 JSON。

[原始需求](requirements.md) · [运行、故障和修复记录](ISSUES.md)

## 本地复验

在装好仓库依赖和 Edge 的 Windows 环境中，从仓库根目录使用 Node.js 24 执行以下命令。测试使用独立浏览器配置，无需模型。

~~~sh
node --test examples/p6-gantt-delivery/tests/app.test.mjs
node examples/p6-gantt-delivery/verify.mjs
~~~

第二条命令可追加解压后的 public/index.html 路径。脚本使用仓库的 playwright-core，检查页面异常、控制台错误和 HTTP 请求。src/app.mjs 仅用于平台静态预览。

## 正式交付验收

Taskflow 运行 11ca53e3-7e4e-4e9a-bcc9-961b60981600 已 completed，审查通过。正式 ZIP 启动后 HTTP 200，浏览器检查 9/9，正常退出并释放端口。以下为正式解压件在 Edge 159 断网模式下的独立复验，应用单测另通过 10/10。

| 题卡必测项 | 通过依据 |
| --- | --- |
| 历史分叉 | A、B、C 撤销两次后新增 D，重做禁用，刷新后结果一致 |
| 筛选重排与删除 | T1 至 T5 中筛出 T3、T5，拖动后删除 T5，核对隐藏任务字段 |
| 依赖 | A、B、C 级联顺延，拒绝成环，锁定冲突整次回滚 |
| 中文 IME | 搜索与行内编辑模拟组合输入，Enter 不误提交 |
| 存储 | 损坏 JSON 可备份，旧数组可迁移，配额异常可导出未保存数据 |
| 拖拽与缩放 | 1280 和 390 像素宽度用鼠标拖动及调整两端，控制台错误为零 |

另验 JSON 导入导出、离开提示和关闭 Edge 后重开读取。正式 ZIP SHA-256 为 631e2c7fd14eba24ac5239947ccdb0d9d8b4aa7d2c204686af7285a011fd4190。仓库收录解压件的 public、src、tests 及独立验收脚本。早期独立包的记录仅供排障。
