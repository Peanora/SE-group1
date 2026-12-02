import { sourceDifference, sourceDiffView, sourceDisclosure as disclosure, sourceElement as node } from './source-change-text.js';
import { buildSourceChangesView } from './source-change-view.js';

const KINDS = { field: '字段', permission: '权限', workflow: '流程', other: '其他' };
const STATES = { pending: '待应用', applying: '应用结果待核对', applied: '已应用', apply_interrupted: '应用中断' };
const HASH = /^[a-f0-9]{64}$/u;
const INPUT_LIMITS = { filename: 160, content: 100000, reason: 5000, featureName: 200, featureDescription: 10000, featureAcceptance: 10000 };
const SAMPLES = [
  ['导出工单列表', '负责人可以导出当前筛选条件下的工单。普通成员无导出权限。', '导出的工单与当前筛选条件一致。\n普通成员请求导出时被拒绝。'],
  ['订阅工单状态', '成员可以订阅有权查看的工单，并接收状态变更通知。', '每次状态变更只发送一条通知。\n取消订阅后不再接收通知。'],
  ['保存常用筛选', '成员可以保存常用的工单筛选条件。', '重新打开列表后可恢复已保存的筛选。\n个人筛选仅本人可见。']
];
const versionName = generation => generation === 0 ? '初始版 v0' : Number.isSafeInteger(generation) ? `v${generation}` : '版本待核对';
const emptyFeature = () => ({ featureName: '', featureDescription: '', featureAcceptance: '', featureReceipt: null });
const emptyDraft = () => ({
  baseRevision: null, baseGeneration: null, filename: '', content: '', reason: '', kind: 'other',
  requestKey: null, requestBody: null, uncertain: false, selectedId: '', featureOpen: false, screen: 'read', previous: null,
  ...emptyFeature()
});
const validSource = source => typeof source?.filename === 'string' && typeof source.content === 'string';
const validVersion = item => typeof item?.revision === 'string' && HASH.test(item.revision) && Number.isSafeInteger(item.generation) && item.generation >= 0;
const hasBody = item => validVersion(item) && validSource(item.source);
const sameSource = (left, right) => validSource(left) && validSource(right) && left.filename === right.filename && left.content === right.content;
const basedOn = (proposal, version) => validVersion(version) && proposal?.baseRevision === version.revision && proposal.generation === version.generation;
const sameDraftBase = (draft, version) => basedOn({ baseRevision: draft.baseRevision, generation: draft.baseGeneration }, version);
const featureInput = draft => Boolean(draft.featureName.trim() || draft.featureDescription.trim() || draft.featureAcceptance.trim());
const dateLabel = value => typeof value === 'string' && value ? value.replace('T', ' ').slice(0, 16) : '';

function restoreDraft(id) {
  try {
    const saved = sessionStorage.getItem(`taskflow.sourceChanges.${id}`);
    if (!saved || saved.length > 2 * 1024 * 1024) return emptyDraft();
    const value = JSON.parse(saved), result = emptyDraft();
    for (const [key, limit] of Object.entries(INPUT_LIMITS)) {
      if (typeof value?.[key] !== 'string') continue;
      if (value[key].length > limit) return emptyDraft();
      result[key] = value[key];
    }
    if (Object.hasOwn(KINDS, value.kind)) result.kind = value.kind;
    if (typeof value.selectedId === 'string') result.selectedId = value.selectedId;
    if (typeof value.baseRevision === 'string' && HASH.test(value.baseRevision)) result.baseRevision = value.baseRevision;
    if (Number.isSafeInteger(value.baseGeneration) && value.baseGeneration >= 0) result.baseGeneration = value.baseGeneration;
    if (typeof value.requestKey === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.requestKey)
      && typeof value.requestBody === 'string' && value.requestBody.length < 1024 * 1024) {
      result.requestKey = value.requestKey; result.requestBody = value.requestBody;
    }
    result.uncertain = value.uncertain === true;
    result.featureOpen = value.featureOpen === true;
    result.featureReceipt = typeof value.featureReceipt === 'string' && value.featureReceipt.length <= INPUT_LIMITS.content
      ? value.featureReceipt : Object.hasOwn(value, 'featureReceipt') ? null : undefined;
    result.screen = ['read', 'work', 'history'].includes(value.screen) ? value.screen : result.featureOpen || result.reason.trim() ? 'work' : 'read';
    if (validSource(value.previous) && value.previous.content.length <= INPUT_LIMITS.content && value.previous.filename.length <= INPUT_LIMITS.filename) {
      result.previous = { filename: value.previous.filename, content: value.previous.content, generation: value.previous.generation };
    }
    return result;
  } catch { return emptyDraft(); }
}

function featureBlock(draft) {
  const name = draft.featureName.trim(), description = draft.featureDescription.trim();
  const acceptance = draft.featureAcceptance.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (!name || !description || !acceptance.length) return '';
  return `## 新增功能：${name}\n\n### 功能说明\n${description}\n\n### 验收条件\n${acceptance.map(line => '- ' + line).join('\n')}`;
}

async function filePayload(file) {
  if (!file || !/\.(md|txt|docx)$/iu.test(file.name) || file.size > 3 * 1024 * 1024) throw new Error('请选择不超过 3 MiB 的 MD、TXT 或 DOCX 文件。');
  if (!/\.docx$/iu.test(file.name)) return { filename: file.name, content: await file.text() };
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { filename: file.name, fileBase64: btoa(binary) };
}

