import { repeatedCounterSteps } from './verification-draft.js';

const HASH = /^[a-f0-9]{64}$/u;
const STATUSES = { generating: '正在生成提案', cancel_requested: '已请求停止，等待确认', draft: '待审阅定义', rejected: '已驳回定义', approved: '已认可定义（尚未运行）', superseded: '历史定义已被替代', cancelled: '已确认取消', timed_out: '生成超时', stale: '规划版本已失效', failed: '提案生成失败', reconciliation_required: '停止或回执状态待核对' };
const STAGE_LABELS = {
  http: { call: '生成接口清单', working: '正在生成接口清单' },
  'http-supplement': { call: '补齐接口清单', working: '正在补齐接口清单' },
  browser: { call: '继续生成浏览器清单', working: '正在生成浏览器清单' },
};
const isHttpStage = row => row?.generationStage === 'http' || row?.generationStage === 'http-supplement';
const REPAIR_ROLE = 'verification_repair';
const isRepairAttempt = row => row?.origin === 'model' && row.agentRole === REPAIR_ROLE;
const REPAIR_STATUSES = { generating: '正在修复清单', draft: '修复稿已保存，待审阅', approved: '修复稿已认可（尚未运行）', failed: '清单修复未完成', timed_out: '清单修复超时' };
function proposalStatus(row) {
  if (isRepairAttempt(row)) return (row.status === 'draft' && isHttpStage(row) ? '接口清单修复稿已保存' : REPAIR_STATUSES[row.status]) ?? STATUSES[row.status];
  return (row.status === 'generating' && STAGE_LABELS[row.generationStage]?.working)
    || (row.status === 'draft' && isHttpStage(row) && '接口清单阶段已完成') || STATUSES[row.status];
}
const STAGE_NAMES = { http: '接口验收清单', 'http-supplement': '接口验收清单补充', browser: '浏览器验收清单' };
const PROPOSAL_ERRORS = {
  invalid_model_response: '测试模型返回的清单未通过格式或结构校验。', invalid_proposal: '测试模型返回的清单未通过结构或覆盖校验。',
  model_timeout: '生成清单超过模型请求时限。', http_error: '模型服务返回 HTTP 错误。',
  transport_error: '测试模型请求的网络连接失败。', response_error: '模型服务返回错误响应。',
  response_too_large: '模型返回的清单超过平台的响应大小限制。', abnormal_finish: '模型未正常结束清单生成。',
  credential_response: '模型返回的内容含有不允许出现在测试清单中的凭据字段。', receipt_failed: '平台未能完整保存模型回执。',
  not_configured: '测试 Agent 的模型服务尚未配置。', invalid_input: '当前输入未满足清单生成条件。',
  stale_planning: '生成期间规划版本发生变化。',
};
const RECONCILIATION_NOTE = '先前请求或回执状态待核对，模型用量可能未知。确认前暂停重试。';

