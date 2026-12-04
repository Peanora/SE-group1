# 同候选复验接续

本轮基线 `main/f706f65`，工作副本干净。用户指定运行31的 `70e0567f` 与包裹领取登记簿的 `08363205`。当前工作区未找到两次原项目JSON、签名Worker快照及候选仓库；不从历史说明补造授权或回执，不复制本机密钥。先用隔离夹具验证接续机制，两次真实运行仍待原环境验收。

目标：依据同版原授权、冻结清单、已结算签名失败及Git/模型回执，保留已通过任务，对原失败候选重新执行独立检查，生成新的可信结果，继续剩余集成及正式交付。旧失败只读保留；基础设施/工具问题不直接派发编码，仅真实业务缺陷走原内部开发返工。

范围：复用持久Worker、已通过任务前缀、来源核对、当前HTTP/Edge验收、独立Review、现有封签和自动工作台。复验保持候选提交不变，不导入客户端的通过结论。新执行与原失败有不可变关联，重复操作只返回同一接续执行，重启从原派发意图/Worker回执核对，不重复派发或记账。

验证：隔离串行任务图的最终候选补验与中间候选复验后进入集成；检查重复重试、重启、错版/错清单/源码或回执篡改、真实失败仍阻止交付，原通过分支零新增编码。实际运行及限制完成后补记。

## 已实现

- 复用现有持久Worker、冻结审批、签名前缀和正式封签。复验描述签入新授权，并在执行与发布两端核对原已结算失败、当前任务/候选/清单和原记录哈希；不能从客户端声明通过。
- 原失败的Git候选被克隆到独立目录，复验不生成空提交、不更改原候选。自检、HTTP/产物、Edge及Review重新产生本次尝试的回执。新回执保有原来源链，旧失败JSON和旧签名不变。
- 原授权剩余调用同步用于服务预留、Worker上限和封签结算；后续业务返工也继承剩余额度，不因新执行重新补满。通过前缀不计入新派发。数据库关联与预留原子保存，重复请求及重启返回同一接续执行。
- 原自动工作台恢复原授权文件及配置指纹，不创建新的用量授权。页面提供入口及说明，后端的新回执决定状态。基础设施或工具失败停止；业务不符经同版来源和检查编号核对后才回到内部开发。

## 实际验证

| 检查 | 结果与证据 |
| --- | --- |
| 原生专组 | 使用 `TASKFLOW_TEST_REAL_SANDBOX=1`、本机 `EXECUTION_SANDBOX_EXE` 执行 `node --test --test-concurrency=1 tests/planned-candidate-revalidation.test.mjs`，4/4通过，0跳过。包含3个完整原生场景及1个无效输入检查。日志 `output/revalidation-native-final.log`。 |
| 相关回归 | `node --test --test-concurrency=2 tests/automatic-delivery-http.test.mjs tests/planned-execution-panel.test.mjs tests/planned-worker-historical-delivery.test.mjs tests/planned-completed-prefix.test.mjs tests/planned-execution-service.test.mjs tests/planned-lifecycle-http.test.mjs tests/verification-failure-routing.test.mjs`：192/192通过，0跳过，日志 `output/revalidation-regression-final.log`。 |
| 新增分流 | 上述回归启动后新增的3项分流检查单独以 `--test-name-pattern=同候选失败分流` 执行，3/3通过。原授权编号保持；基础设施和错配证据均未派发，实际业务不符才派发内部增量返工。日志 `output/revalidation-routing.log`。本轮共199项不同检查通过。 |
| ZIP独立验收 | 三个原生场景的真实下载件都由 `verifyPlannedArchiveDelivery` 在干净目录解包、实跑 `npm start` 和独立HTTP/双视口Edge，`checks_passed` 且停止已确认；原生目录保留 `release-verification.json`。 |
| 版本和计量 | 原生测试实际核对错候选、错清单和错验证器拒绝，重试/重启同一执行编号及下载字节一致；原通过任务不重新编码，SQLite关联只有1条、预留归零、计费等于夹具真实派发，累计调用不超过原图12次。 |
| 浏览器交互 | 桌面1440与窄屏390实际点击新入口，确认请求仅含版本字段、不提交通过结论、不因受理开放下载，原失败仍保留；页面异常及控制台错误由面板套件检查。 |
| 最终检查 | 显式Node24/npm运行 `npm run check`：TypeScript通过，423个脚本语法通过；`npm run ui:build`通过；`git diff --check`通过。日志 `output/revalidation-check-final.log`、`output/revalidation-build-final.log`。 |

所有模型为本机HTTP夹具，无真实付费模型调用。原生环境先实际验证MXC的工作区外读写与网络拒绝。系统npm默认绑定Node16，首次依赖安装缺少可选原生绑定；随后显式使用Node24按原锁文件安装成功。为实跑源码包 `npm start`，在忽略的 `output/revalidation-runtime` 内准备Node24/npm副本，不修改系统配置或原环境密钥。

验证中发现并修复：活动接续期间重复请求不能再要求旧审批处于空闲；原剩余额度必须与服务预留/封签一致；自动运行的重复接续入口应允许进入原幂等校验。第一次预算错配时真实门禁正确拒绝了结果，未绕过；失败日志保留在 `output/revalidation-native-budget-failure.log`。相关回归发现基线两处测试夹具仍把 `views` 数组传给已改为 `{views,routes}` 的行为定义接口（`git show f706f65` 可核对）；本轮只修正夹具调用，保留原测试断言，最终192项全部通过。新增分流测试还修正了等待条件，必须取得非空的新执行编号，不能把派发前的空指针当作已启动。

## 限制与交接

未运行整个仓库全量测试、真实模型质量或两个原业务项目的正式交付。首版支持持久Worker串行单失败点，前置已通过、后继未派发且无并行合并/跨任务返工图；其他图保持拒绝，不拼凑不同执行的通过状态。一次失败与同一验证器只关联一次接续，重复点击不追加预算。

当前原生夹具为可复核的小型Web软件，不等同于运行31或包裹项目。两次真实运行的快照、候选Git、冻结清单、原授权与私有回执仍在原环境；本轮不复制或索取密钥，不用文档里的通过数补造结果。运行31四组补验须在原环境核对批准依据、实跑报告和同候选终审，再经本入口正式复验和封签。包裹项目须从其原图放行待执行集成，再做整项目验收、终审、正式ZIP与独立启动检查，二者当前仍待验收。

操作及接口见 [说明](../SAME_CANDIDATE_REVALIDATION.md)。本轮仅保存本地版本，不推送、不开PR、不部署，也不重启用户原常驻服务。
