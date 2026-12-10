# 本地分支与工作树盘点

2026-12-09 于本次 F 开发副本记录。开工前仅有 main（a978ea8）及其工作树，标签数为 0。下表为执行任何清理前的快照。

| 分支 | 盘点时提交 | 用途 | 处理 |
| --- | --- | --- | --- |
| main | a978ea8 | 团队基线 | 保留 |
| feat/F-quality | cf5aa81 | 首个门禁 PR | 开发中，保留 |
| feat/F-repository | a978ea8 | 本次盘点及写入归属 | 开发中，保留 |

`git branch -v` 列出 3 个本地分支。`git worktree list` 列出 1 个工作树（仓库根目录，签出 feat/F-repository）。`git tag --list` 输出为空。本副本无废弃项，无删除和归档标签。其他开发副本里的工作树需由持有人另行盘点。

---

## 2026-12-09 主开发机（Role A / Peanora）历史分支全量归档与清理（F-7）

清理前本地共 **214** 个分支（206 个冲刺前历史 `codex/*` 分支、7 个已通过 PR #31 合入 `main` 的 A1–A7 分支、1 个 `main`）。清理前先在此完整导出分支名与提交号，并将外部工作树无损转为 detached HEAD（不删除任何外部归档目录文件），清理后本地分支数 ≤ 20。