function badge(label, state) {
  const element = node('span', label, 'sc-badge'); element.dataset.state = state; return element;
}

function facts(entries) {
  const list = node('dl', null, 'sc-facts');
  for (const [label, value] of entries) if (value) list.append(node('dt', label), node('dd', value));
  return list;
}

function impactNotice(impact, kind) {
  const result = node('section', null, 'sc-impact');
  result.append(node('h4', '应用后的影响'),
    node('p', '旧运行保留为只读。新规格和计划需重新生成、确认。'),
    disclosure('查看回归与迁移说明',
      node('p', '重新规划会带入上一版已保存的需求回答，以新版正文为准。旧验证结论不可复用，所有下游需重新审阅和验证。'),
      node('p', impact?.requiresMigrationReview === true || !impact && ['field', 'workflow'].includes(kind)
        ? '需要单独审阅数据迁移。此操作更新需求版本，代码和数据库迁移留待后续工作。'
        : '数据影响需后续核对。此操作更新需求版本，代码和数据库迁移留待后续工作。')));
  return result;
}

/** Source and change DTOs remain authoritative; the page only presents and submits the existing workflow. */
export function createSourceChanges({ api, getContext, onApplied = () => {}, onError = () => {}, onReplan = null, onReady = () => {} }) {
  if (typeof api !== 'function' || typeof getContext !== 'function') throw new TypeError('需求变更面板需要api和项目上下文。');
  let refs, mounted = false, destroyed = false, timer, projectId = '', epoch = 0, readId = 0, dataRead = 0;
  let data = null, draft = emptyDraft(), action = null, edits = 0, error = '', notice = '', loading = false;
  let view = 'read', phase = 'resume', historic = null, comparison = false, importCandidate = null;
  const drafts = new Map(), applications = new Map(), rendered = new WeakMap();
  const contextId = () => {
    const id = getContext()?.projectId;
    return typeof id === 'string' ? id : '';
  };
  const current = () => data?.current;
  const changes = () => Array.isArray(data?.changes) ? data.changes.filter(item => item?.projectId === projectId && typeof item.id === 'string') : [];
  const versions = () => (Array.isArray(data?.versions) ? data.versions : []).filter(validVersion);
  const selected = () => changes().find(item => item.id === draft.selectedId);
  const baseline = () => [current(), ...versions()].find(item => hasBody(item) && sameDraftBase(draft, item));
  const stale = () => !hasBody(current()) || !sameDraftBase(draft, current());
  const basePath = () => `/api/projects/${encodeURIComponent(projectId)}/changes`;
  const isCurrent = token => !destroyed && projectId === token.projectId && epoch === token.epoch && contextId() === token.projectId;
  const featureAdded = () => Boolean(draft.featureReceipt && draft.featureReceipt === featureBlock(draft) && draft.content.includes(draft.featureReceipt));
  const unappendedFeature = () => draft.featureOpen && featureInput(draft) && !featureAdded();
  const itemMatches = item => item?.projectId === projectId && sameDraftBase(draft, { revision: item.baseRevision, generation: item.generation })
    && sameSource(draft, item.source) && draft.reason === item.reason && draft.kind === item.kind;

  function savedDraft() {
    const item = selected();
    return !unappendedFeature() && itemMatches(item) ? item : null;
  }

  function published(item) {
    const state = current();
    if (!hasBody(state) || !data?.capabilities || item?.status !== 'applied' || item.sourceRevision !== state.revision
      || item.appliedGeneration !== state.generation || item.appliedGeneration !== item.generation + 1) return false;
    const latest = versions().find(version => version.generation === state.generation && version.revision === state.revision);
    return !latest || !Object.hasOwn(latest, 'changeId') || latest.changeId === item.id;
  }

  function appliedDraft() {
    const item = savedDraft();
    return published(item) ? item : null;
  }

  function draftChanged() {
    const base = baseline();
    return Boolean(draft.baseRevision && ((base && !sameSource(draft, base.source)) || !base || draft.reason.trim() || draft.kind !== 'other' || featureInput(draft)));
  }

  function liveDraft() {
    return draftChanged() && (!savedDraft() || featureInput(draft) && !featureAdded());
  }

  function pendingRecords() {
    return changes().filter(item => item.status === 'pending' && basedOn(item, current()));
  }

  function persist() {
    if (!projectId) return;
    drafts.set(projectId, { ...draft });
    try { sessionStorage.setItem(`taskflow.sourceChanges.${projectId}`, JSON.stringify(draft)); } catch { /* Keep the in-memory draft. */ }
  }

  function fillForm() {
    if (!refs) return;
    for (const [name, control] of Object.entries(refs.edit.inputs)) if (control.value !== draft[name]) control.value = draft[name];
    refs.edit.file.value = '';
  }

  function syncContext() {
    const next = contextId();
    if (next === projectId) return false;
    persist(); projectId = next; epoch++; readId++; dataRead = 0;
    action = null; data = null; applications.clear(); importCandidate = null; loading = false;
    error = ''; notice = ''; historic = null; comparison = false; phase = 'resume'; edits++;
    draft = next ? { ...(drafts.get(next) ?? restoreDraft(next)) } : emptyDraft();
    view = draft.screen;
    refs.edit.files.open = false;
    fillForm();
    return true;
  }

  function prepared() {
    if (destroyed || !mounted) return false;
    if (syncContext()) { render(); void refresh(); return false; }
    return Boolean(projectId);
  }

  function report(failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    error = /^(?:Failed to fetch|Load failed|NetworkError)/iu.test(message)
      ? '暂时无法连接本地服务。请刷新核对，草稿已保留。' : message;
    try { onError(error === message && failure instanceof Error ? failure : new Error(error)); } catch { /* Notices do not alter state. */ }
  }

  function schedule() {
    clearTimeout(timer);
    if (mounted && !destroyed && projectId) timer = setTimeout(() => { void refresh(); }, 3000);
  }

  function navigate(target) {
    if (!prepared()) return;
    view = target;
    if (target !== 'historic') { draft.screen = target; persist(); }
    render();
  }

  function navigateWork(nextPhase, focus) {
    phase = nextPhase; navigate('work');
    focus?.focus();
  }

  function matchesPublishedDraft() {
    return changes().find(item => itemMatches(item) && published(item));
  }

  function initializeDraft({ preserveFeature = false, previous = draft.previous } = {}) {
    const state = current();
    const feature = preserveFeature ? {
      featureName: draft.featureName, featureDescription: draft.featureDescription, featureAcceptance: draft.featureAcceptance
    } : emptyFeature();
    draft = { ...emptyDraft(), screen: draft.screen, featureOpen: draft.featureOpen, previous, ...feature,
      baseRevision: state.revision, baseGeneration: state.generation, ...state.source };
    edits++; importCandidate = null; comparison = false; fillForm(); persist();
  }

  function editDraft({ focus = true } = {}) {
    if (!prepared()) return;
    if (matchesPublishedDraft() && (!featureInput(draft) || featureAdded())) initializeDraft();
    navigateWork('edit', focus ? refs.edit.title : null);
  }

  function setMode(feature, { focus = true } = {}) {
    if (!prepared() || action) return;
    if (matchesPublishedDraft() && (!featureInput(draft) || featureAdded())) initializeDraft();
    draft.featureOpen = feature;
    navigateWork('edit', focus ? refs.edit.inputs[feature ? 'featureName' : 'content'] : null);
  }

  function loadCurrent() {
    if (!prepared() || action || !hasBody(current()) || !stale()) return;
    const previous = { filename: draft.filename, content: draft.content, generation: draft.baseGeneration };
    initializeDraft({ preserveFeature: featureInput(draft) && !featureAdded(), previous });
    error = ''; notice = '已载入当前版本。原草稿可展开查看。';
    navigateWork('edit', refs.edit.title);
  }

  function edit(name, value) {
    if (!prepared() || !draft.baseRevision || draft[name] === value) return;
    draft[name] = value;
    if (name === 'content' && draft.featureReceipt && !draft.content.includes(draft.featureReceipt)) draft.featureReceipt = null;
    if (!name.startsWith('feature')) clearRequest();
    edits++;
    if (importCandidate) { importCandidate = null; notice = '草稿已更新，可重新解析文件后导入。'; }
    else if (!draft.uncertain) notice = '';
    error = ''; persist(); render();
  }

  function clearRequest() {
    draft.requestKey = null; draft.requestBody = null; draft.uncertain = false;
  }

  function sample() {
    if (stale() || action || featureInput(draft)) return null;
    const bodies = [current().source.content, draft.content];
    return SAMPLES.find(([name]) => bodies.every(body => !body.includes('## 新增功能：' + name)));
  }

  function fillSample() {
    if (!prepared()) return;
    const candidate = sample();
    if (!candidate) return;
    [draft.featureName, draft.featureDescription, draft.featureAcceptance] = candidate;
    edits++; notice = '示例已填入表单。核对后可加入需求草稿。';
    fillForm(); persist(); render(); refs.edit.inputs.featureName.focus({ preventScroll: true });
  }

  function appendedSource(block) {
    const separator = !draft.content || draft.content.endsWith('\n\n') ? '' : draft.content.endsWith('\n') ? '\n' : '\n\n';
    return draft.content + separator + block + '\n';
  }

  function featureProblem(block) {
    if (action) return '正在处理上一步操作。';
    if (stale()) return '请先载入当前需求版本。';
    if (!block) return '请填写功能名称、说明和至少一条验收条件。';
    if (draft.content.includes(block)) return current().source.content.includes(block)
      ? `相同内容已在当前生效的 v${current().generation}，可直接编辑原段落或填写其他功能。`
      : '相同内容已在本地草稿，可直接编辑原段落或填写其他功能。';
    if (appendedSource(block).length > INPUT_LIMITS.content) return '追加后正文超过 100,000 字符。';
    return '';
  }

  function addFeature() {
    if (!prepared()) return;
    const block = featureBlock(draft);
    if (featureProblem(block)) return;
    draft.content = appendedSource(block); draft.featureReceipt = block;
    if (!draft.reason.trim()) draft.reason = '新增功能：' + draft.featureName.trim();
    clearRequest(); edits++; error = ''; notice = '';
    fillForm(); persist(); render(); refs.edit.another.focus({ preventScroll: true });
  }

  function anotherFeature() {
    if (!prepared() || action) return;
    Object.assign(draft, emptyFeature()); edits++;
    fillForm(); persist(); render(); refs.edit.inputs.featureName.focus({ preventScroll: true });
  }

  function saveProblem() {
    if (!hasBody(current())) return '请先刷新核对当前需求。';
    if (stale()) return '请先核对草稿基线并载入当前版本。';
    if (unappendedFeature()) return featureProblem(featureBlock(draft)) || '请先点击「加入需求草稿」。';
    if (!draft.filename.trim()) return '请填写需求文件名。';
    if (!draft.content.trim()) return '请填写需求正文。';
    if (sameSource(draft, current().source)) return '修改正文或文件名后可核对。';
    if (!draft.reason.trim()) return '请填写变更原因。';
    if (['filename', 'content', 'reason'].some(name => !draft[name].isWellFormed() || draft[name].includes('\0') || draft[name].length > INPUT_LIMITS[name])) {
      return '文件名、正文或变更原因含无效字符，或超出长度上限。';
    }
    return '';
  }

  function applyProblem(item) {
    if (item?.status !== 'pending') return '这条记录当前不可应用。';
    if (applicationFor(item)?.needsRead) return '应用结果待核对。请先刷新状态。';
    if (data?.capabilities?.canApply !== true) return data?.capabilities?.reason || '暂时无法确认安全检查点，请刷新核对。';
    if (!basedOn(item, current())) return '这条记录基于旧版本，请基于当前版本编辑。';
    if (stale()) return '草稿基于旧版本，请先核对编辑基线。';
    if (draft.featureOpen && savedDraft() !== item) return '当前功能尚未保存到所选变更。可继续编辑，或切到「直接修改需求」后核对记录。';
    return '';
  }

  function reviewDraft() {
    if (!prepared() || action || saveProblem()) return;
    error = ''; notice = '';
    navigateWork('review', refs.reviewTitle);
  }

  function openRecord(id) {
    if (!prepared() || action || !changes().some(item => item.id === id)) return;
    draft.selectedId = id; error = ''; notice = '';
    navigateWork('record', refs.reviewTitle);
  }

  function viewVersion(version) {
    historic = version.generation; comparison = false;
    navigate('historic');
  }

  function waitingRecord() {
    return changes().find(item => item.status === 'applying' || applicationFor(item)?.needsRead);
  }

  function nextAction() {
    const waiting = waitingRecord(), pending = pendingRecords();
    if (liveDraft()) return { label: '继续编辑', run: editDraft };
    if (waiting) return { label: '查看待核对变更', run: () => openRecord(waiting.id) };
    if (pending.length === 1) return { label: '查看待应用变更', run: () => openRecord(pending[0].id) };
    if (pending.length > 1) return { label: '查看待应用记录', run: () => navigate('history') };
    return { label: '编辑需求', run: editDraft };
  }

  function replaceIfChanged(element, key, content) {
    if (rendered.get(element) === key) return;
    element.replaceChildren(...content());
    rendered.set(element, key);
  }

  function paintBand() {
    const state = current(), pending = pendingRecords().length, waiting = waitingRecord();
    const live = liveDraft(), old = stale(), planning = getContext()?.planning;
    const planText = typeof planning?.label === 'string' && planning.generation === state?.generation ? planning.label
      : state?.generation ? '待重新规划' : '尚未开始规划';
    replaceIfChanged(refs.version, JSON.stringify([state?.generation, state?.revision]), () => !hasBody(state) ? [] : [
      node('strong', versionName(state.generation)), badge('当前生效', 'applied'), node('span', state.source.filename, 'sc-file-name')
    ]);
    replaceIfChanged(refs.badges, JSON.stringify([planText, pending, waiting?.id, live, old, draft.uncertain]), () => !hasBody(state) ? [] : [
      node('span', planText, 'sc-muted'),
      ...(waiting ? [badge('应用结果待核对', 'applying')] : []),
      ...(pending ? [badge(`${pending} 条待应用`, 'pending')] : []),
      ...(draft.uncertain ? [badge('保存结果待核对', 'pending')] : live ? [badge(old ? '草稿基线已过期' : '本地草稿未保存', old ? 'pending' : 'draft')] : [])
    ]);
    refs.readAction.hidden = view !== 'read' || !hasBody(state);
    refs.readAction.textContent = nextAction().label;
    refs.readAction.disabled = Boolean(action);
    refs.refresh.disabled = !projectId;
  }

  function paintEditor() {
    const ui = refs.edit, state = current(), added = featureAdded(), block = featureBlock(draft), previous = draft.previous;
    const staleDraft = Boolean(draft.baseRevision && stale() && hasBody(state));
    ui.basis.textContent = draft.baseRevision ? `基于 ${versionName(draft.baseGeneration)} · ${draftChanged() ? '本地草稿' : '从当前正文开始'}` : '正在核对当前需求。';
    ui.direct.setAttribute('aria-pressed', String(!draft.featureOpen)); ui.featureMode.setAttribute('aria-pressed', String(draft.featureOpen));
    ui.directForm.hidden = draft.featureOpen; ui.feature.hidden = !draft.featureOpen;
    ui.leftover.hidden = !featureInput(draft) || added;
    ui.count.textContent = `${draft.content.length.toLocaleString('zh-CN')} / 100,000 字符`;
    ui.sample.hidden = !draft.featureOpen || !sample();
    ui.stale.hidden = !staleDraft;
    ui.staleText.textContent = staleDraft ? `草稿基于 ${versionName(draft.baseGeneration)}，当前已更新至 v${state.generation}。` : '';
    ui.compareBase.hidden = !baseline();
    ui.staleDiff.hidden = !comparison;
    if (staleDraft && comparison && baseline()) replaceIfChanged(ui.staleDiff, state.generation + ':' + draft.baseGeneration, () => [sourceDiffView(sourceDifference(baseline().source, state.source))]);
    ui.load.disabled = Boolean(action);
    ui.retained.hidden = !previous;
    replaceIfChanged(ui.retained.lastElementChild, previous, () => previous ? [
      node('p', `${versionName(previous.generation)} · ${previous.filename}`, 'sc-muted'), node('pre', previous.content, 'sc-raw')
    ] : []);
    ui.featureEntry.hidden = added; ui.featureAdded.hidden = !added;
    ui.addedMessage.textContent = added ? `「${draft.featureName.trim()}」已追加到草稿正文。接下来可以核对改动。` : '';
    ui.featureDetails.hidden = !block;
    ui.featurePreview.textContent = block;
    if (ui.featureMergedDetails.open) ui.featureMerged.textContent = block ? appendedSource(block) : '';
    const featureIssue = featureProblem(block), issue = saveProblem();
    ui.featureHint.textContent = featureIssue || '追加到当前草稿，保留已填写的正文。'; ui.add.disabled = Boolean(featureIssue);
    ui.reviewHint.textContent = issue || '下一步核对差异。'; ui.review.disabled = !!action || Boolean(issue);
    const importing = action?.kind === 'parse';
    ui.parse.disabled = !!action || stale(); ui.parse.textContent = importing ? '正在解析…' : '解析文件';
    ui.file.disabled = importing;
    ui.imported.hidden = !importCandidate;
    ui.confirmImport.disabled = !!action || stale();
    ui.importedTitle.textContent = importCandidate ? `${importCandidate.source.filename} · ${importCandidate.source.content.length.toLocaleString('zh-CN')} 字符` : '';
    ui.parsedContent.textContent = importCandidate?.source.content ?? '';
    for (const [name, control] of Object.entries(ui.inputs)) control.disabled = !draft.baseRevision || name.startsWith('feature') && Boolean(action);
  }

  function paintReview() {
    const record = phase === 'record' ? selected() : null, state = current();
    const body = record?.source ?? draft, base = record?.generation ?? draft.baseGeneration;
    const reason = record?.reason ?? draft.reason, kind = record?.kind ?? draft.kind, pending = record?.status === 'pending';
    const waiting = record?.status === 'applying' || applicationFor(record)?.needsRead;
    const proposal = record?.appliedDraft ?? record?.draft;
    refs.reviewTitle.textContent = record ? pending && !waiting ? '变更已保存' : '核对变更记录' : '核对本次改动';
    refs.reviewBadge.textContent = waiting ? '应用结果待核对' : record ? STATES[record.status] ?? '状态待核对' : '草稿预览';
    refs.reviewBadge.dataset.state = waiting ? 'applying' : record?.status ?? 'draft';
    refs.reviewBasis.textContent = `${versionName(base)} → ${record?.appliedGeneration != null ? versionName(record.appliedGeneration) : record ? '待应用记录' : '本地草稿'}`;
    const issue = record ? applyProblem(record) : saveProblem();
    refs.reviewHint.textContent = waiting ? '核对服务端结果后再继续。' : pending ? issue || `应用成功后，需求 v${state.generation + 1} 生效。`
      : record ? '可回看这条变更的原始记录。' : issue || `保存后，${versionName(state.generation)} 继续生效。`;
    refs.save.hidden = Boolean(record); refs.save.disabled = !!action || Boolean(issue); refs.save.textContent = action?.kind === 'save' ? '正在保存…' : '保存为待应用变更';
    refs.apply.hidden = !pending || Boolean(waiting); refs.apply.disabled = !!action || Boolean(issue);
    refs.apply.textContent = action?.kind === 'apply' ? '正在核对应用结果…' : '应用为新需求版本';
    refs.checkApply.hidden = !waiting;
    refs.backEdit.textContent = record ? '编辑草稿' : '返回编辑';
    refs.backHistory.hidden = !record;
    const key = JSON.stringify([record, body.filename, body.content, reason, kind, state?.revision, draftChanged() && !itemMatches(record)]);
    replaceIfChanged(refs.reviewBody, key, () => {
      const content = [facts([['变更原因', reason], ['变更分类', KINDS[kind]]])];
      if (record && !itemMatches(record) && liveDraft()) content.push(node('p', '正在核对已保存的记录，本地草稿仍可继续编辑。', 'sc-note sc-info'));
      if (record?.error) content.push(node('p', record.error, 'sc-note sc-warning'));
      if (!validSource(body)) return content;
      const details = [disclosure('查看完整正文', node('pre', body.content, 'sc-raw'))];
      if (record) details.push(disclosure('版本与来源详情', facts([
        ['变更编号', record.id], ['基线', versionName(record.generation)], ['版本标识', record.baseRevision], ['记录时间', dateLabel(record.createdAt)]
      ])));
      const before = record ? versions().find(item => hasBody(item) && basedOn(record, item))?.source : baseline()?.source;
      const diff = proposal?.changes ?? (before ? sourceDifference(before, body) : { blocks: [] });
      content.push(sourceDiffView(diff, ...details), impactNotice(proposal?.impact, kind));
      return content;
    });
  }

  function paintHistory() {
    const state = current(), entries = changes(), list = versions();
    const historyKey = JSON.stringify([state?.generation, list.map(item => [item.generation, item.revision, item.at, item.changeId]), entries.map(item => [item.id, item.status, item.reason, item.error])]);
    function row(caption, pill, summary, buttonLabel, open, disabled = false) {
      const itemRow = node('li');
      const first = node('div', null, 'sc-history-main');
      first.append(node('strong', caption), pill);
      const info = node('div'); info.append(first, node('p', summary, 'sc-muted'));
      const button = node('button', buttonLabel); button.type = 'button'; button.disabled = disabled;
      button.addEventListener('click', open);
      itemRow.append(info, button);
      return itemRow;
    }
    replaceIfChanged(refs.versions, historyKey, () => [...list].sort((a, b) => b.generation - a.generation).map(item => {
      const active = item.generation === state?.generation && item.revision === state.revision;
      const filename = item.source?.filename || item.filename || '';
      const reason = entries.find(record => record.id === item.changeId)?.reason;
      return row(versionName(item.generation), badge(active ? '当前生效' : '历史只读', active ? 'applied' : 'archived'),
        [reason, filename, dateLabel(item.at)].filter(Boolean).join(' · '),
        active ? '查看当前版本' : '查看历史版', () => viewVersion(item), !hasBody(item) && !active);
    }));
    function recordRow(item) {
      const record = row(item.reason || '需求变更', badge(STATES[item.status] ?? '状态待核对', item.status),
        [versionName(item.generation), dateLabel(item.createdAt), item.status !== 'applied' && !basedOn(item, state) ? '基线已过期' : ''].filter(Boolean).join(' · '),
        '核对变更', () => openRecord(item.id));
      record.dataset.sourceChangeId = item.id;
      return record;
    }
    const unresolved = entries.filter(item => item.status !== 'applied');
    const applied = entries.filter(item => item.status === 'applied');
    refs.empty.hidden = unresolved.length > 0;
    refs.appliedHistory.hidden = !applied.length;
    replaceIfChanged(refs.records, historyKey, () => unresolved.reverse().map(recordRow));
    replaceIfChanged(refs.appliedRecords, historyKey, () => applied.reverse().map(recordRow));
  }

  function paintHistoric() {
    const version = versions().find(item => item.generation === historic);
    const before = versions().find(item => item.generation === historic - 1);
    const snapshot = hasBody(version) ? version : current()?.generation === historic ? current() : null;
    if (hasBody(snapshot)) refs.historicReader.setSource(snapshot.source, `${projectId}:${historic}:${snapshot.revision}`);
    paintVersionFacts(refs.historicFacts, version ?? current());
    refs.historicLabel.textContent = `${versionName(historic)} · ${current()?.generation === historic ? '当前生效' : '历史只读'}`;
    refs.historicCompare.hidden = !hasBody(before) || !hasBody(version);
    refs.historicCompare.textContent = comparison ? '返回该版正文' : '与上一版对比';
    refs.historicReader.element.hidden = comparison; refs.historicDiff.hidden = !comparison;
    if (comparison && hasBody(before) && hasBody(version)) replaceIfChanged(refs.historicDiff, version.revision + ':' + before.revision, () => [
      node('h3', `${versionName(before.generation)} → ${versionName(version.generation)}`), sourceDiffView(sourceDifference(before.source, version.source))
    ]);
  }

  function paintVersionFacts(element, version) {
    if (!validVersion(version)) return;
    const snapshot = versions().find(item => item.generation === version.generation && item.revision === version.revision) ?? version;
    replaceIfChanged(element, JSON.stringify([version.generation, version.revision, snapshot.changeId, snapshot.at]), () => [facts([
      ['输入版本', versionName(version.generation)], ['版本标识', version.revision], ['变更编号', snapshot.changeId], ['时间', dateLabel(snapshot.at)]
    ])]);
  }

  function paintResult() {
    const item = selected(), state = current();
    const verified = published(item), matching = appliedDraft(), plan = getContext()?.planning;
    const running = plan?.generation === state?.generation && plan.active;
    refs.resultTitle.textContent = verified ? `需求版本 v${state.generation} 已生效` : '当前应用结果待核对';
    refs.resultReason.textContent = item?.reason ?? '';
    replaceIfChanged(refs.resultInfo, JSON.stringify([state, item?.id, plan]), () => [
      facts([['当前需求', state?.source?.filename], ['下游状态', plan?.generation === state?.generation ? plan.label : '尚未重新规划，新规格与计划待生成。'],
        ['上一版本', verified ? versionName(item.generation) + ' · 可在版本记录查看' : '']])
    ]);
    refs.replan.hidden = typeof onReplan !== 'function';
    refs.replan.disabled = !!action || loading || !matching || Boolean(running);
    refs.resultHint.textContent = running ? '重新规划已启动，接下来需确认新规格与计划。'
      : matching ? '重新规划沿用工作台已选模式与用量规则。' : '可核对当前版本和本地草稿后继续。';
  }

  function render() {
    if (!refs || destroyed) return;
    const valid = hasBody(current());
    refs.status.textContent = !projectId ? '请先选择项目，再查看或提出需求变更。' : valid ? data.capabilities?.reason ?? ''
      : loading ? '正在读取需求输入版本…' : '尚未取得当前需求，请刷新核对。';
    refs.status.hidden = !refs.status.textContent;
    refs.error.hidden = !error; refs.error.textContent = error;
    refs.notice.hidden = !notice && !draft.uncertain;
    refs.notice.textContent = notice || '上次保存结果尚不确定。可刷新核对，并用同一请求编号重试相同草稿。';
    paintBand();
    for (const [key, tab] of Object.entries(refs.tabs)) {
      tab.disabled = !valid;
      tab.setAttribute('aria-pressed', String(view === key || view === 'historic' && key === 'history'));
    }
    refs.reader.element.hidden = !valid || view !== 'read';
    refs.history.hidden = !valid || view !== 'history';
    refs.historic.hidden = !valid || view !== 'historic';
    refs.work.hidden = !valid || view !== 'work';
    if (!valid) return;
    if (view === 'read') {
      refs.reader.setSource(current().source, `${projectId}:${current().generation}:${current().revision}`);
      paintVersionFacts(refs.readFacts, current());
    }
    if (view === 'history') paintHistory();
    if (view === 'historic') paintHistoric();
    if (view !== 'work') return;
    if (phase === 'resume') phase = appliedDraft() ? 'result' : savedDraft() ? 'record' : 'edit';
    if (phase === 'record' && !selected()) {
      refs.reviewTitle.textContent = '核对变更记录';
      refs.reviewBadge.textContent = '记录待核对';
      refs.reviewBadge.dataset.state = 'applying';
      refs.reviewBasis.textContent = '';
      replaceIfChanged(refs.reviewBody, 'missing-record', () => []);
      refs.reviewHint.textContent = '暂未取得所选记录，请刷新核对。';
      refs.save.hidden = true; refs.apply.hidden = true;
      refs.checkApply.hidden = false; refs.backHistory.hidden = false;
    }
    refs.edit.element.hidden = phase !== 'edit';
    refs.review.hidden = phase !== 'review' && phase !== 'record';
    refs.result.hidden = phase !== 'result';
    if (phase === 'edit') paintEditor();
    else if (phase === 'result') paintResult();
    else if (phase !== 'record' || selected()) paintReview();
  }

  function reconcileDraft() {
    const state = current();
    if (!hasBody(state)) return;
    if (!draft.baseRevision) initializeDraft({ preserveFeature: true });
    // Only legacy browser drafts with no generation may acquire it by matching the revision.
    if (draft.baseRevision === state.revision && draft.baseGeneration == null) draft.baseGeneration = state.generation;
    if (draft.featureReceipt === undefined) {
      const base = baseline()?.source;
      if (base) {
        const block = featureBlock(draft);
        draft.featureReceipt = block && draft.content.includes(block) && !base.content.includes(block) ? block : null;
      }
    }
    if (!selected() && draft.requestKey) {
      const existing = changes().find(item => itemMatches(item));
      if (existing) draft.selectedId = existing.id;
    }
  }

  function applicationKey(item) {
    return JSON.stringify([item.id, item.baseRevision, item.generation, item.sourceRevision]);
  }

  function applicationFor(item) {
    return item ? applications.get(applicationKey(item)) : undefined;
  }

  async function confirmApplications() {
    for (const intent of applications.values()) {
      if (!isCurrent(intent) || intent.notified || dataRead <= intent.readFloor || !hasBody(current())) continue;
      const item = changes().find(change => change.id === intent.id);
      if (item?.baseRevision !== intent.baseRevision || item.generation !== intent.generation || item.sourceRevision !== intent.sourceRevision) continue;
      if (!published(item)) {
        if (intent.needsRead && dataRead > intent.failureReadFloor && ['pending', 'apply_interrupted'].includes(item.status)) intent.needsRead = false;
        continue;
      }
      // A readback can race the POST or another poll. Consume the notification before any await.
      intent.notified = true; intent.needsRead = false;
      if (action?.application === intent) action = null;
      if (error === intent.lastError) error = '';
      notice = '';
      const showingResult = view === 'work' && phase === 'record' && draft.selectedId === item.id;
      const focusResult = showingResult && refs.review.contains(document.activeElement);
      if (showingResult) phase = 'result';
      render();
      if (focusResult) refs.resultTitle.focus({ preventScroll: true });
      try { await onApplied(item); }
      catch { if (isCurrent(intent)) { report(new Error('需求已应用，项目列表刷新未完成，请刷新页面核对。')); render(); } }
    }
  }

  async function refresh() {
    if (!mounted || destroyed) return false;
    syncContext(); clearTimeout(timer);
    if (!projectId) { render(); return false; }
    const token = { projectId, epoch, read: ++readId };
    loading = true; render();
    try {
      const response = await api(basePath(), { cache: 'no-store' });
      if (!isCurrent(token) || token.read !== readId) return false;
      if (!response || !Array.isArray(response.changes)) throw new Error('变更状态格式不完整，请刷新核对。');
      data = response; dataRead = token.read;
      reconcileDraft(); persist(); render(); await confirmApplications();
      return true;
    } catch (failure) {
      if (isCurrent(token) && token.read === readId) {
        if (data) data = { ...data, capabilities: null };
        report(failure); render();
      }
      return false;
    } finally {
      if (isCurrent(token) && token.read === readId) {
        loading = false; render(); schedule();
        if (dataRead === token.read) { try { onReady({ projectId }); } catch { /* Layout feedback does not alter source facts. */ } }
      } else if (!destroyed && syncContext()) { render(); void refresh(); }
    }
  }

  function begin(kind) {
    const token = { projectId, epoch, kind };
    action = token; error = ''; notice = ''; render();
    return token;
  }

  function finish(token) {
    if (isCurrent(token) && action === token) { action = null; render(); schedule(); }
    else if (!destroyed && syncContext()) { render(); void refresh(); }
  }

  async function parse(file) {
    if (!prepared() || action || stale()) return;
    importCandidate = null; refs.edit.files.open = true;
    const token = begin('parse'), startEdits = edits;
    try {
      const payload = await filePayload(file);
      if (!isCurrent(token)) return;
      const { source } = await api(`${basePath()}/parse`, { method: 'POST', body: JSON.stringify(payload) });
      if (!isCurrent(token)) return;
      if (!validSource(source) || source.filename.length > INPUT_LIMITS.filename || source.content.length > INPUT_LIMITS.content) throw new Error('文件解析结果无效，原草稿已保留。');
      if (startEdits !== edits || stale()) throw new Error('解析期间草稿或当前版本已变化，原草稿已保留。');
      importCandidate = { source, edits };
    } catch (failure) { if (isCurrent(token)) report(failure); }
    finally { finish(token); }
  }

  function acceptImport() {
    if (!prepared() || action) return;
    const candidate = importCandidate; importCandidate = null;
    if (!candidate || candidate.edits !== edits || stale()) { notice = '草稿或当前版本已变化，可重新解析文件。'; render(); return; }
    draft.filename = candidate.source.filename; draft.content = candidate.source.content; draft.featureReceipt = null;
    clearRequest(); edits++; fillForm(); persist(); refs.edit.files.open = false;
    error = ''; notice = '文件已导入到草稿。接下来可以核对改动。'; render(); refs.edit.inputs.content.focus({ preventScroll: true });
  }

  async function save() {
    if (!prepared() || action || phase !== 'review' || saveProblem()) return;
    const token = begin('save');
    const body = { baseRevision: draft.baseRevision, source: { filename: draft.filename, content: draft.content }, reason: draft.reason, kind: draft.kind };
    const signature = JSON.stringify(body);
    if (draft.requestBody !== signature || !draft.requestKey) { draft.requestBody = signature; draft.requestKey = crypto.randomUUID(); }
    const requestKey = draft.requestKey;
    draft.uncertain = true; persist();
    try {
      const { change } = await api(basePath(), { method: 'POST', body: JSON.stringify({ ...body, requestKey }) });
      if (!isCurrent(token)) return;
      if (typeof change?.id !== 'string') throw new Error('保存结果不完整，请刷新核对。');
      draft.selectedId = change.id;
      if (draft.requestKey === requestKey) draft.uncertain = false;
      persist();
      await refresh();
      if (!isCurrent(token)) return;
      if (changes().some(item => item.id === change.id)) {
        draft.selectedId = change.id; persist();
        if (view === 'work' && phase === 'review') { phase = 'record'; render(); refs.reviewTitle.focus(); }
      } else notice = '已取得保存回执。请刷新核对待应用记录。';
    } catch (failure) {
      if (isCurrent(token)) {
        if (draft.requestKey === requestKey) { draft.uncertain = !Number.isInteger(failure?.status) || failure.status >= 500; persist(); }
        report(failure);
      }
    } finally { finish(token); }
  }

  async function apply() {
    if (!prepared() || action || phase !== 'record') return;
    const item = selected();
    if (applyProblem(item)) return;
    const token = begin('apply'), key = applicationKey(item);
    const intent = { projectId, epoch, id: item.id, baseRevision: item.baseRevision, generation: item.generation,
      sourceRevision: item.sourceRevision, readFloor: readId, notified: false, needsRead: false };
    applications.set(key, intent); token.application = intent;
    let verifiedRead = false;
    try {
      await api(`${basePath()}/${encodeURIComponent(item.id)}/apply`, { method: 'POST', body: JSON.stringify({ baseRevision: item.baseRevision, generation: item.generation }) });
      if (!isCurrent(token)) return;
      verifiedRead = await refresh();
      if (isCurrent(token) && !intent.notified) throw new Error('应用结果尚未由后端当前版本确认，请刷新核对。');
    } catch (failure) {
      if (!isCurrent(token) || intent.notified) return;
      if (!verifiedRead && (!Number.isInteger(failure?.status) || failure.status >= 500)) {
        intent.needsRead = true; intent.failureReadFloor = readId;
      }
      report(failure); intent.lastError = error;
    } finally { finish(token); }
  }

  async function replan() {
    if (!prepared() || action || loading || phase !== 'result' || typeof onReplan !== 'function') return;
    const item = appliedDraft();
    if (!item) return;
    const token = begin('replan');
    try { await onReplan({ projectId, changeId: item.id, revision: current().revision, generation: current().generation }); }
    catch (failure) { if (isCurrent(token)) report(failure); }
    finally { finish(token); }
  }

  return Object.freeze({
    mount(element) {
      if (mounted || destroyed || !element?.append) throw new Error('需求变更面板只能挂载一次。');
      refs = buildSourceChangesView({ refresh, navigate, next: () => nextAction().run(), editDraft, setMode, edit, review: reviewDraft, save, apply, replan,
        fillSample, anotherFeature, addFeature, parse, acceptImport, refreshView: render, cancelImport: () => { importCandidate = null; render(); },
        loadCurrent, compareBase: () => { comparison = !comparison; render(); }, compareVersion: () => { comparison = !comparison; render(); } }, KINDS);
      element.append(refs.root); mounted = true;
      return refresh();
    },
    refresh,
    openFeature: options => setMode(true, options),
    closeFeature: options => setMode(false, options),
    destroy() {
      persist(); destroyed = true; mounted = false; epoch++; readId++;
      action = null; applications.clear(); clearTimeout(timer); refs?.root.remove(); refs = null;
    }
  });
}
