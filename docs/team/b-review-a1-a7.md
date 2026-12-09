# B 对 A1–A7 分支的复验记录

日期：2026-12-09；评审角色：B（霍利屹，AI 辅助）。本次只评审，不修改 A 的源文件或断言。隔离工作树中的合并候选尚未提交或推送。

> 本文保留合并前的评审快照。此后用户明确要求继续合并，A系列已整合到集成分支；最新操作与冲突处理见 [集成记录](integration-log.md)。下文“未合并”等措辞描述评审当时状态，不代表本次集成后的实时状态。

## 结论与已执行操作

**评审未通过，未合并 A 系列分支。** 主要阻塞为 A1/A2/A3/A5/A6 违反现行 lint 门禁、A2 的合法依赖图执行顺序不一致，以及 A7 浏览器复验尚未通过。没有为了合并放宽门禁、替换断言或伪造 Approve。

B 的 `947a744d30bafddd24c94e4a455796ec0cb9b76a` 已正常推送至 `feat/B-review-process`，未强推；对应草稿 PR #21 随分支更新，未合并 B PR。

截至核对时，远端存在六个 A 开发分支及 `docs/a-integration-plan`，未找到对应 A 系列 PR。现有打开的 PR 是 #20/#21 和 D 的 #30；不能把本次本地评审写成 GitHub 上已批准 A 的 PR。

## 复验基线与方法

- 最新 main：`c1691b8c2049880e1cf6b7f40edf3bae2e95b0e2`，已合入 F 的 lint、后端类型检查和质量门禁。
- 六个候选均在独立工作树中执行 `git merge --no-commit --no-ff origin/<A分支>`，与该 main 构造实际合并内容。六次均自动合并成功，不代表验收通过。
- Node.js 24.22.3，使用同运行时附带 npm 执行锁定安装；未调用真实模型或读取凭据。各候选包/锁文件相同，隔离工作树复用同一份已安装依赖。
- 首次误用系统 npm 8 / Node16，导致 TypeScript 平台包漏装；已用 Node24 自带 npm 重新执行锁定安装。以下 check 结果均来自修正后的环境，不把首次环境错误算到 A。
- 日志保存在 B 本地忽略目录 `output/a*-review-*.log`，不上传运行日志。
- 未修改main的对照：lint退出0（108文件、161条在基线容许范围内的历史警告），同一工作台浏览器文件2/2通过。因此A各分支的变更文件lint失败不能归为“整个环境没有可运行的lint”。

## 分支结果

| 子任务 | 候选分支 / SHA | 实际检查 | 结论 |
| --- | --- | --- | --- |
| A1 | `feat/a-delivery-refactor` / `dce6883` | check通过；lint退出1；全量134项：122通过、0失败、12跳过；原 tests 无改动 | 功能回归通过，质量门禁阻塞 |
| A2 | `feat/a-workflow-driven-delivery` / `8982971`，含A1/A6 | check通过；lint退出1；A2+A6新增专项3/3通过；另有合法图顺序反例 | 打回：依赖执行不完整及lint阻塞 |
| A3 | `feat/a-split-delivery-service` / `ef2550e` | check通过；lint退出1；全量134项：122通过、0失败、12跳过 | 功能回归通过，质量门禁阻塞 |
| A4 | 集成计划分支 `docs/a-integration-plan` / `8beb66c` | 只读核对计划和集成日志；未执行A系列正式合并 | 待实际集成和记录更新，不能提前通过 |
| A5 | `feat/a-fix-sqlite-ebusy` / `eee668c` | check通过；lint退出1；新增shutdown排空用例1/1通过 | 定向通过，质量门禁阻塞；B未重复执行作者声称的5轮全文件回归 |
| A6 | `feat/a-coder-refactor-and-selfcheck` / `b48bcfb` | check通过；lint退出1；既有coder与新增A6测试合计9/9通过 | 定向通过，质量门禁阻塞 |
| A7 | `feat/a-contracts-and-frontend-split` / `1c2499f` | check、lint通过；ui:build通过；全量135项：122通过、1失败、12跳过；浏览器单文件复测1通过、1失败 | 待查明浏览器失败并通过集成回归 |

12个跳过保持原环境条件，不计入通过。本次未运行真实沙盒可选验收、真实模型完整交付；A2/A5/A6未重新完整全量运行，不声称它们全量绿灯。

## 评审意见

### [阻塞] A2 仍将前置阶段与执行阶段固定分开，合法依赖图未被完整执行

位置：A2候选 `lib/agentic/delivery.mjs:24`、`:28`、`:44`。

`buildPreCodingLayers` 仅保留前置节点，执行阶段又使用固定 `EXECUTION_LAYERS`。因此跨两组的依赖会被丢弃。

实际探针在默认图上将 `coding.dependsOn=['spec']`、`planning.dependsOn=['coding']`，清空写路径以排除并行文件冲突。`validateWorkflowGraph` 返回 valid=true，预期拓扑顺序含 `spec → coding → planning`。通过节点替身仅记录调度顺序，实际却是 `spec → planning → design_review → coding → acceptance → release`。

