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

## 2026-12-25 验收

Taskflow fast 运行在编码阶段超时。这里提交的是保留草稿经 Codex 辅助修复后的独立交付版。未走完平台自动发布，未提交运行目录、凭据或浏览器配置。

| 检查 | 通过 | 证据范围 |
| --- | --- | --- |
| 解压后 Node 单测 | 6/6 | 静态入口、旧数据、非法引用、环、级联与锁定 |
| Edge 159.0.4402.78 断网桌面 | 7/7 | 历史分叉与刷新、IME、损坏与迁移、导出、筛选排序和按 ID 重排删除、锁定回滚、成环与导入、拖拽缩放、配额及离开提示 |
| 390 × 850 窄屏 | 1/1 | 拖动、左右缩放、撤销重做和刷新 |
| Edge 进程重启 | 1/1 | 同一临时配置关闭后重开，读回已保存任务 |

独立 ZIP SHA-256 为 3A313553194DA4B049BBDB7130348EB6BA70DDCE26DFDBE3CD06D14DC8738E19。包内含 public、src、tests、requirements.md 和 verify.mjs。仓库另附本说明及问题记录。