const STYLE = `
.verification-plans {
  --vp-ink: var(--tf-ink, #111318);
  --vp-muted: var(--tf-muted, #5e6472);
  --vp-line: var(--tf-line, #e5e7ec);
  --vp-accent: var(--tf-accent, #14171f);
  --vp-accent-hover: var(--tf-accent-hover, #272c38);
  --vp-wash: var(--tf-accent-soft, #f2f3f7);
  --vp-focus: var(--tf-indigo, #4f46e5);
  --vp-bg: var(--tf-rail, #fafafa);
  min-width: 0;
  max-width: 100%;
  overflow-x: clip;
  color: var(--vp-ink);
  font: 13px/1.55 var(--display-type, "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif);
}
.verification-plans * { box-sizing: border-box; min-width: 0; }
.verification-plans [hidden] { display: none !important; }
.verification-plans :focus-visible { outline: 2px solid var(--vp-focus); outline-offset: 2px; }
.verification-plans :is(h2,h3,h4,h5,p,ol) { margin: 0; }
.verification-plans :is(p,summary,h3,strong) { overflow-wrap: anywhere; }
.verification-plans h2 { font-size: 16px; font-weight: 660; letter-spacing: -.015em; }
.verification-plans h3 { font-size: 17px; font-weight: 660; letter-spacing: -.015em; }
.verification-plans h4 { font-size: 14px; font-weight: 650; }
.verification-plans h5 { font-size: 12px; font-weight: 650; }

.verification-plans :where(button,select,textarea,.vp-import > summary) {
  min-height: 36px;
  padding: 6px 11px;
  border: 1px solid var(--vp-line);
  border-radius: 7px;
  background: #fff;
  color: var(--vp-ink);
  font: inherit;
  font-size: 12.5px;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.verification-plans :is(button,summary) { cursor: pointer; }
.verification-plans :is(button, .vp-import > summary):not(:disabled):hover {
  border-color: #d2d6e0;
  background: var(--vp-wash);
}
.verification-plans button:disabled { opacity: .48; cursor: not-allowed; }
.verification-plans button.vp-primary {
  color: #fff;
  border-color: var(--vp-accent);
  background: var(--vp-accent);
  font-weight: 560;
}
.verification-plans button.vp-primary:not(:disabled):hover {
  border-color: var(--vp-accent-hover);
  background: var(--vp-accent-hover);
}
.verification-plans :is(select,textarea) { width: 100%; max-width: 100%; }
.verification-plans select {
  height: 36px;
  padding: 0 28px 0 10px;
  line-height: 34px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.verification-plans textarea { display: block; min-height: 75px; resize: vertical; }
.verification-plans .vp-json { min-height: 310px; font: 12px/1.68 var(--mono-type, Consolas, monospace); }
.verification-plans label { display: grid; gap: 4px; font-weight: 580; }
.verification-plans textarea { font-weight: 400; }

.verification-plans .vp-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding: 6px 0 12px;
  border-bottom: 1px solid var(--vp-line);
}
.verification-plans .vp-toolbar h2 { flex: none; margin-inline-end: 4px; }
.verification-plans .vp-toolbar > button { flex: none; white-space: nowrap; }
.verification-plans .vp-record-select {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 260px;
  min-width: 0;
  max-width: 100%;
}
.verification-plans .vp-record-select > span { flex: none; white-space: nowrap; color: var(--vp-muted); font-size: 12px; }
.verification-plans .vp-record-select select { flex: 1 1 auto; min-width: 0; }
.verification-plans .vp-import { max-width: 100%; }
.verification-plans .vp-import[open] { flex: 1 0 100%; }
.verification-plans .vp-import > summary {
  display: inline-flex;
  align-items: center;
  width: fit-content;
  max-width: 100%;
  list-style-position: inside;
  color: var(--vp-ink);
  font-weight: 560;
  white-space: nowrap;
}
.verification-plans .vp-import-fields {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  align-items: start;
  gap: 8px 11px;
  margin-top: 8px;
  padding: 12px;
  border: 1px solid var(--vp-line);
  border-radius: 8px;
  background: var(--vp-bg);
}
.verification-plans .vp-import-fields p { grid-column: 1 / -1; color: var(--vp-muted); }
.verification-plans .vp-import-fields button { grid-column: 1 / -1; justify-self: start; }
.verification-plans .vp-import-fields .vp-json { min-height: 148px; }

.verification-plans .vp-workstate { margin: 9px 0 6px; color: var(--vp-muted); font-size: 12.5px; }
.verification-plans .vp-note {
  margin: 8px 0;
  padding: 9px 12px;
  border-inline-start: 3px solid #94a3b8;
  border-radius: 0 7px 7px 0;
  background: #f8f8fa;
  color: var(--vp-ink);
  font-size: 12.5px;
}
.verification-plans .vp-error {
  display: grid;
  gap: 8px;
  justify-items: start;
  border-inline-start-color: #b4233c;
  color: #9f1d35;
  background: #fff1f2;
}
.verification-plans .vp-error ul { margin: 0; padding-inline-start: 18px; }
.verification-plans .vp-authorization {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 9px 12px;
  border: 1px solid var(--vp-line);
  border-radius: 8px;
  background: var(--vp-bg);
}
.verification-plans .vp-budget { flex: 1 1 240px; color: var(--vp-muted); font-size: 12px; }
.verification-plans .vp-consent { display: flex; flex: 1 1 220px; align-items: start; gap: 6px; font-size: 12px; }
.verification-plans .vp-consent input { flex: none; margin: 2px 0 0; accent-color: var(--vp-focus); }

.verification-plans .vp-detail {
  margin-top: 12px;
  border: 1px solid var(--vp-line);
  border-radius: 10px;
  overflow: hidden;
  background: #fff;
}
.verification-plans .vp-record-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: baseline;
  gap: 4px 12px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--vp-line);
}
.verification-plans .vp-record-head > p:first-of-type { color: var(--vp-muted); font-size: 12px; text-align: end; }
.verification-plans .vp-record-status { grid-column: 1 / -1; color: var(--vp-muted); font-size: 12px; }
.verification-plans .vp-record-status:is([data-status="failed"],[data-status="timed_out"]) { color: #b4233c; }
.verification-plans .vp-record-status[data-status="reconciliation_required"] { color: #9a580a; }
.verification-plans .vp-failure { display: grid; gap: 5px; }
.verification-plans .vp-failure[data-status="reconciliation_required"] { border-color: #b48742; color: #704609; background: #fff7e6; }
.verification-plans .vp-failure-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.verification-plans .vp-detail > .vp-error { margin: 12px 14px 0; }
.verification-plans .vp-detail-grid { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(220px, 1fr); align-items: start; }
.verification-plans .vp-document { padding: 12px 14px; }
.verification-plans .vp-document-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.verification-plans .vp-document-head button { min-height: 32px; padding-block: 4px; color: var(--vp-ink); }
.verification-plans .vp-editor { display: grid; gap: 8px; }
.verification-plans .vp-editor > p { color: var(--vp-muted); font-size: 12px; }
.verification-plans .vp-decisions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--vp-line); }
.verification-plans .vp-decisions button { text-align: left; }
.verification-plans .vp-check-context { padding: 12px 14px; border-inline-start: 1px solid var(--vp-line); background: #fafafa; }
.verification-plans :is(.vp-coverage,.vp-record-facts) { margin: 6px 0; color: var(--vp-muted); font-size: 12px; }
.verification-plans .vp-check-group { border-top: 1px solid var(--vp-line); }
.verification-plans .vp-check-group h5 { padding-block: 6px 3px; }
.verification-plans .vp-check-group ol { max-height: 168px; padding: 0; overflow: auto; list-style: none; overscroll-behavior: contain; }
.verification-plans .vp-check-group li {
  display: grid;
  grid-template-columns: minmax(0, .85fr) minmax(0, 1.15fr);
  gap: 5px;
  padding: 4px 0;
  color: var(--vp-muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.verification-plans .vp-check-group li + li { border-top: 1px solid #eceef2; }
.verification-plans .vp-check-context details { margin-top: 6px; border-top: 1px solid var(--vp-line); }
.verification-plans .vp-check-context summary { padding-block: 6px; font-weight: 600; }
.verification-plans pre { max-height: 280px; margin: 4px 0; padding: 8px 10px; border-radius: 6px; background: #f3f4f6; white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; font: 11px/1.6 var(--mono-type, Consolas, monospace); }

@media (max-width: 960px) {
  .verification-plans .vp-detail-grid { grid-template-columns: minmax(0, 1fr); }
  .verification-plans .vp-check-context { border-inline-start: 0; border-top: 1px solid var(--vp-line); }
}
@media (max-width: 700px) {
  .verification-plans .vp-record-select { flex-basis: 100%; }
  .verification-plans :is(.vp-import-fields,.vp-record-head) { grid-template-columns: minmax(0, 1fr); }
  .verification-plans .vp-record-head > p:first-of-type { text-align: start; }
  .verification-plans .vp-json { min-height: 220px; }
}
`;
const text = value => value == null ? '未知' : String(value);
const count = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '未知';
const pretty = value => JSON.stringify(value, null, 2) ?? '';
const contextValue = value => Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision', 'planningStatus'].map(key => [key, typeof value?.[key] === 'string' ? value[key] : '']));
const contextKey = value => JSON.stringify(value);
const bindingKey = value => JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const sessionKey = value => `taskflow.verificationPlans.${JSON.stringify([value.projectId, value.runId, value.specRevision, value.planRevision])}`;
const httpStepOverflow = detail => Number.isSafeInteger(detail?.httpSteps) && Number.isSafeInteger(detail?.maxHttpSteps) && detail.httpSteps > detail.maxHttpSteps
  ? `这份草案有 ${detail.httpSteps} 个接口步骤，上限是 ${detail.maxHttpSteps} 个。` : '';

