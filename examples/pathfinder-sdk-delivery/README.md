# PathFinder

零第三方运行时依赖的 ESM 网格寻路 SDK，附带中文交互式浏览器演示。

## 安装与调用

在项目目录运行 `npm pack`，然后在独立 Node.js 项目中运行 `npm install /path/to/pathfinder-local-1.0.0.tgz`。

```js
import { bfs, dfs, dijkstra, aStar, findPath } from 'pathfinder-local';

const grid = [[0, 2, 0], [0, 1, 0], [0, 0, 0]];
const result = findPath(grid, { x: 0, y: 0 }, { x: 2, y: 0 }, { algorithm: 'astar' });
console.log(result.path, result.cost);
```

公开函数：`bfs(grid,start,end)`、`dfs(grid,start,end)`、`dijkstra(grid,start,end)`、`aStar(grid,start,end)` 和 `findPath(grid,start,end,{algorithm})`。算法名为 `bfs`、`dfs`、`dijkstra`、`astar`。返回 `{found,path,visited,cost,steps,visitedCount}`。不可达时成本为 `Infinity`。BFS 求最少步数；DFS 不保证最优；Dijkstra 与 A* 求最低通行成本。

地图为非空矩形二维数组，`0` 是成本 1 的道路，`1` 是障碍，`2` 至 `9` 是对应进入成本。坐标 `{x,y}` 从零开始，只能上下左右移动。输入不会被修改。

## 演示

从项目根目录启动任意本地静态 HTTP 服务，例如 `python -m http.server 8000`，然后打开 `http://localhost:8000/demo/`。必须从项目根目录提供静态文件，以便页面导入 `src/index.mjs`。地图可以编辑、保存、导入和导出；对比结果来自四种算法在同一地图上的实际运行。

## 验证

运行 `node --check src/index.mjs` 和 `node --test`。演示文件不进入 npm 包；完整项目目录可作为包含 SDK 源码和 demo 的 ZIP 交付。

## Taskflow 交付案例复验

从仓库根目录进入案例目录，使用 Node.js 24 和 npm。复验只运行本地代码，无需模型或 npm 公共仓库。

```sh
cd examples/pathfinder-sdk-delivery
node --test
npm run verify
```

[原始需求](requirements.md)对应四种网格搜索算法及可交互演示。随包测试通过 5/5。验证脚本在临时目录执行 npm pack 和离线安装，先运行[最终消费者契约](consumer.mjs)，再通过包名运行[独立黑盒测试](blackbox.mjs)。固定场景 40 个、固定种子随机地图 200 张、大图 3 张，共 212721 次断言通过。独立参考使用反复松弛求步数和成本，允许不同的等价最优路径。

可在演示中加载加权地图，运行四算法对比，再切到不可达预设查看提示。仓库版本在 Edge 外部复验通过 72 项，包括编辑、动画控制、路径与包结果比对、地图导入导出、存储恢复及窄屏检查。上述命令不包含浏览器自动化。

## 交付过程

2026-12-22，Taskflow 快速流程以 sdk-library、ts-npm-sdk、native 完成交付。规格覆盖和编码超时曾阻塞运行，经平台修复后从检查点继续。独立审查发现动画状态冲突和小地图边界问题，返工后通过包契约、代码审查和 ZIP 冷启动复验。平台按 SDK 类型跳过内置浏览器验收，另行使用 Edge 验证演示。

- 运行编号 `db62e6d6-c8af-436e-8b30-65be0771143e`
- 最终候选 `1422d006`，平台报告 17 条模型回执，1 条用量未知。已知输入 1256303 Token，其中缓存 987679，输出 53967。
- 历史 ZIP SHA-256 `3075572cc66252ae0f9dd86ba49d1b379aee0203514a35a57c824364e52c456c`

仓库版本拆分了坐标校验、搜索扩展、路径重建和地图预设函数，整理了源文件格式，并增加复验命令。哈希仅对应原始交付包。平台修复、模型日志和原始压缩包未随案例提交。
