# 基准 02 二期增量变更需求（02-stateful-workflow.change-v2）

## 变更背景
基于一期已验收版本进行小范围增量迭代，**不得破坏一期 `REQ-001` ～ `REQ-009` 的认证、库存原子扣减与状态机回归基线**。

## 增量变更条目
- **CHG-001 驳回原因必填**：管理员将 `pending` 申请驳回为 `rejected` 时，必须提供 4-200 字的 `rejectReason`；为空或不足 4 字时返回 HTTP 400，并在申请卡片上展示驳回原因。
- **CHG-002 逾期状态标记**：当 `approved` 申请的预计归还日期早于当前日期（YYYY-MM-DD）时，接口返回 `isOverdue: true` 字段并在前端展示“已逾期”徽章，同时仪表盘新增“逾期未还数”统计卡片。
- **CHG-003 设备借用频次统计**：在设备列表接口及界面卡片上补充每台设备的累计审批通过借用次数 `borrowCount`（仅统计进入过 `approved`/`returned` 的记录）。

## 回归保护约束
- 保持原有 `GET /api/devices`、`POST /api/requests`、审批与归还接口路径及既有字段兼容。
- 保留一期全部 `data-testid`，仅对新增字段与统计卡片追加新 `data-testid`。