/** HTTP test definitions only. Server facts never become software acceptance in this component. */
export function createVerificationPlans({ api, getContext, onError = () => {}, onUpdate = () => {}, onApproved = () => {}, failureRecovery = false,
  canEdit = () => true, autoRepairOnPropose = false, automated = () => false, getAutomaticRetry = () => null, onAutomaticRetry = () => {} }) {
  if (typeof api !== 'function' || typeof getContext !== 'function') throw new TypeError('测试提案面板需要api和运行上下文。');
  let root, refs, mounted = false, destroyed = false, timer, epoch = 0, readId = 0, action = null, pending = null;
  let context = contextValue(null), key = '', data = null, fresh = false, loading = false, error = '', errorKind = '', notice = '', consentKey = '';
  let saved = { selectedId: '', loadedKey: '', drafts: {}, importJSON: '', importFeedback: '' }, draft = null;
  let diagnosticKey = '', diagnosticRead = 0, diagnosis = null, openingDraft = false;
  let automaticRepairId = '';
  const sessions = new Map();
  const loginRecoveries = new Map();
  const node = (tag, value, className) => { const element = document.createElement(tag); if (value != null) element.textContent = value; if (className) element.className = className; return element; };
  function button(label, handler, primary = false) { const element = node('button', label, primary ? 'vp-primary' : ''); element.type = 'button'; element.addEventListener('click', handler); return element; }
  function field(label, control) { const wrapper = node('label'); control.setAttribute('aria-label', label); wrapper.append(node('span', label), control); return wrapper; }
  const rows = () => Array.isArray(data?.proposals) ? data.proposals : [];
  const selected = () => rows().find(row => row.id === saved.selectedId);
  const base = () => `/api/projects/${encodeURIComponent(context.projectId)}/runs/${encodeURIComponent(context.runId)}/verification-plans`;
  const repairPath = row => `${base()}/${encodeURIComponent(row.id)}/repair-draft`;
  const hasStagedDiagnosis = row => failureRecovery && row?.status === 'failed' && row.origin === 'model' && row.generationStage && row.receiptState === 'saved'
    && (['invalid_proposal', 'invalid_model_response', 'abnormal_finish'].includes(row.errorCode)
      || row.generationStage === 'browser' && row.errorCode === 'dependency_verification_coverage_required');
  const hasRecovery = row => failureRecovery && row?.status === 'failed' && row.origin === 'model' && !row.generationStage && row.receiptState === 'saved'
    && row.finishReason === 'stop' && ['invalid_proposal', 'invalid_model_response'].includes(row.errorCode);
  const counterDraft = row => failureRecovery && row?.status === 'draft' && repeatedCounterSteps(row.proposal).length > 0;
  const diagnosticIdentity = row => hasRecovery(row) || hasStagedDiagnosis(row) ? JSON.stringify([row.id, 'receipt', row.receipt?.sha256])
    : counterDraft(row) ? JSON.stringify([row.id, 'counter', row.revision]) : '';
  const diagnosticFor = row => diagnosticKey === diagnosticIdentity(row) ? diagnosis : null;
  const counterReviewPending = row => counterDraft(row) && (!diagnosticFor(row) || !!diagnosticFor(row).suggestedRepair);
  const repairKey = row => JSON.stringify([row.id, 'repair']);
  const isCurrent = token => !destroyed && token.epoch === epoch && token.key === key && contextKey(contextValue(getContext())) === key;
  const confirmed = () => context.planningStatus === 'confirmed' && HASH.test(context.specRevision) && HASH.test(context.planRevision);
  const scope = row => row && row.projectId === context.projectId && row.runId === context.runId && row.coverage === 'structural_only' && row.executed === false;
  function currentRow(row) {
    const binding = row?.binding;
    return scope(row) && row.current === true && confirmed() && HASH.test(row.revision || '') && HASH.test(row.manifestHash || '') && HASH.test(row.policyHash || '')
      && binding?.projectId === context.projectId && binding?.runId === context.runId && binding.specRevision === context.specRevision && binding.planRevision === context.planRevision
      && ['sourceRevision', 'engineeringHash', 'contextHash', 'policyHash'].every(name => HASH.test(binding[name] || '')) && binding.policyHash === row.policyHash
      && Number.isSafeInteger(binding.sourceGeneration) && binding.sourceGeneration >= 0 && row.proposal?.version === 1;
  }
  const boundRows = () => rows().filter(row => scope(row) && row.binding?.specRevision === context.specRevision && row.binding?.planRevision === context.planRevision);
  const currentRows = () => boundRows().filter(row => row.current === true);
  const inProgress = row => ['generating', 'cancel_requested'].includes(row?.status);
  const workingAttempt = () => boundRows().findLast(inProgress);
  function repairOrigin(row) {
    if (!isRepairAttempt(row)) return '';
    const source = rows().find(item => item.id === row.repairOf && item.binding?.specRevision === row.binding?.specRevision
      && item.binding?.planRevision === row.binding?.planRevision);
    return `来源：清单修复 Agent${source ? ` · 依据第 ${source.attempt} 次失败提案 ${source.id}` : row.repairOf ? ` · 依据失败提案 ${row.repairOf}` : ''}`;
  }
  const failed = row => ['failed', 'timed_out', 'reconciliation_required'].includes(row?.status);
  const jointDraft = () => currentRows().findLast(row => currentRow(row) && row.status === 'draft' && row.proposal?.browser?.steps?.length && row.actions?.canApprove === true && !counterReviewPending(row));
  function failureReason(row) {
    if (row?.status === 'reconciliation_required') return row.errorCode === 'model_timeout'
      ? '上一次清单请求已超时，回执待核对，模型用量可能未知。' : RECONCILIATION_NOTE;
    if (row?.errorCode === 'not_configured' && isRepairAttempt(row)) return '清单修复使用的模型服务尚未配置。';
    return diagnosticFor(row)?.message || PROPOSAL_ERRORS[row?.errorCode] || row?.error || '本次生成尚未形成可审阅的验收清单。';
  }
  function workflowProgress() {
    if (contextKey(contextValue(getContext())) !== key) return { state: 'waiting', text: '正在读取清单' };
    if (action?.kind === 'recover-login' || shouldRecoverLogin()) return { state: 'working', text: '正在补上测试账号的登录步骤' };
    if (!fresh) return { state: 'waiting', text: error ? '状态待核对' : '正在读取清单' };
    const current = currentRows();
    const joint = current.findLast(row => currentRow(row) && row.status === 'approved' && row.approved && row.proposal?.browser?.steps?.length);
    if (joint) return { state: 'done', text: '清单已确认', detail: `HTTP ${joint.proposal.steps?.length ?? 0} 步 · 浏览器 ${joint.proposal.browser.steps.length} 步` };
    const bound = boundRows(), working = workingAttempt();
    if (working) return { state: 'working', text: proposalStatus(working) };
    const latest = current.at(-1) ?? bound.findLast(row => row.status === 'reconciliation_required');
    if (jointDraft() || latest?.status === 'draft' && latest.proposal?.browser?.steps?.length) return { state: 'waiting', text: isRepairAttempt(latest) ? '修复稿待确认' : '待确认清单' };
    if (failed(latest)) return { state: 'failed', text: latest.status === 'reconciliation_required' ? '清单状态待核对' : isRepairAttempt(latest) ? proposalStatus(latest) : '清单准备未完成',
      detail: failureReason(latest), hasDiagnostic: Boolean(diagnosticFor(latest)?.message) };
    const next = STAGE_LABELS[latest?.nextGenerationStage];
    if (latest?.status === 'draft' && isHttpStage(latest) && next) return { state: 'waiting', text: proposalStatus(latest), detail: next.call };
    if (latest?.proposal && !latest.proposal.browser) return { state: 'waiting', text: '缺少浏览器清单' };
    if (bound.length && !current.length && !data.capabilities?.canPropose && !data.capabilities?.canImportDefinition) {
      return { state: 'waiting', blocked: true, text: '正在核对当前进度' };
    }
    return { state: 'waiting', text: '待准备清单' };
  }
  const modelQuote = () => data?.capabilities?.continuation ?? data?.capabilities;
  function validCost() {
    const cap = modelQuote(), budget = cap?.budget;
    return !automated() && fresh && !shouldRecoverLogin() && action?.kind !== 'recover-login' && pending?.kind !== 'recover-login'
      && data?.coverage === 'structural_only' && confirmed() && cap?.canPropose === true && HASH.test(cap.contractRevision || '')
      && typeof cap.model === 'string' && !!cap.model.trim() && cap.model.length <= 200
      && Number.isInteger(budget?.timeoutMs) && budget.timeoutMs >= 1 && budget.timeoutMs <= 600_000;
  }
  const canImport = () => !automated() && canEdit() && fresh && confirmed() && data?.coverage === 'structural_only' && data.capabilities?.canImportDefinition === true && HASH.test(data.capabilities.contractRevision || '');
  function automaticRetryFor(row) {
    const retry = getAutomaticRetry();
    if (!row || !['generate', 'saved', 'compile', 'replace_interrupted'].includes(retry?.mode) || !fresh || !confirmed() || !canEdit() || automated()
      || retry.projectId !== context.projectId || retry.runId !== context.runId || retry.planRevision !== context.planRevision
      || row.binding?.specRevision !== context.specRevision || row.binding?.planRevision !== context.planRevision) return null;
    if (row.status === 'reconciliation_required') return retry.mode === 'replace_interrupted' && row.id === retry.proposalId ? retry : null;
    if (retry.mode === 'replace_interrupted') return null;
    if (row.id === retry.proposalId && row.current && (failed(row) || row.status === 'draft')) return retry;
    if (retry.mode === 'saved' && currentRow(row) && row.proposal?.browser?.steps?.length && (row.approved || row.actions?.canApprove)) return retry;
    return null;
  }
  function shouldRecoverLogin() {
    return !action && !pending && !openingDraft && canImport() && data.capabilities.canRecoverLogin === true
      && !loginRecoveries.has(sessionKey(context)) && !draft?.touched && !saved.importJSON.trim() && !saved.importFeedback.trim()
      && !boundRows().some(inProgress) && !currentRows().some(row => ['draft', 'approved', 'reconciliation_required'].includes(row.status));
  }
  const savesDefinition = kind => ['import', 'repair', 'quickRepair', 'recover-login'].includes(kind);
  const creates = kind => kind === 'propose' || savesDefinition(kind);
  function report(failure, kind = 'action') { error = failure instanceof Error ? failure.message : String(failure); errorKind = kind; try { Promise.resolve(onError(failure instanceof Error ? failure : new Error(error))).catch(() => {}); } catch { /* Parent notices cannot alter approval. */ } }
  function persist() {
    if (!context.projectId || !context.runId) return;
    let value = JSON.stringify(saved);
    for (const name of Object.keys(saved.drafts)) { if (value.length <= 1024 * 1024) break; if (name !== saved.loadedKey) { delete saved.drafts[name]; value = JSON.stringify(saved); } }
    sessions.set(sessionKey(context), saved); try { sessionStorage.setItem(sessionKey(context), value); } catch { /* In-memory edits still remain. */ }
  }
  function restore() {
    if (sessions.has(sessionKey(context))) return sessions.get(sessionKey(context));
    try {
      const value = sessionStorage.getItem(sessionKey(context)); if (!value || value.length > 1024 * 1024) throw new Error(); const parsed = JSON.parse(value);
      if (typeof parsed?.selectedId !== 'string' || typeof parsed.loadedKey !== 'string' || !parsed.drafts || typeof parsed.drafts !== 'object' || Array.isArray(parsed.drafts)) throw new Error();
      const restored = { selectedId: parsed.selectedId, loadedKey: parsed.loadedKey, drafts: {}, importJSON: typeof parsed.importJSON === 'string' && parsed.importJSON.length <= 262144 ? parsed.importJSON : '', importFeedback: typeof parsed.importFeedback === 'string' && parsed.importFeedback.length <= 5000 ? parsed.importFeedback : '' };
      for (const [id, item] of Object.entries(parsed.drafts).slice(-12)) if ((HASH.test(item?.revision || '') || item?.repair === true && item.revision === null) && typeof item.json === 'string' && item.json.length <= 262144 && typeof item.feedback === 'string' && item.feedback.length <= 5000) restored.drafts[id] = { revision: item.revision, json: item.json, feedback: item.feedback, touched: item.touched === true, edits: 0, ...(item.repair === true ? { repair: true } : {}) };
      return restored;
    } catch { return { selectedId: '', loadedKey: '', drafts: {}, importJSON: '', importFeedback: '' }; }
  }
  function syncContext() {
    const next = contextValue(getContext()), nextKey = contextKey(next); if (key === nextKey) return false;
    persist(); context = next; key = nextKey; epoch++; readId++; data = null; fresh = false; action = null; pending = null; loading = false; error = ''; notice = ''; consentKey = '';
    diagnosticKey = ''; diagnosis = null; openingDraft = false; automaticRepairId = '';
    saved = restore(); draft = saved.drafts[saved.loadedKey] ?? null;
    if (refs) { refs.consent.checked = false; fill(); } return true;
  }
  function fill() { refs.json.value = draft?.json ?? ''; refs.feedback.value = draft?.feedback ?? ''; if (refs.importJSON.value !== saved.importJSON) refs.importJSON.value = saved.importJSON; if (refs.importFeedback.value !== saved.importFeedback) refs.importFeedback.value = saved.importFeedback; }
  function loadRow(row, feedback = '') {
    if (!row || !HASH.test(row.revision || '') || !row.proposal) { draft = null; saved.loadedKey = ''; fill(); return; }
    const id = JSON.stringify([row.id, row.revision]);
    saved.loadedKey = id; draft = { revision: row.revision, json: pretty(row.proposal), feedback, touched: false, edits: 0 }; saved.drafts[id] = draft;
    const names = Object.keys(saved.drafts); for (const name of names.slice(0, Math.max(0, names.length - 12))) if (name !== id) delete saved.drafts[name];
    fill(); persist();
  }
  function chooseRow() {
    const row = selected(); if (!row) { draft = null; saved.loadedKey = ''; fill(); return; }
    const prefix = JSON.stringify([row.id]).slice(0, -1) + ',';
    if (saved.loadedKey.startsWith(prefix) && draft) return;
    const id = hasRecovery(row) ? repairKey(row) : JSON.stringify([row.id, row.revision]);
    if (saved.drafts[id]) { saved.loadedKey = id; draft = saved.drafts[id]; fill(); } else loadRow(row);
  }
  function chooseSelection(id) {
    if (action || !rows().some(row => row.id === id)) return false;
    if (saved.selectedId !== id) {
      saved.selectedId = id; saved.loadedKey = ''; draft = null;
      chooseRow(); persist(); render();
    }
    return true;
  }
  async function selectProposal(id) {
    if (!mounted || destroyed) return false;
    const expectedKey = contextKey(contextValue(getContext()));
    if (syncContext() || !fresh) await refresh();
    return key === expectedKey && key === contextKey(contextValue(getContext())) && fresh && rows().some(row => row.id === id && scope(row)) && chooseSelection(id);
  }
  const staleDraft = row => !draft || draft.revision !== row?.revision;
  const dirtyDefinition = row => !!draft && draft.json !== pretty(row?.proposal);
  function finishAutomaticRepair() {
    if (!automaticRepairId || action || loading || !fresh) return;
    const row = currentRows().find(item => item.id === automaticRepairId);
    if (!row || inProgress(row) || (hasRecovery(row) || counterDraft(row)) && !diagnosticFor(row)) return;
    automaticRepairId = '';
    if (selected()?.id === row.id && !jointDraft() && !draft?.touched && allowed('quickRepair')) void perform('quickRepair');
  }
  function loadDiagnostic(row) {
    const next = diagnosticIdentity(row);
    if (diagnosticKey === next) return;
    diagnosticKey = next; diagnosis = null;
    if (!next) return;
    const token = { key, epoch, read: ++diagnosticRead };
    void api(repairPath(row), { cache: 'no-store' }).then(result => {
      if (isCurrent(token) && token.read === diagnosticRead && diagnosticKey === next && result?.proposalId === row.id) { diagnosis = result.diagnostic; finishAutomaticRepair(); render(); onUpdate(); }
    }).catch(failure => {
      if (isCurrent(token) && token.read === diagnosticRead && diagnosticKey === next) {
        diagnosis = hasStagedDiagnosis(row) ? null : { message: failure.message, missing: [], canLoad: false };
        finishAutomaticRepair(); render(); onUpdate();
      }
    });
  }
  async function openRecovery() {
    if (syncContext()) { render(); void refresh(); return; }
    const row = selected();
    if (openingDraft || action || !hasRecovery(row) || !diagnosis?.canLoad || !canImport()) return;
    if (draft?.repair) { refs.json.focus(); return; }
    const token = { key, epoch, id: row.id };
    openingDraft = true; render();
    try {
      const result = await api(`${repairPath(row)}?edit=1`, { cache: 'no-store' });
      if (!isCurrent(token) || selected()?.id !== token.id) return;
      if (result?.proposalId !== row.id || !result.draft || Array.isArray(result.draft)) throw new Error('未取得可编辑的失败草案。');
      let json = pretty(result.draft);
      if (new TextEncoder().encode(json).length > 262144) json = JSON.stringify(result.draft);
      saved.loadedKey = repairKey(row);
      draft = { revision: null, json, feedback: `修订第 ${row.attempt} 次生成的验收清单`, touched: false, edits: 0, repair: true };
      saved.drafts[saved.loadedKey] = draft; fill(); persist(); render();
      refs.json.focus();
    } catch (failure) { if (isCurrent(token) && selected()?.id === token.id) report(failure); }
    finally { if (isCurrent(token)) { openingDraft = false; render(); } }
  }
  function allowed(kind) {
    const row = selected(); if (automated() || action || !fresh) return false;
    if (kind === 'propose') return validCost() && refs.consent.checked;
    if (kind === 'recover-login') return shouldRecoverLogin();
    if (kind === 'import') return canImport() && !!saved.importJSON.trim() && !!saved.importFeedback.trim();
    if (kind === 'quickRepair') return (hasRecovery(row) || counterDraft(row)) && canImport() && Boolean(diagnosticFor(row)?.suggestedRepair);
    if (kind === 'repair') return hasRecovery(row) && canImport() && diagnosis?.canLoad && draft?.repair === true && !!draft.json.trim() && !!draft.feedback.trim();
    if (kind === 'cancel') return scope(row) && row.status === 'generating' && row.actions?.canCancel === true;
    if (!currentRow(row) || staleDraft(row) || !draft.feedback.trim()) return false;
    if (kind === 'approve' && counterReviewPending(row)) return false;
    if (kind === 'revise' && !dirtyDefinition(row)) return false;
    if (kind !== 'revise' && dirtyDefinition(row)) return false;
    return ({ revise: ['draft', 'rejected', 'approved'], approve: ['draft'], reject: ['draft', 'approved'] })[kind]?.includes(row.status)
      && row.actions?.[{ revise: 'canRevise', approve: 'canApprove', reject: 'canReject' }[kind]] === true;
  }
  function build(element) {
    root = node('section', null, 'verification-plans'); root.setAttribute('aria-label', '独立测试提案');
    const toolbar = node('header', null, 'vp-toolbar'), title = node('h2', '验收清单');
    root.append(node('style', STYLE), toolbar);
    const refreshButton = button('刷新测试提案', () => { diagnosticKey = ''; void refresh(); }), state = node('p'), errorBox = node('p', '', 'vp-note vp-error'), noticeBox = node('p', '', 'vp-note');
    state.className = 'vp-workstate';
    state.setAttribute('role', 'status'); errorBox.setAttribute('role', 'alert'); noticeBox.setAttribute('role', 'status'); root.append(state, errorBox, noticeBox);
    const body = node('div', null, 'vp-body'), authorization = node('div', null, 'vp-authorization'), cost = node('p', '', 'vp-budget'), consent = node('input'); consent.type = 'checkbox';
    const consentLabel = node('label', null, 'vp-consent'); consentLabel.append(consent, node('span', '我已核对当前模型，同意本次生成或修复验收清单产生用量。'));
    const propose = button('生成独立测试提案', () => { void perform('propose', { automaticRepair: autoRepairOnPropose }); }, true);
    authorization.append(cost, consentLabel);
    body.append(authorization);
    const importDetails = node('details', null, 'vp-import'), importArea = node('div', null, 'vp-import-fields');
    const importJSON = node('textarea', null, 'vp-json'), importFeedback = node('textarea'), importButton = button('保存为待审阅定义', () => { void perform('import'); });
    importJSON.maxLength = 262144; importJSON.spellcheck = false; importFeedback.maxLength = 5000;
    importArea.append(node('p', '导入后保存为人工草稿，保留原模型尝试与费用，仍须单独审阅和认可。'),
      field('待导入测试定义 JSON', importJSON), field('导入依据（必填，最多5000字）', importFeedback), importButton);
    importDetails.append(node('summary', '导入已有测试定义（不调用模型）'), importArea);
    for (const [name, control] of [['importJSON', importJSON], ['importFeedback', importFeedback]]) control.addEventListener('input', () => { if (syncContext()) { render(); void refresh(); return; } saved[name] = control.value; persist(); render(); });
    const select = node('select'); select.addEventListener('change', () => { if (syncContext()) { render(); void refresh(); return; } chooseSelection(select.value); });
    const selectField = field('测试提案记录', select); selectField.className = 'vp-record-select';
    toolbar.append(title, selectField, refreshButton, propose, importDetails);
    const detail = node('section', null, 'vp-detail'), recordHead = node('header', null, 'vp-record-head');
    const recordTitle = node('h3'), identity = node('p'), status = node('p', '', 'vp-record-status');
    recordHead.append(recordTitle, identity, status);
    const facts = node('p', null, 'vp-record-facts'), failure = node('section', null, 'vp-note vp-error vp-failure'), failureTitle = node('h3'), failureText = node('p'), failureAdvice = node('p'), missing = node('ul'), capacity = node('p'), openDraft = button('载入失败草案并修改', () => { void openRecovery(); }, true), binding = node('details'), bindingText = node('pre'), coverage = node('p', null, 'vp-coverage'), goToCode = button('去开始开发', onApproved, true);
    const quickHint = node('p'), quickRepair = button('修复并保存待审阅清单', () => { void perform('quickRepair'); }, true);
    const retry = button('重试验收清单', () => { const intent = automaticRetryFor(selected()); if (intent && !action && !openingDraft) onAutomaticRetry(intent); }, true);
    const importChecked = button('导入已核对的联合清单', () => { if (canImport()) { importDetails.open = true; importJSON.focus(); } });
    const failureActions = node('div', null, 'vp-failure-actions');
    failureActions.append(retry, quickRepair, openDraft, importChecked);
    failureTitle.tabIndex = -1;
    failure.append(failureTitle, failureText, missing, capacity, failureAdvice, quickHint, failureActions);
    root.insertBefore(failure, state);
    binding.append(node('summary', '提案版本与绑定'), bindingText);
    const detailGrid = node('div', null, 'vp-detail-grid'), documentPane = node('section', null, 'vp-document'), checkContext = node('aside', null, 'vp-check-context');
    const checkList = node('div', null, 'vp-check-list');
    checkContext.append(node('h4', '检查与版本'), coverage, checkList, facts, binding);
    detailGrid.append(documentPane, checkContext);
    detail.append(recordHead, detailGrid);
    const stale = node('p', '', 'vp-note'), load = button('载入当前提案版本', () => { if (syncContext()) { render(); void refresh(); return; } if (!action && currentRow(selected())) { loadRow(selected()); notice = '已载入当前提案版本。保存修订与认可定义是两个操作。'; render(); } });
    const json = node('textarea', null, 'vp-json'), feedback = node('textarea'); json.maxLength = 262144; json.spellcheck = false; feedback.maxLength = 5000;
    for (const [name, control] of [['json', json], ['feedback', feedback]]) control.addEventListener('input', () => {
      if (syncContext()) { render(); void refresh(); return; } if (!draft) return; draft[name] = control.value; draft.touched = true; draft.edits++; persist(); render();
    });
    const editor = node('div', null, 'vp-editor'), editorHelp = node('p');
    editor.append(editorHelp, field('HTTP测试定义 JSON', json), field('修订或审阅依据（必填，最多5000字）', feedback));
    const documentHead = node('div', null, 'vp-document-head');
    documentHead.append(node('h4', '清单正文与审阅'), load);
    documentPane.append(documentHead, stale, editor);
    const revise = button('保存提案修订', () => { void perform('revise'); }), approve = button('认可测试定义（尚未运行）', () => { void perform('approve'); }), reject = button('驳回测试定义', () => { void perform('reject'); }), cancel = button('请求停止提案生成', () => { void perform('cancel'); });
    const saveRepair = button('保存为新待审阅清单', () => { void perform('repair'); }, true);
    const decisionBar = node('div', null, 'vp-decisions');
    decisionBar.append(saveRepair, revise, approve, reject, cancel, goToCode);
    documentPane.append(decisionBar);
    const history = node('details'), historyBody = node('div'); history.append(node('summary', '提案修订与审阅历史'), historyBody); checkContext.append(history);
    body.append(detail); root.append(body); element.append(root);
    refs = { refreshButton, state, errorBox, noticeBox, body, cost, consent, propose, importDetails, importJSON, importFeedback, importButton, select, detail, recordTitle, identity, status, facts, failure, failureTitle, failureText, failureAdvice, failureActions, missing, capacity, retry, importChecked, quickHint, quickRepair, openDraft, bindingText, stale, load, editor, editorHelp, json, feedback, saveRepair, revise, approve, reject, cancel, historyBody, coverage, goToCode, checkList };
    consent.addEventListener('change', render);
  }
  function renderChecks(proposal) {
    const groups = [['HTTP 检查', proposal?.steps], ['浏览器检查', proposal?.browser?.steps]];
    const signature = pretty(groups);
    if (refs.checkList.dataset.signature === signature) return;
    refs.checkList.dataset.signature = signature;
    refs.checkList.replaceChildren();
    for (const [label, steps] of groups) {
      if (!Array.isArray(steps) || !steps.length) continue;
      const group = node('section', null, 'vp-check-group'), list = node('ol');
      group.append(node('h5', `${label} · ${steps.length}`), list);
      for (const step of steps) {
        const item = node('li');
        const description = step?.request ? [step.request.method, step.request.path]
          : step?.type === 'concurrent' ? ['并发请求', Array.isArray(step.requests) && `${step.requests.length} 项`]
            : step?.type === 'restart' ? ['重启与读回'] : [step?.op, step?.path ?? step?.testId];
        item.append(node('strong', text(step?.id)), node('span', description.filter(part => typeof part === 'string' && part).join(' ') || '查看清单正文'));
        list.append(item);
      }
      refs.checkList.append(group);
    }
  }
  function failureNextStep(row, retry, diagnostic) {
    if (row.status === 'reconciliation_required') return retry?.mode === 'replace_interrupted'
      ? '确认用量后，清单修复 Agent 会沿用本次规格和计划继续修复。新请求独立计量，原请求的用量仍待核对。'
      : row.active === false ? '此历史请求的回执和用量仍待核对。' : '可刷新测试提案，核对请求处理状态。';
    if (!row.current || row.binding?.specRevision !== context.specRevision || row.binding?.planRevision !== context.planRevision) {
      return '这份记录仅供查看。可选中当前版本的提案处理。';
    }
    if (retry?.mode === 'generate') {
      const handoff = retry.agentRole === REPAIR_ROLE ? '清单修复 Agent 会依据失败回执和校验反馈修订清单。' : '';
      return `${handoff}可在当前运行继续处理清单，用量按实际记录。沿用已确认的规格和计划，清单通过后再启动开发。`;
    }
    if (retry) return '可使用已保存的联合清单继续，需确认后续开发的模型用量。';
    if (diagnostic?.suggestedRepair && (hasRecovery(row) || counterDraft(row)) && canImport()) return '可保存平台校验过的修复草案，并继续核对清单。';
    if (diagnostic?.canLoad && hasRecovery(row) && canImport()) return '可载入并修订失败草案。保存新草案无需调用模型。';
    if (row.errorCode === 'not_configured') return isRepairAttempt(row)
      ? '可在 Agent 角色中核对清单修复使用的模型服务。' : '可在 Agent 角色中配置测试 Agent 的模型服务。';
    if (validCost()) return '确认当前模型用量授权后，可继续生成或修复清单。';
    if (canImport()) return '可导入一份已核对的接口与浏览器联合清单。导入不会调用模型。';
    return data?.capabilities?.reason || '可刷新测试提案，核对当前可用的处理方式。';
  }
  function renderFailure(row) {
    const retry = automaticRetryFor(row);
    const diagnostic = diagnosticFor(row);
    const recovery = hasRecovery(row);
    const quick = (recovery || counterDraft(row)) && diagnostic?.suggestedRepair;
    const uncertain = row?.status === 'reconciliation_required';
    const incomplete = retry?.mode === 'generate' && row.status === 'draft';
    const unsuccessful = failed(row) || Boolean(row?.error || row?.errorCode) || incomplete;
    refs.failure.hidden = !unsuccessful && !quick && !retry;
    if (refs.failure.hidden) return;
    refs.failure.dataset.status = row.status;
    refs.failureTitle.textContent = uncertain ? '验收清单状态待核对'
      : unsuccessful ? `${STAGE_NAMES[row.generationStage] || '验收清单'}${isRepairAttempt(row) ? '修复' : '生成'}未完成`
        : quick ? '验收清单需补齐' : '已保存可继续的联合清单';
    refs.failureText.textContent = incomplete || retry?.mode === 'replace_interrupted'
      ? retry.message || (incomplete ? '已保存草案仍需补齐并重新核对。' : failureReason(row)) : unsuccessful ? failureReason(row)
      : quick ? diagnostic?.message || '' : '继续后会核对已保存清单，再启动本版开发。';
    refs.failureText.hidden = !refs.failureText.textContent;
    refs.missing.hidden = !diagnostic?.missing?.length;
    refs.missing.replaceChildren(...(diagnostic?.missing ?? []).map(item => node('li', `${item.id} · ${item.title}`)));
    const capacityMessage = httpStepOverflow(diagnostic);
    refs.capacity.hidden = !capacityMessage;
    refs.capacity.textContent = capacityMessage ? `${capacityMessage}请合并重复检查并保留必需的验收条件。` : '';
    refs.failureAdvice.textContent = [diagnostic?.nextStep, failureNextStep(row, retry, diagnostic)].filter(Boolean).join(' ');
    refs.failureAdvice.hidden = !refs.failureAdvice.textContent;
    refs.retry.hidden = !retry;
    refs.retry.disabled = !!action || openingDraft;
    refs.retry.textContent = retry?.mode === 'replace_interrupted' ? '继续清单修复' : retry?.mode === 'generate' ? '重试验收清单'
      : retry?.mode === 'compile' ? '核对原清单继续' : '使用已保存清单继续';
    refs.importChecked.hidden = !unsuccessful || uncertain || !row.current || !canImport();
    refs.importChecked.disabled = !!action || openingDraft;
    refs.quickHint.textContent = quick ? `${quick}保存草案无需调用模型。` : '';
    refs.quickHint.hidden = refs.quickRepair.hidden = !quick || !canEdit() || Boolean(draft?.repair);
    refs.quickRepair.disabled = !allowed('quickRepair') || openingDraft;
    refs.openDraft.hidden = !recovery || !diagnostic?.canLoad || !canEdit();
    refs.openDraft.disabled = openingDraft || !!action || !canImport();
    refs.openDraft.textContent = draft?.repair ? '继续编辑失败草案' : '载入失败草案并修改';
    refs.failureActions.hidden = [...refs.failureActions.children].every(button => button.hidden);
  }
  function render() {
    if (!refs || destroyed) return;
    refs.body.hidden = !context.projectId || !context.runId;
    const working = workingAttempt();
    const repairing = fresh && working?.status === 'generating' && isRepairAttempt(working);
    refs.state.textContent = refs.body.hidden ? '请先选择项目和规划运行。' : repairing ? '清单修复 Agent 正根据校验反馈修订清单，模型用量按实际记录。'
      : automated() ? '自动流程负责准备和校验本次清单。' : action?.kind === 'recover-login' ? '正在补上测试账号的登录步骤…'
      : loading && !data ? '正在读取测试提案…' : !fresh ? '尚未取得当前提案许可，请刷新核对。' : data?.capabilities?.continuation ? '可以继续已保存的验收清单。' : data?.capabilities?.reason || '当前仅准备验收定义，测试尚未运行。';
    refs.errorBox.hidden = !error; refs.errorBox.textContent = error; refs.noticeBox.hidden = !notice; refs.noticeBox.textContent = notice;
    const cap = modelQuote(), budget = cap?.budget;
    const nextStage = currentRows().at(-1)?.nextGenerationStage;
    const signature = JSON.stringify([key, cap?.contractRevision, cap?.budget, cap?.model, nextStage]);
    if (signature !== consentKey) { consentKey = signature; refs.consent.checked = false; }
    const timeout = budget?.timeoutMs;
    const duration = Number.isSafeInteger(timeout) && timeout > 0
      ? (timeout % 60_000 === 0 ? `${timeout / 60_000} 分钟` : `${timeout / 1000} 秒`)
      : '未知';
    refs.cost.textContent = `模型：${text(cap?.model)}。模型用量按实际记录。单次请求时限 ${duration}。本次仅生成验收定义。`;
    const next = STAGE_LABELS[nextStage];
    refs.consent.disabled = !!action || !validCost(); refs.propose.disabled = !allowed('propose');
    refs.propose.textContent = action?.kind === 'propose' ? '正在请求生成，等待后端…' : next?.call ?? '生成独立测试提案';
    refs.importJSON.disabled = refs.importFeedback.disabled = !!action || !canImport(); refs.importButton.disabled = !allowed('import');
    const list = rows(), listSignature = JSON.stringify(list.map(row => [row.id, row.status, row.revision, row.agentRole]));
    if (refs.select.dataset.signature !== listSignature) {
      refs.select.replaceChildren(...list.map(row => {
        const origin = row.origin === 'manual' ? `人工定义记录${count(row.attempt)}`
          : `${isRepairAttempt(row) ? '清单修复 Agent · ' : ''}第${count(row.attempt)}次`;
        const option = node('option', `${proposalStatus(row) ?? '未知状态'} · ${origin} · ${row.id}`);
        option.value = row.id;
        return option;
      }));
      refs.select.dataset.signature = listSignature;
    }
    if (!list.some(row => row.id === saved.selectedId)) {
      saved.selectedId = (jointDraft() ?? list.at(-1))?.id ?? ''; saved.loadedKey = ''; draft = null;
    }
    refs.select.value = saved.selectedId; refs.select.disabled = !!action || !list.length;
    const row = selected(); refs.detail.hidden = !row; loadDiagnostic(row); if (row) chooseRow(); renderFailure(row); if (!row) return;
    refs.recordTitle.textContent = row.proposal?.name || '测试提案记录';
    refs.identity.textContent = `提案 ${row.id} · 记录序号${count(row.attempt)} · ${text(row.startedAt)}`;
    refs.coverage.hidden = !row.proposal;
    const missingHttp = row.missingHttpRequirementIds?.length ?? 0;
    if (row.proposal?.browser?.steps?.length) {
      refs.coverage.textContent = `清单包含 ${row.proposal.steps?.length ?? 0} 个接口步骤和 ${row.proposal.browser.steps.length} 个浏览器步骤。`;
    } else if (isHttpStage(row)) {
      refs.coverage.textContent = missingHttp ? `已保存接口检查，还需补齐 ${missingHttp} 项需求。` : '已保存接口检查。继续生成浏览器清单后，可确认联合清单。';
    } else {
      refs.coverage.textContent = '这份清单缺少浏览器步骤。请生成或导入一份包含浏览器检查的清单后再开始开发。';
    }
    refs.goToCode.hidden = workflowProgress().state !== 'done';
    refs.status.dataset.status = row.status;
    refs.status.textContent = `${proposalStatus(row) ?? '未知状态，不可操作'}。${text(row.notice)} 测试尚未运行，软件通过状态未产生。`;
    renderChecks(row.proposal);
    const origin = repairOrigin(row);
    refs.facts.textContent = row.origin === 'manual' ? '来源：人工导入。本条定义模型请求为0，原模型失败及费用仍在各自历史记录中。'
      : `${origin ? `${origin}。` : ''}模型：${text(row.model)}；输入 ${count(row.usage?.inputTokens)} / 输出 ${count(row.usage?.outputTokens)} token。请求发送：${row.dispatched === true ? '已发送' : row.dispatched === false ? '尚未发送' : '未知'}；回执：${text(row.receiptState)}；结束原因：${text(row.finishReason)}。`;
    refs.bindingText.textContent = pretty({ revision: row.revision, manifestHash: row.manifestHash, policyHash: row.policyHash, binding: row.binding,
      receipt: row.receipt, approval: row.approval, ...(isRepairAttempt(row) ? { agentRole: row.agentRole, repairOf: row.repairOf } : {}) });
    refs.stale.hidden = !staleDraft(row) && currentRow(row); refs.stale.textContent = !row.revision ? '尚无可编辑的测试定义，请等待生成结果或核对失败原因。' : staleDraft(row) ? '已有新提案版本，旧编辑内容已保留；旧草稿不能保存或认可。请复制需要保留的内容，再显式载入当前提案版本。' : '该记录或规划绑定已失效，仅保留历史；当前不可修订或认可。';
    refs.load.disabled = !!action || !fresh || !currentRow(row);
    refs.json.disabled = !draft; refs.feedback.disabled = !draft;
    const recovery = hasRecovery(row);
    refs.editor.hidden = recovery && !draft?.repair;
    refs.editorHelp.textContent = isHttpStage(row) ? '接口清单阶段供查看。生成联合清单后可以修订和确认。' : draft?.repair ? '补齐上方列出的检查，保存为新的待审阅清单。原失败记录保留，保存无需调用模型。' : '编辑测试定义后先保存提案修订，再审阅和认可当前版本。';
    refs.json.readOnly = refs.feedback.readOnly = isHttpStage(row) || recovery && (!canImport() || !!action);
    refs.stale.hidden ||= recovery && Boolean(draft?.repair);
    refs.load.hidden = recovery;
    refs.saveRepair.hidden = !recovery || !draft?.repair; refs.saveRepair.disabled = !allowed('repair');
    refs.revise.hidden = refs.approve.hidden = refs.reject.hidden = recovery;
    for (const kind of ['revise', 'approve', 'reject', 'cancel']) refs[kind].disabled = !allowed(kind);
    const historySignature = pretty(row.history);
    if (refs.historyBody.dataset.signature !== historySignature) { refs.historyBody.dataset.signature = historySignature; refs.historyBody.replaceChildren(); for (const item of Array.isArray(row.history) ? row.history : []) refs.historyBody.append(node('p', `${({ imported: '人工导入草稿（尚未运行）', approve: '认可定义（尚未运行）', reject: '驳回定义', revised: '保存修订' })[item.status] ?? '未知历史'} · ${text(item.at)} · ${text(item.revision)}`), node('pre', text(item.feedback))); }
  }
  function confirmPending() {
    const intent = pending; if (!intent || !isCurrent(intent)) return;
    const row = rows().find(item => item.id === intent.id); if (!scope(row) || !creates(intent.kind) && bindingKey(row.binding) !== intent.binding) return;
    let confirmed = intent.kind === 'propose' || intent.kind === 'cancel' && ['cancel_requested', 'cancelled', 'timed_out', 'stale', 'failed', 'reconciliation_required'].includes(row.status);
    if (savesDefinition(intent.kind)) confirmed = currentRow(row) && row.origin === 'manual' && row.status === 'draft' && row.revision === intent.revision && row.approved === false;
    if (intent.kind === 'revise') confirmed = currentRow(row) && row.revision === intent.revision && row.history?.some(item => item.status === 'revised' && item.revision === intent.oldRevision && item.feedback === intent.feedback);
    if (intent.kind === 'approve') confirmed = currentRow(row) && row.revision === intent.oldRevision && row.status === 'approved' && row.approved === true && row.approval?.revision === intent.oldRevision && row.approval?.phase === 'definition_only' && row.approval?.coverage === 'structural_only' && row.approval.feedback === intent.feedback;
    if (intent.kind === 'reject') confirmed = currentRow(row) && row.status === 'rejected' && row.revision === intent.oldRevision && row.history?.some(item => item.status === 'reject' && item.revision === intent.oldRevision && item.feedback === intent.feedback);
    if (!confirmed) return;
    if (intent.kind !== 'cancel' || !['cancel_requested', 'reconciliation_required'].includes(row.status)) pending = null; error = ''; errorKind = '';
    notice = ({ import: '后端已保存人工定义；仍待单独审阅和认可，尚未运行测试。', repair: '修改已保存为新的待审阅清单。请核对并认可这份清单。', quickRepair: '修复后的清单已保存。请核对后认可，验收检查尚未运行。', 'recover-login': '已补上测试账号的登录步骤。请核对并认可这份清单。', propose: '后端已记录新的提案尝试，尚未运行测试。', revise: '后端已保存提案修订，尚未认可或运行。', approve: '后端已认可当前测试定义，尚未运行测试，不代表软件通过。', reject: '后端已驳回当前测试定义，修订后需重新审阅。', cancel: row.status === 'cancel_requested' ? '已请求停止提案生成，尚未确认停止。' : `${STATUSES[row.status] ?? '停止状态未知，请核对'}，测试尚未运行。` })[intent.kind];
    if (creates(intent.kind) && saved.selectedId === intent.selectedId && draft === intent.draft && draft?.edits === intent.edits
      && ![refs.json, refs.feedback].includes(document.activeElement)) { saved.selectedId = row.id; saved.loadedKey = ''; draft = null; chooseRow(); }
    if (intent.kind === 'revise' && saved.selectedId === row.id && draft === intent.draft && draft.edits === intent.edits) loadRow(row, intent.feedback);
  }
  function schedule() { clearTimeout(timer); if (mounted && !destroyed && context.projectId && context.runId) timer = setTimeout(() => { void refresh(); }, 3000); }
  async function refresh() {
    if (!mounted || destroyed) return false; syncContext(); clearTimeout(timer); render(); if (!context.projectId || !context.runId) return false;
    const token = { key, epoch, read: ++readId }; loading = true; render();
    try {
      const result = await api(base(), { cache: 'no-store' }); if (!isCurrent(token) || token.read !== readId) return false;
      if (result?.coverage !== 'structural_only' || !Array.isArray(result.proposals) || result.proposals.some(row => !scope(row) || typeof row.id !== 'string' || !row.id || row.id.length > 128) || new Set(result.proposals.map(row => row.id)).size !== result.proposals.length) throw new Error('测试提案状态格式不完整，请刷新核对。');
      data = result; fresh = true; if (errorKind === 'read') { error = ''; errorKind = ''; } confirmPending(); render(); persist(); return true;
    } catch (failure) { if (isCurrent(token) && token.read === readId) { fresh = false; refs.consent.checked = false; report(failure?.status === 404 ? new Error('当前版本尚未开放独立测试提案。') : failure, 'read'); render(); } return false; }
    finally {
      if (isCurrent(token) && token.read === readId) {
        loading = false; render();
        if (shouldRecoverLogin()) void perform('recover-login');
        else finishAutomaticRepair();
        onUpdate(); schedule();
      } else if (!destroyed && syncContext()) { render(); void refresh(); }
    }
  }
  async function perform(kind, { automaticRepair = false } = {}) {
    if (destroyed) return; if (syncContext()) { render(); void refresh(); return; } if (!allowed(kind)) return;
    const row = selected(), token = { key, epoch, kind, selectedId: saved.selectedId, draft, edits: draft?.edits, feedback: draft?.feedback, oldRevision: row?.revision, binding: bindingKey(row?.binding) };
    let body;
    try {
      if (kind === 'recover-login') body = { contractRevision: data.capabilities.contractRevision, planRevision: context.planRevision };
      else if (kind === 'propose') body = { contractRevision: modelQuote().contractRevision };
      else if (kind === 'quickRepair') body = { contractRevision: data.capabilities.contractRevision };
      else if (kind === 'import' || kind === 'repair') {
        const json = kind === 'repair' ? draft.json : saved.importJSON;
        if (new TextEncoder().encode(json).length > 262144) throw new Error('测试定义JSON不能超过256 KiB。');
        let proposal; try { proposal = JSON.parse(json); } catch { throw new Error('测试定义JSON格式无效，草稿已保留。'); }
        if (!proposal || Array.isArray(proposal) || typeof proposal !== 'object') throw new Error('测试定义必须为JSON对象。');
        body = { contractRevision: data.capabilities.contractRevision, proposal, feedback: kind === 'repair' ? draft.feedback : saved.importFeedback };
      }
      else if (kind === 'cancel') body = {};
      else { body = { revision: row.revision, feedback: draft.feedback }; if (kind === 'revise') { if (new TextEncoder().encode(draft.json).length > 262144) throw new Error('测试定义JSON不能超过256 KiB。');
        let proposal; try { proposal = JSON.parse(draft.json); } catch { throw new Error('测试定义JSON格式无效，编辑内容已保留。'); }
        if (!proposal || Array.isArray(proposal) || typeof proposal !== 'object') throw new Error('测试定义必须为JSON对象。'); body.proposal = proposal; } }
    } catch (failure) { report(failure); render(); return; }
    if (kind === 'recover-login') loginRecoveries.set(sessionKey(context), '');
    action = token; pending = null; error = ''; errorKind = ''; notice = ''; fresh = false; readId++; if (kind === 'propose' || kind === 'recover-login') refs.consent.checked = false; render();
    try {
      const endpoint = ['repair', 'quickRepair'].includes(kind) ? repairPath(row) : `${base()}/${creates(kind) ? kind : `${encodeURIComponent(row.id)}/${kind}`}`;
      const result = await api(endpoint, { method: 'POST', body: JSON.stringify(body) }); if (!isCurrent(token) || action !== token) return;
      const returned = result?.proposal;
      if (kind === 'recover-login' && returned === null) {
        notice = typeof result.reason === 'string' && result.reason ? result.reason : '无法自动补齐登录步骤。可导入已核对的验收清单。';
        loginRecoveries.set(sessionKey(context), notice);
        await refresh(); return;
      }
      if (!scope(returned) || !creates(kind) && returned.id !== row.id || kind === 'revise' && (!HASH.test(returned.revision || '') || returned.revision === row.revision)
        || savesDefinition(kind) && (returned.origin !== 'manual' || !HASH.test(returned.revision || '') || returned.status !== 'draft' || returned.approved !== false)) throw new Error('操作结果尚未完整确认，请刷新核对；不会自动重发。');
      if (kind === 'propose' && automaticRepair) automaticRepairId = returned.id;
      pending = { ...token, id: returned.id, revision: returned.revision }; notice = '请求已返回，正在核对后端当前记录；尚未确认操作完成。'; await refresh();
    } catch (failure) { if (isCurrent(token) && action === token) { fresh = false; readId++; refs.consent.checked = false; report(failure);
      if (kind === 'repair' && failure.status === 400) { notice = '草稿未保存。请按错误提示修改后再试，已有编辑已保留。'; await refresh(); }
      else notice = '操作结果未确认，编辑内容已保留。请刷新核对后再决定下一步；不会自动重发。'; } }
    finally { if (isCurrent(token) && action === token) { action = null; persist(); render(); finishAutomaticRepair(); onUpdate(); schedule(); } else if (!destroyed && syncContext()) { render(); void refresh(); } }
  }
  return { async mount(element) { if (destroyed) return false; if (!element?.append) throw new TypeError('测试提案面板需要挂载元素。'); if (!mounted) { mounted = true; build(element); } return refresh(); }, refresh, workflowProgress, selectProposal, syncStatus: render,
    focusFailure() {
      if (refs?.failure.hidden !== false || !refs.failureTitle.getClientRects().length) return false;
      refs.failureTitle.scrollIntoView({ block: 'nearest' }); refs.failureTitle.focus({ preventScroll: true }); return true;
    },
    destroy() { if (destroyed) return; persist(); destroyed = true; epoch++; readId++; clearTimeout(timer); action = null; pending = null; root?.remove(); } };
}