这是调度隔离探针，不是产品验收通过或真实编码记录；没有调用模型。脚本为本地 `output/a2-review-order-probe.mjs`，结果为 `a2-review-order-probe.log`。

请 A 让实际执行覆盖图中的跨阶段依赖及支持的节点；若某些编排不支持，应在校验/编辑入口明确拒绝并说明范围，不能接受合法图后静默改顺序。保留已有顺序正例，另加反例回归。

### [阻塞] A1/A2/A3/A5/A6 未通过已合入 main 的 lint 门禁

F 的 `scripts/lint.mjs:25` 对变更文件采用0警告上限。历史代码搬到新文件或修改仍超限的旧文件后，也会触发门禁；“总警告变少”或“单个函数低于150行”不足以通过。

代表性定位（均为被评审分支内行号）：

| 分支 | 文件与行 | 实际诊断 |
| --- | --- | --- |
| A1 | `lib/agentic/nodes/acceptance.mjs:13` | `buildAttemptRecord`复杂度55，上限15 |
| A1 | `lib/agentic/nodes/context.mjs:145` | `createDeliveryContext`复杂度35，上限15 |
| A2 | `lib/agentic/workflow/scheduler.mjs:51` | 调度函数复杂度17，上限15；另继承A1/A6诊断 |
| A3 | `lib/agentic/delivery/lifecycle-runner.mjs:242` | `_omit`未使用 |
| A3 | `lib/agentic/delivery/progress-tracker.mjs:70` | `applyProgressPhaseMutation`复杂度55，上限15 |
| A5 | `lib/agentic/delivery/service.mjs:52` | 修改文件中的服务函数1472行，上限150 |
| A5 | `tests/agentic-delivery-http.test.mjs:1142` | 修改文件中的测试函数195行，上限150 |
| A6 | `lib/agentic/coder.mjs:186` | `runLayeredCoding`复杂度29，上限15 |
| A6 | `lib/agentic/workflow/controls.mjs:47` | `humanDecision`复杂度28，上限15 |

请 A 基于最新 main 修复相应问题，必要时按依赖重新组合 A5/A3，保留原断言。不要由 B 擅自改 F 的规则或增加忽略配置使其绿灯。

### [阻塞] A7 浏览器正向回归未通过，原因尚未确定

位置：`tests/agentic-workbench-browser.test.mjs:159`、`:260`。

全量中桌面/窄屏交付用例在159行失败：默认Agentic复选框 isChecked 为 false，预期 true。单独复测该文件时，该用例又在260行失败：源码查看器仍显示“正在读取文件…”，未匹配 createApp；PRD审批浏览器用例通过。

为核对归因，在未改动 main `c1691b8` 的独立工作树构建前端并运行同一浏览器文件，2/2通过。这还不足以证明 A7 必然引入稳定缺陷：可能涉及请求完成时序、负载或拆分后资源加载，尚未定位。不能把该结果写成“已证明基线失败”或通过盲目重试消除失败记录。

请核对默认配置就绪时机、源码请求响应和加载完成状态；若原测试需要等待实际状态完成，应说明业务依据并保留原断言。修复后复跑该文件及完整套件。

### [主要] A4 集成记录落后于远端事实

位置：`docs/a-integration-plan` 分支 `docs/team/integration-log.md:11` 起的状态表。

记录仍称未收到F/B/D的PR；目前F的多份PR已合入main，B有#20/#21，D有#30。请 A 更新为实际接收、评审、合入状态，分清作者自测与B复验，不提前填写A合并提交。A5排空修复也已包含在A3拆分实现中，应记录合并次序和冲突处理。

## main 分支保护核对

用户要求的 GitHub 网页检查未完成：Computer Use 因不能可靠确定当前浏览器URL而停止，未继续UI操作或更改设置，也未取得网页截图。

随后通过 GitHub **公开只读API**核对：[main分支元数据](https://api.github.com/repos/Peanora/SE-group1/branches/main)，实际返回：

```json
{
  "name": "main",
  "protected": false,
  "protection": {
    "enabled": false,
    "required_status_checks": {
      "enforcement_level": "off",
      "contexts": [],
      "checks": []
    }
  }
}
```

据此，查询时main未开启分支保护。**Actions存在不等于必需检查已启用。** 网页管理员复核入口为仓库 Settings → Branches 与 Rules → Rulesets。此处只报告状态，没有新增或修改保护规则，也没有尝试以红灯分支验证是否能绕过合并。

## 后续合并条件

1. A修复上述阻塞并提供实际PR；依赖顺序建议遵循A1、A5/A3、A6、A2，A7独立核对。A2已包含A1/A6，不能将重复提交当新增成果。
2. B对更新后的确切head SHA复验，检查相对最新main的合并候选；门禁通过后再提交评审结论并合并，不伪造真人Approve。
3. main保护由有权限的管理员配置，必须包含团队约定的必需检查及交叉评审；本次未代为开启。
4. 每次正式合并记录提交和集成回归；修复前本报告结论为“未通过，未合并”，不以权限允许推送代替质量批准。
