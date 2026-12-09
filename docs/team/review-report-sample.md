# B 审查报告样例（确定性夹具）

此文由测试夹具调用当前实现生成。候选标识、LLM回包、测试摘要、返工40ms/3轮/60行均为明确的合成测试输入；ESLint诊断与准备耗时是本次实际执行结果。不是实际项目交付、真人评审或付费模型通过证明。

# 独立代码审查报告（第 1 轮候选 · 第 1 次审查）

- **审查架构模式**：多 Agent 并行独立审查（4 席并发）
- **候选提交（Git Commit）**：`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
- **源码摘要（SHA-256）**：`bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`
- **实际审查范围**：full；基线 未提供；变更文件 未提供
- **跨运行清单保存**：not_recorded_missing_run_binding（未提供运行绑定时不猜测归属）
- **自动化接口测试（HTTP/SQLite）**：1 通过 / 0 失败
- **端到端集成验收（桌面+窄屏 Edge）**：1 通过 / 0 失败
- **最终审查裁决**：`pass` → **通过并放行封包（accepted）**
- **开放阻塞项**：0 项（代码缺陷 0 / 测试缺口 0），非阻塞建议 1 项

## 一、FTR 评审质量度量（WPS & 缺陷密度 DD）

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| 工作产品规模（WPS） | `302 SLOC (0.302 KLOC)` | 业务源码有效代码行数 |
| Errmajor / Errminor / 待分类 | 1 / 0 / 0 | 按返工轮次或改动行数分类；缺数据不按严重性代填 |
| Ep / Ea / Er / Ereview | 251.76729999999998 / 20 / 40 / 311.7673 | Agent毫秒，不是人时；Ea为并行席位耗时之和，Ereview = Ep + Ea + Er，任一未知则总量未知 |
| 缺陷密度（DD = Err_tot / KLOC） | **`3.31 缺陷/KLOC`** | 仅计算有源码证据的问题；无源码规模则未知 |
| 跨运行基线 | 未提供，样本 0 | 只使用已记录且完整的审查，不混入未知或未完成记录 |
| 密度核对提示 | 无提示或数据不足 | 不能以偏低密度直接证明审查有遗漏 |

## 二、各席位正式检查清单汇总（FTR Checklist）

| 审查席位 | 检查项 | 结果 | 核验说明 |
| --- | --- | --- | --- |
| 代码规范与可维护性审查 Agent | 给定源码与诊断 | `PASS` | 仅为格式和路由测试夹具 |
| 业务与需求一致性审查 Agent | 给定源码与诊断 | `PASS` | 仅为格式和路由测试夹具 |
| 安全与工程架构审查 Agent | 给定源码与诊断 | `PASS` | 仅为格式和路由测试夹具 |
| 测试充分性与 UX 验收审查 Agent | 给定源码与诊断 | `PASS` | 仅为格式和路由测试夹具 |

## 三、各审查席位独立结论

### 代码规范与可维护性审查 Agent（`pass` · 5ms）

确定性模型夹具：检查给定文本。

- **[未编号 · major/code_defect] `eslint:src/app.mjs:max-lines-per-function:1` max-lines-per-function**（目标：`src/app.mjs`，证据：verified src/app.mjs:1）：Function 'app' has too many lines (302). Maximum allowed is 150.

### 业务与需求一致性审查 Agent（`pass` · 5ms）

确定性模型夹具：检查给定文本。

- 本席位未发现阻塞或建议项。

### 安全与工程架构审查 Agent（`pass` · 5ms）

确定性模型夹具：检查给定文本。

- 本席位未发现阻塞或建议项。

### 测试充分性与 UX 验收审查 Agent（`pass` · 5ms）

确定性模型夹具：检查给定文本。

- 本席位未发现阻塞或建议项。

## 四、标准 Bug 清单（三要素：Symptom / Fault / Root Cause）

| Bug ID | 严重度 | 分类 | 目标位置 | 症状（Symptom） | 错误定位（Fault） | 根本原因（Root Cause） |
| --- | --- | --- | --- | --- | --- | --- |
| `BUG-R1-01` | `Sev3` | `code_defect` | `src/app.mjs` |  |  | max-lines-per-function |

## 五、跨轮次 Bug 生命周期追踪（Open → Resolved → Closed）

| Bug ID | 键名 | 严重度 | 当前状态 | 状态轨迹 |
| --- | --- | --- | --- | --- |
| `BUG-R1-01` | `eslint:src/app.mjs:max-lines-per-function:1` | `Sev3` | **`OPEN`** | R1:open |

## 六、审查总结

[代码规范与可维护性审查 Agent] 确定性模型夹具：检查给定文本。 | [业务与需求一致性审查 Agent] 确定性模型夹具：检查给定文本。 | [安全与工程架构审查 Agent] 确定性模型夹具：检查给定文本。 | [测试充分性与 UX 验收审查 Agent] 确定性模型夹具：检查给定文本。