| 分支名 | 清理前提交 | 工作树 | 最后提交说明 | 处理 |
| --- | --- | --- | --- | --- |
| `codex/approved-card-actions` | `246e681` | 外部工作树 | Project approved card-root editing and direct deletion contracts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/architecture-convergence-20261203` | `d44347e` | 外部工作树 | Converge engineering evidence and recover settled planning checkpoints | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-api-modality` | `98a3588` | 外部工作树 | Bind API-only requirements to their approved HTTP evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-api-proof-recovery` | `8da7458` | 无 | Explain missing approved HTTP proofs during checklist recovery | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-approved-format-proof` | `b378614` | 外部工作树 | Bind approved exact formats to executable acceptance proof | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-approved-integer-range` | `5b4db1c` | 外部工作树 | Compile bounded integer rejection from approved shared requirements | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-approved-range-variants` | `ae230ae` | 外部工作树 | Corroborate equivalent approved integer range declarations | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-approved-verification-formats` | `f4f4ca6` | 外部工作树 | Carry approved format checks into new verification requests | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-browser-http-reference-diagnostic` | `f9e5463` | 外部工作树 | Explain browser references against frozen same-requirement HTTP proofs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-browser-integer-range` | `7001040` | 外部工作树 | Match any exact witnessed out-of-range integer | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-browser-negative` | `ee52fff` | 外部工作树 | Bind approved negative HTTP evidence to native browser clicks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-capacity-proof-feedback` | `facce8f` | 外部工作树 | Diagnose protected proof gaps in oversized browser repair drafts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-clear-capacity-advice` | `1a52143` | 外部工作树 | Plan exact browser clear cases within the existing step capacity | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-clear-result-proof` | `138d995` | 外部工作树 | Prove cleared error results without requiring visible empty controls | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-conditional-browser-rejection` | `0432ba5` | 外部工作树 | Verify conditional browser HTTP rejection through UI readback | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-engineering-repair-context` | `1a2aa55` | 外部工作树 | Preserve engineering draft fields during scoped rework | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-equivalent-evidence-modalities` | `eecfcba` | 外部工作树 | Recognize equivalent scoped HTTP and module evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-http-combined-proof` | `97b89a3` | 外部工作树 | Bind approved combined API requests to typed JSON responses | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-http-draft-progress` | `64b3f32` | 外部工作树 | Count verified HTTP witness progress in automatic delivery | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-http-request-modality` | `d1b71b7` | 外部工作树 | Require real HTTP proofs for approved request and document contracts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-http-typed-wording` | `f24715f` | 外部工作树 | Recognize equivalent typed API request wording | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-joint-verification-scopes` | `d196050` | 外部工作树 | Infer task scopes for short joint verification proposals | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-managed-git-long-paths` | `78afec8` | 外部工作树 | Support deep Windows paths in managed Git and local transport | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-http-mime-proof` | `21bff59` | 外部工作树 | Cover malformed and ambiguous media types in the native scenario | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-mxc-long-probe` | `2b006fc` | 外部工作树 | Keep the native sandbox probe within Windows path limits | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-node-coverage` | `b77c8ed` | 外部工作树 | Keep native test coverage clauses with their approved test scope | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-spec-review-gate` | `e1d36ea` | 外部工作树 | Wait for verification before measuring checklist fixture progress | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-test-ownership` | `e2dbac7` | 外部工作树 | Bind explicit native Node test coverage to repository evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-visible-label` | `c531d14` | 外部工作树 | Run label calibration with the production browser defaults | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-native-worker-reconnect-wait` | `d65d2e8` | 外部工作树 | Wait for worker progress after the recovery lease transfers | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-one-scope-worker` | `bb3d17d` | 外部工作树 | Run single-scope approvals as whole-project Worker jobs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-owned-repo-proof` | `6b91792` | 外部工作树 | Classify repository evidence from each approved source obligation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-policy-eol` | `d870e4e` | 外部工作树 | Pin source bytes for portable policy fingerprints | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-prerequisite-proof-replay` | `cd1bb2f` | 外部工作树 | Keep native test coverage clauses with their approved test scope | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-prerequisite-repository-proof` | `0254083` | 无 | Keep complete repository proofs in their writing tasks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-publication-atomicity` | `0b8ec60` | 外部工作树 | Keep staged run publication on the store save boundary | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-publication-tdd` | `0203deb` | 外部工作树 | Reproduce rejected project and run publication leaks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-retry-consent-fixture` | `d701a67` | 外部工作树 | Decode the checklist consent fixture model context | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-scope-readback-owner` | `98973d4` | 外部工作树 | Cover disjoint runtime authors in verification scope inference | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-scoped-project-layout` | `00c3e2f` | 外部工作树 | Verify intermediate layout against exact planned descendant paths | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-shared-range-preflight` | `7dc0095` | 外部工作树 | Route proven shared range omissions to engineering repair | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-spec-approval-handoff` | `90168bf` | 外部工作树 | Revalidate the confirmed specification meeting before verification | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-spec-review-disclosure` | `083b091` | 外部工作树 | Open specification review when the run reaches confirmation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-stage-pending-format` | `dc658e7` | 外部工作树 | Require acceptance design to resolve deferred format checks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-staged-http-progress-wait` | `17a3052` | 外部工作树 | Observe staged HTTP fixture progress within bounded idle waits | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-theme-persistence-proof` | `f9baf9a` | 外部工作树 | Align theme planning and bind persistence to the original URL | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-visible-exact-text` | `fffa5d0` | 外部工作树 | Require atomic browser visibility on explicit exact text checks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-worker-predispatch-recovery` | `54b4d9a` | 外部工作树 | Reconcile approvals left active before Worker dispatch | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-worker-predispatch-regression` | `a9a38ca` | 外部工作树 | Test recovery from both pre-dispatch authorization windows | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-worker-publication` | `c0a98cd` | 外部工作树 | Test reconnect before and after Worker publication seal | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/audit-worker-start-settlement` | `219fca8` | 外部工作树 | Exercise automatic scopes in worker service fixtures | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/automatic-checklist-start-ui` | `767e67e` | 外部工作树 | Expose verified fresh automatic admission in the workbench | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/automatic-engineering-return` | `1b777a8` | 外部工作树 | Return independently verified checklist blockers to engineering | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/automatic-login-checklist` | `2a9d791` | 无 | fix: release confirmed preview exits and budget interactive output | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/automatic-settled-recovery` | `e9cae34` | 外部工作树 | Continue settled integration failures from verified review evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/batch-source-audit` | `4695da3` | 外部工作树 | Batch Git blob reads during signed candidate source audits | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/browser-admission` | `4073882` | 外部工作树 | Reject missing browser dependency before model reservation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/browser-auth-diagnostics` | `f709edc` | 无 | fix: correlate native anonymous auth diagnostics in browser acceptance | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/browser-observation-navigation` | `f28aee8` | 外部工作树 | Cover browser observation recovery and fail-closed boundaries | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/browser-result-ownership` | `a9cb6c2` | 外部工作树 | Reject browser prefixes using unavailable feature results | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/browser-zero-order-budget` | `8a69e8b` | 外部工作树 | Ground missing sort repair after verified prerequisite drag | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/candidate-acceptance-gate` | `223ac98` | 无 | docs: record independent acceptance of candidate review gate | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/checklist-definition-reference-catalog` | `5df6b89` | 外部工作树 | Compile version-local definition evidence selectors for checklist reviews | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/close-all-evidence` | `f590236` | 外部工作树 | Renew frozen tests only for a bound source repair after policy changes | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/close-delivery-loops` | `350853d` | 外部工作树 | Run approved data evolution in a persistent Worker | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/coherent-retry-baseline` | `f164d3a` | 外部工作树 | Recover an authenticated serial task chain for post-navigation retry | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/combined-fixture-fix` | `f24f413` | 外部工作树 | test: synchronize specification shutdown with actual dispatch | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/compatible-pending` | `577a0f0` | 外部工作树 | Safely settle a terminal Worker from the compatible prior policy | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/complete-delivery` | `5a9b82a` | 外部工作树 | Authorize bounded continuation of settled staged checklists | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/complete-review-history` | `590632d` | 外部工作树 | Record real delivery, review, and Worker recovery evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/complete-workbench` | `e734bde` | 外部工作树 | Give strict staged browser requests exact observable goals | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/completed-review-signed-lineage` | `0bc9f81` | 外部工作树 | Trace retained reviews to their original signed task completion | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/confirmed-answer-sources` | `0739759` | 无 | fix: bind confirmed question options to specification sources | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/delivery-proof` | `7b384ea` | 外部工作树 | Preserve larger complete planned Review histories | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/diagnose-unobserved-drag` | `c490359` | 外部工作树 | Diagnose incomplete browser drag evidence before retrying | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-crud-action-selectors` | `1360ad7` | 外部工作树 | Require declared item action controls before browser checklist | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-locate-unknown-field` | `e3f6e58` | 外部工作树 | Identify unsupported engineering fields for targeted repair | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-plan` | `e99df1b` | 无 | feat: draft requirement-bound engineering contracts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-planning-integration` | `5ae6e18` | 无 | Integrate approved-spec engineering proposals into model planning | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-planning-integration-fix` | `d669a70` | 无 | fix: bound planning receipt finalization and sanitize storage errors | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-query-examples` | `51e2781` | 外部工作树 | Specify shared exact query examples in engineering contracts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-responsive-layout` | `e13850e` | 外部工作树 | Reject untestable responsive pages during engineering planning | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-stack-compatibility` | `20363ee` | 无 | fix: accept bounded compatible native stack descriptions | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/engineering-theme-observability` | `d9b37ed` | 外部工作树 | Require readable current state for explicit UI theme switching | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/evidence-channel-clauses` | `a03d88d` | 外部工作树 | Route approved document and module evidence to the correct gates | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/evolution-archive-verification` | `ec876fd` | 外部工作树 | Inspect planned evolution archive metadata without accepting history | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/evolution-start-intent` | `e10ba54` | 外部工作树 | Fence project work while evolution starts are unverified | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/execution-foundation` | `05cd2a0` | 无 | docs: record independent acceptance of execution foundation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/execution-panel` | `5d2cb59` | 外部工作树 | fix: scope pending execution actions to their current context | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/execution-project-checkpoint` | `300767f` | 无 | fix: revoke stale permissions across execution list batches | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/execution-provider` | `9fac12b` | 无 | feat: add bounded cancellable coding model adapter | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/execution-sandbox` | `a362992` | 无 | Preserve module paths for restricted ESM validation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/explicit-reference-header` | `9bbfc12` | 外部工作树 | Trace unreferenced sort listeners to a writable renderer initializer | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f05-f06-f07-f10-evidence` | `fa847ef` | 外部工作树 | fix: preserve approved engineering policy when retrying duplicate output | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f08-automatic-recovery` | `7b5c3da` | 外部工作树 | fix: observe planning cancellation before dispatch persistence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f08-evolution-observation` | `f6dacdf` | 外部工作树 | fix: surface interrupted evolution development after restart | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f08-reserved-worker-recovery` | `79663ac` | 外部工作树 | fix: settle undispatched Worker reservations after restart | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f09-price-890df01` | `9b85200` | 外部工作树 | fix: retain the unpriced development estimate message | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/f09-workflow-usage` | `03d1fa6` | 无 | feat: report frozen model usage by automatic delivery stage | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/final-delivery-loops` | `7bb7dd6` | 外部工作树 | Expose staged verification actions in the workbench | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/final-evidence` | `02bfcdc` | 外部工作树 | Validate renewed repair definition fields at the HTTP boundary | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/fix-pr-7-delivery-command` | `50d4892` | 外部工作树 | Verify delivery command clipboard and document manifest API | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/fix-pr-8-question-labels` | `8407e9d` | 外部工作树 | Keep clarification choices outside answer labels | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/fixed-platform-defaults` | `8afc313` | 外部工作树 | feat: fix the platform defaults and add guarded project deletion | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/formal-runtime-recheck` | `b9fead8` | 外部工作树 | fix: budget validated web responses separately from runtime logs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/fresh-auto-after-terminal-checklist` | `b619bb9` | 外部工作树 | Admit fresh automatic runs after a settled checklist rejection | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/full-completion-20261122` | `48ac170` | 外部工作树 | docs: record final native verification and business handoff | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/full-goal-browser` | `171aaa6` | 外部工作树 | docs: record visual editing verification and restart limit | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/full-goal-native-models` | `171aaa6` | 外部工作树 | docs: record visual editing verification and restart limit | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/generic-verification-contract` | `af514a5` | 无 | fix: reject coerced verification values and revoked final approval | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/historical-worker-delivery` | `0674853` | 外部工作树 | Model completed Review evidence in retry fixture | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/homepage-workflow` | `2b22924` | 外部工作树 | feat: put the project workflow on the homepage | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/http-input-range-proof` | `e8ccfc2` | 外部工作树 | Match source-approved HTTP integer boundary evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/independent-tests` | `05826b5` | 无 | feat: independently test immutable candidate snapshots | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/keep-interrupted-call-usage` | `e710efc` | 外部工作树 | Keep approvals for the unchanged verification policy across local recovery | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/legacy-evolution-start` | `76cbd49` | 外部工作树 | Fence legacy evolution starts without execution evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/legacy-fixture-stabilization` | `4df6c8d` | 外部工作树 | fix: coordinate project decisions before publishing planning approvals | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/lightweight-acceptance` | `45f3e71` | 外部工作树 | Run lightweight acceptance on independent HTTP and Edge groups | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/lightweight-candidate` | `d902067` | 外部工作树 | Freeze and self-check protected lightweight candidates | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/lightweight-delivery-mvp` | `e0631ba` | 外部工作树 | Add bounded lightweight development and delivery CLI | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/lightweight-mvp-report` | `a8f6f41` | 外部工作树 | docs: establish lightweight delivery acceptance baseline | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/metric-display-contract` | `4f2bae3` | 外部工作树 | Specify rendered metric formats before composing acceptance checks | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/model-credential-guard` | `914e0de` | 无 | fix: detect credential escapes without relying on quote alignment | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/model-response-evidence` | `479c7a8` | 无 | fix: constrain model finish receipts and reject abnormal finishes | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/module-aware-engineering-policy-compat` | `06c32a7` | 外部工作树 | Preserve exact historical module-aware engineering policies | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/node-dom-test-diagnosis` | `a61b2eb` | 外部工作树 | Bind upstream repair advice to the last completed integration review | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/owned-repair-integration` | `8663d36` | 外部工作树 | docs: define complete historical repair obligations | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/paid-evolution-close` | `48ac170` | 外部工作树 | docs: record final native verification and business handoff | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/planning-approval-ui` | `4335ad8` | 无 | fix: allow returning from plan review to specification revision | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/planning-approvals` | `f868232` | 无 | feat: gate planning on versioned spec and plan approvals | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/platform-completion` | `56e99c6` | 无 | fix: select a compatible Node runtime before starting Taskflow | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/project-code-tools` | `371a9d3` | 无 | feat: add bounded multi-file project proposal tools | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/prs-6-8-local-candidate` | `18434e1` | 无 | Integrate workbench PRs while retaining specification decisions | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/prs-6-8-remote-candidate` | `87de2d1` | 外部工作树 | Merge branch 'codex/fix-pr-8-question-labels' into codex/prs-6-8-remote-candidat | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/r12-reservation-review` | `4d1bfe1` | 外部工作树 | Port reviewed full-history Review policy to reservation runtime | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/rebuild-delivery` | `29861e2` | 外部工作树 | Record delivery and independent revalidation on the default Workbench | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/repair-final-current-fix` | `408064b` | 外部工作树 | fix: pin repair history after final asynchronous guards | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/replay-authority-9bbfc12` | `8d2b33c` | 外部工作树 | Authorize verified same-plan ancestor source for exact replay | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/replay-provenance` | `601051d` | 外部工作树 | Audit replayed sources across job directories in one private store | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/requirement-change-contract` | `7645639` | 无 | fix: preserve planning identities and bind change policy implementation | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/requirement-clarification` | `dd7c75e` | 外部工作树 | fix: guide vague requirements through saved clarification and regeneration | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/reservations-review-history-host` | `74b1161` | 无 | Preserve larger complete planned Review histories | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/retain-accepted-prefix` | `59e33e4` | 外部工作树 | Reuse signed completed serial dependencies on exact development retries | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/retain-review-history` | `1f9849f` | 外部工作树 | Preserve larger complete planned Review histories | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/reuse-verified-review-prefix` | `40bf225` | 外部工作树 | Reuse signed task reviews across the verified policy upgrade | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/review-adapter` | `5c19daa` | 无 | feat: add bounded versioned review model adapter | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/review-cap-case` | `0147583` | 无 | Validate renewed repair definition fields at the HTTP boundary | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/review-noop` | `2b66e0f` | 外部工作树 | Reject exact failed Review sources before repeating acceptance | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/review-policy-renewal` | `0147583` | 外部工作树 | Validate renewed repair definition fields at the HTTP boundary | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/review-source-lines` | `bef5d66` | 无 | feat: send numbered source snapshots to project review | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/runner-verified` | `1ee0b5a` | 外部工作树 | Verify historical checklist identity across runner policy changes | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/runtime-response-budget` | `1e52ebc` | 无 | fix: budget validated web responses separately from runtime logs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/source-change-integration` | `f17671f` | 外部工作树 | fix: reconcile source applications from current reads | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/source-change-service` | `fe53fee` | 无 | Add checkpointed pending source change publication service | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/source-changes-panel` | `63b9f33` | 外部工作树 | fix: reconcile source applications from current reads | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/source-path-verification` | `af093b3` | 外部工作树 | fix(execution): normalize verified source path spelling | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-archive-browser-check` | `29f8592` | 外部工作树 | Run the approved browser suite against the exact packaged launcher | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-archive-proof` | `00e564a` | 外部工作树 | Bind delivery runtime evidence to exact archive | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-checklist-aggregate` | `22d10eb` | 外部工作树 | Compile source-anchored additive checklist repairs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-checklist-model-amendments` | `3b42b4b` | 外部工作树 | Propose source-bound append-only stage checklist amendments | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-checklist-recovery` | `17e65ca` | 外部工作树 | Reuse passed roles when retrying the same review artifact | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-checklist-shared-anchor` | `8388121` | 外部工作树 | Require checklist quotes to anchor every selected requirement | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-meeting-native-recovery` | `244a107` | 外部工作树 | Bound native Codex meeting dispatch and preserve terminal receipts | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-settled-checklist-admission` | `a347209` | 外部工作树 | Recognize settled checklist repair failures at automatic admission | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-stack-delegation` | `c276a7c` | 外部工作树 | Keep delegated stack choice out of runtime acceptance | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/spec-stage-evidence-index` | `88ba3ea` | 外部工作树 | Index delivery checks against exact source and runtime evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/specification-checklist-dependency-evidence` | `9755f50` | 外部工作树 | Recheck stage reviews that confuse dependency and requirement IDs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/specification-complete-observable-evidence` | `3c9d33e` | 外部工作树 | Use complete peer acceptance in specification proposal review | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/specification-failure-guidance` | `05bead9` | 外部工作树 | fix: explain specification failures and recover saved responses without model ca | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/specification-model-boundaries` | `6145675` | 无 | Bound specification model transport and guard credential responses | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/specification-usage` | `91d49d3` | 外部工作树 | feat: track private specification receipts and run budgets | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/strict-verification-wire` | `b59182c` | 外部工作树 | Give strict staged browser requests exact observable goals | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/systematic-workflow-audit` | `cad57ac` | 外部工作树 | Record three new live minimum deliveries on the owned Edge pin | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/task-owner-prefix-coverage` | `76e921d` | 外部工作树 | Prove inherited browser results in their owning task first | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/taskflow-audit-native-e2e` | `2899b05` | 外部工作树 | Exercise unattended native automatic delivery | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/taskflow-exact-browser-proof` | `13124a2` | 外部工作树 | Require same-task browser transition and persistence proofs | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/transactional-task-store` | `28c2a34` | 无 | feat: add transactional versioned task scheduling store | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-large-plan-closure` | `f435b42` | 外部工作树 | Focus large HTTP drafts on bounded requirement subsets | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-model` | `2871e24` | 无 | test: cover verification model credential framing with guard v2 | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-output-capacity` | `5328e88` | 无 | Allow bounded verification output for large plans | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-planning-integration` | `fd48003` | 无 | merge: include the pause handoff in the saved candidate | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-planning-service` | `ef12548` | 无 | Latch receipt violations and validate source generations | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-plans-panel` | `d51d6ea` | 外部工作树 | feat(ui): add structural verification proposal review panel | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-product-acceptance` | `558ce6c` | 外部工作树 | Test verification planning through real workbench HTTP and Edge | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verification-stage-workbench` | `69ea37b` | 外部工作树 | Expose staged verification actions in the workbench | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/verified-closure` | `a021799` | 外部工作树 | Focus large HTTP drafts on bounded requirement subsets | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/visual-task-changes` | `171aaa6` | 无 | docs: record visual editing verification and restart limit | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-acceptance-profile` | `66728d6` | 无 | fix: verify SQLite object kinds and cancel observers after admission | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-admission-clock` | `af5ee2c` | 无 | test: control the recheck admission deadline at inspector entry | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-browser-validation` | `79f4d61` | 无 | fix: require normal browser runtime shutdown evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-candidate-recheck` | `254be25` | 无 | feat: recheck frozen model web candidates without recoding | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-delivery-verification` | `5522f43` | 无 | fix: preserve archive BOM bytes and bound preparation deadlines | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-execution-integration` | `2365067` | 外部工作树 | test: bound native test concurrency and retain uncertain cleanup evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-execution-service` | `dc4c5ac` | 无 | fix: retain sanitized check expectations and observations | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-owned-recheck-integration` | `a18f2f9` | 外部工作树 | docs: describe bounded specification model contract | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-owned-recheck-service` | `322ac68` | 无 | fix: bound recheck admission and retain canonical blocking findings | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-owned-repair-service` | `ef1d153` | 外部工作树 | fix(execution): retain all known source repair obligations | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-project-delivery` | `5ae8e54` | 无 | fix: scan credential literals across all common quote forms | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-project-executor` | `a84d8bd` | 无 | fix: require normal browser runtime shutdown evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-recheck-context` | `c16e259` | 无 | feat: recheck owned web candidates with exact planning context | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-repair-seed` | `f6684e3` | 无 | feat: seed web repairs from admitted source and blocking issues | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/web-runtime` | `43c339e` | 无 | fix: honor cancellation at web runtime startup boundary | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/windows-controlled-git-long-paths` | `76cbd49` | 外部工作树 | Fence legacy evolution starts without execution evidence | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/worker-owned-repair` | `8307422` | 外部工作树 | feat: recover same-version source repairs in a persistent Worker | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/workflow-architecture-v2` | `c00af98` | 外部工作树 | Validate route outcomes and recover the original engineering checkpoint | 已归档提交号并清理本地分支（保留外部目录） |
| `codex/workspace-ui` | `62200b9` | 无 | feat(sandbox): port macOS Seatbelt isolation from PR #12 to modular lib/runtime | 已归档提交号并清理本地分支（保留外部目录） |
| `docs/a-integration-plan` | `8beb66c` | 无 | docs(team): add sandwich integration plan and initial integration log (Role A) | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-coder-refactor-and-selfcheck` | `b48bcfb` | 无 | refactor(coder,workflow): split coder/workflow-engine <=150-line functions and f | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-contracts-and-frontend-split` | `1c2499f` | 无 | refactor(contracts,studio): align shared contracts and split TaskDagView & studi | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-delivery-refactor` | `dce6883` | 无 | refactor(delivery): extract DeliveryContext and pipeline node handlers (A1) | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-fix-sqlite-ebusy` | `eee668c` | 无 | fix(delivery): drain in-flight persist writes on shutdown to prevent SQLite EBUS | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-split-delivery-service` | `ef2550e` | 无 | refactor(delivery): split delivery/service.mjs into modular <=400-line handlers  | 已合入 main（PR #31）并清理本地分支 |
| `feat/a-workflow-driven-delivery` | `8982971` | 无 | feat(workflow): drive greenfield and brownfield via shared topological DAG sched | 已合入 main（PR #31）并清理本地分支 |
| `main` | `d752709` | 外部工作树 | fix(a1-a7): resolve B review findings for lint, A2 cross-phase validation, A7 ra | 保留（主分支） |
