import { createSourceReader, sourceDisclosure as disclosure, sourceElement as node } from './source-change-text.js';

const button = (label, click, primary = false) => {
  const element = node('button', label, primary ? 'sc-primary' : '');
  element.type = 'button';
  element.addEventListener('click', click);
  return element;
};

const label = (title, field) => {
  const element = node('label');
  element.append(node('span', title), field);
  return element;
};

function heading(text) {
  const element = node('h3', text);
  element.tabIndex = -1;
  return element;
}

function footer(note, ...actions) {
  const element = node('footer', null, 'sc-footer');
  const buttons = node('div', null, 'sc-actions');
  buttons.append(...actions); element.append(note, buttons);
  return element;
}

function editorView(actions, kinds) {
  const element = node('section', null, 'sc-edit');
  const title = heading('编辑需求变更'), basis = node('p', null, 'sc-muted'), modes = node('div', null, 'sc-segment');
  const direct = button('直接修改需求', () => actions.setMode(false)), featureMode = button('新增功能', () => actions.setMode(true));
  modes.setAttribute('aria-label', '编辑方式'); modes.append(direct, featureMode);
  const sample = button('试填示例', actions.fillSample), editHead = node('div', null, 'sc-head');
  editHead.append(title, sample);
  const stale = node('div', null, 'sc-note sc-warning'), staleText = node('p'), staleDiff = node('div');
  const compareBase = button('对照新旧版本', actions.compareBase), load = button('基于当前版本重新编辑', actions.loadCurrent);
  const staleActions = node('div', null, 'sc-actions'); staleActions.append(compareBase, load);
  stale.append(staleText, staleActions, staleDiff);
  const retained = disclosure('查看保留的旧草稿', node('div'));

  const content = node('textarea', null, 'sc-source'), filename = node('input'), reason = node('textarea'), kind = node('select');
  kind.setAttribute('aria-label', '变更分类');
  content.maxLength = 100000; content.rows = 9; content.required = true;
  filename.maxLength = 160; filename.required = true;
  reason.maxLength = 5000; reason.rows = 2; reason.required = true;
  reason.placeholder = '比如补充导出范围和角色限制';
  for (const [value, title] of Object.entries(kinds)) {
    const option = node('option', title); option.value = value; kind.append(option);
  }
  const file = node('input'); file.type = 'file'; file.accept = '.md,.txt,.docx';
  file.setAttribute('aria-label', '选择需求文件');
  const parse = button('解析文件', () => actions.parse(file.files[0])), drop = node('div', null, 'sc-drop');
  drop.append(node('p', '选择或拖入 MD / TXT / DOCX，最大 3 MiB', 'sc-muted'), file, parse);
  drop.addEventListener('dragover', event => event.preventDefault());
  drop.addEventListener('drop', event => {
    event.preventDefault();
    actions.parse(event.dataTransfer?.files?.[0]);
  });
  const imported = node('div', null, 'sc-import-preview'), importedTitle = node('strong');
  const parsedContent = node('pre', null, 'sc-raw');
  const importActions = node('div', null, 'sc-actions');
  const confirmImport = button('确认导入到草稿', actions.acceptImport, true);
  importActions.append(button('取消导入', actions.cancelImport), confirmImport);
  imported.append(importedTitle, disclosure('查看解析后的正文', parsedContent),
    node('p', '确认后用该文件替换草稿的文件名和正文。', 'sc-muted'), importActions);
  const files = disclosure('导入或修改文件名', label('需求文件名', filename), drop, imported);
  const count = node('span'), directHint = node('p', null, 'sc-source-hint sc-muted');
  directHint.append(node('span', '可修改几段，也可整篇替换。'), count);
  const leftover = node('p', '还有一份功能表单待加入。切回「新增功能」可继续填写。', 'sc-muted');
  const directForm = node('div', null, 'sc-full-editor'); directForm.append(label('需求正文', content), directHint, leftover, files);

  const featureName = node('input'), featureDescription = node('textarea'), featureAcceptance = node('textarea');
  featureName.maxLength = 200; featureDescription.maxLength = 10000; featureAcceptance.maxLength = 10000;
  featureName.placeholder = '比如导出工单列表'; featureDescription.placeholder = '谁可以用这个功能？可以完成什么？';
  featureAcceptance.placeholder = '比如导出的工单与当前筛选条件一致。';
  featureDescription.rows = 3; featureAcceptance.rows = 3;
  for (const field of [featureName, featureDescription, featureAcceptance]) field.required = true;
  const feature = node('section', null, 'sc-feature'), featureEntry = node('div');
  feature.setAttribute('aria-label', '新增功能说明');
  const featurePreview = node('pre', null, 'sc-raw'); featurePreview.setAttribute('aria-label', '功能追加预览');
  const featureMerged = node('pre', null, 'sc-raw');
  const featureMergedDetails = disclosure('查看加入后的完整正文', featureMerged);
  featureMergedDetails.addEventListener('toggle', () => { if (featureMergedDetails.open) actions.refreshView(); });
  const featureDetails = disclosure('查看这次追加的内容', featurePreview, featureMergedDetails);
  const featureHint = node('p', null, 'sc-muted'); featureHint.id = 'source-feature-hint';
  const add = button('加入需求草稿', actions.addFeature); add.setAttribute('aria-describedby', featureHint.id);
  featureEntry.append(label('功能名称', featureName), label('功能说明', featureDescription), label('功能验收条件（每行一条）', featureAcceptance),
    featureDetails, footer(featureHint, add));
  const featureAdded = node('div', null, 'sc-note sc-info'), addedMessage = node('p'), addedActions = node('div', null, 'sc-actions');
  const another = button('填写另一个功能', actions.anotherFeature);
  addedActions.append(another, button('打开合并后的正文', () => actions.setMode(false)));
  featureAdded.append(node('strong', '功能已加入草稿'), addedMessage, addedActions);
  feature.append(featureEntry, featureAdded);

  const fields = node('div', null, 'sc-fields');
  fields.append(label('变更原因', reason), label('变更分类', kind));
  const reviewHint = node('p', null, 'sc-muted'), review = button('核对本次改动', actions.review, true);
  reviewHint.id = 'source-review-hint'; review.setAttribute('aria-describedby', reviewHint.id);
  element.append(editHead, basis, stale, modes, feature, directForm, fields, retained, footer(reviewHint, review));
  const inputs = { filename, content, reason, kind, featureName, featureDescription, featureAcceptance };
  for (const [name, input] of Object.entries(inputs)) input.addEventListener('input', () => actions.edit(name, input.value));
  return { element, title, basis, direct, featureMode, sample, stale, staleText, compareBase, load, staleDiff, retained,
    directForm, inputs, file, parse, files, imported, importedTitle, parsedContent, confirmImport, count, leftover,
    feature, featureEntry, featureDetails, featurePreview, featureMerged, featureMergedDetails, featureHint, add, featureAdded, addedMessage, another, reviewHint, review };
}

export function buildSourceChangesView(actions, kinds) {
  const root = node('section', null, 'source-changes sc-workbench');
  root.setAttribute('aria-label', '需求输入变更');
  const header = node('div', null, 'sc-band'), version = node('div', null, 'sc-version'), badges = node('div', null, 'sc-version');
  const actionsRow = node('div', null, 'sc-actions');
  const refresh = button('刷新状态', actions.refresh), readAction = button('编辑需求', actions.next, true);
  actionsRow.append(refresh, readAction); header.append(version, badges, actionsRow);
  const nav = node('nav', null, 'sc-nav'); nav.setAttribute('aria-label', '需求工作区');
  const tabs = Object.fromEntries(Object.entries({ read: '当前需求', work: '本次变更', history: '版本记录' }).map(([key, title]) => {
    const tab = button(title, () => actions.navigate(key)); tab.dataset.sourceView = key; nav.append(tab);
    return [key, tab];
  }));
  const status = node('p', null, 'sc-muted sc-panel-status'), feedback = node('div', null, 'sc-feedback');
  const error = node('p', null, 'sc-note sc-error'), notice = node('p', null, 'sc-note sc-info');
  status.setAttribute('role', 'status'); error.setAttribute('role', 'alert'); notice.setAttribute('role', 'status');
  feedback.append(error, notice);
  const reader = createSourceReader(), historicReader = createSourceReader(), historic = node('section');
  const readFacts = node('div'), historicFacts = node('div');
  reader.element.append(disclosure('版本与来源详情', readFacts));
  historicReader.element.append(disclosure('版本与来源详情', historicFacts));
  const historicTools = node('div', null, 'sc-head'), historicLabel = node('strong'), historicActions = node('div', null, 'sc-actions');
  const historicCompare = button('与上一版对比', actions.compareVersion), historicDiff = node('div');
  historicActions.append(button('返回版本记录', () => actions.navigate('history')), historicCompare);
  historicTools.append(historicLabel, historicActions); historic.append(historicTools, historicReader.element, historicDiff);
  const history = node('section', null, 'sc-history sc-work'), versions = node('ol', null, 'sc-history-list');
  const records = node('ol', null, 'sc-history-list'), empty = node('p', '暂无未生效的变更。', 'sc-muted');
  const appliedRecords = node('ol', null, 'sc-history-list');
  const appliedHistory = disclosure('查看已应用的记录', appliedRecords);
  history.append(heading('版本记录'), node('h4', '输入版本'), versions, node('h4', '未生效的变更'), records, empty, appliedHistory);

  const edit = editorView(actions, kinds);
  const work = node('div', null, 'sc-work'), review = node('section', null, 'sc-review');
  const reviewHead = node('div', null, 'sc-head'), reviewTitle = heading('核对本次改动'), reviewBadge = node('span', null, 'sc-badge');
  reviewHead.append(reviewTitle, reviewBadge);
  const reviewBasis = node('p', null, 'sc-muted'), reviewBody = node('div'), reviewHint = node('p', null, 'sc-muted');
  const backEdit = button('返回编辑', actions.editDraft), save = button('保存为待应用变更', actions.save, true);
  const apply = button('应用为新需求版本', actions.apply, true), checkApply = button('核对应用结果', actions.refresh, true);
  apply.disabled = true;
  const backHistory = button('返回版本记录', () => actions.navigate('history'));
  reviewHint.id = 'source-publish-hint'; apply.setAttribute('aria-describedby', reviewHint.id);
  review.append(reviewHead, reviewBasis, reviewBody, footer(reviewHint, backEdit, backHistory, save, apply, checkApply));
  const result = node('section', null, 'sc-result'), success = node('div', null, 'sc-success');
  const resultTitle = heading('需求版本已生效'), resultReason = node('p'), resultInfo = node('div'), resultHint = node('p', null, 'sc-muted');
  const replan = button('重新规划', actions.replan, true);
  replan.disabled = true;
  success.append(resultTitle, resultReason);
  result.append(success, resultInfo, footer(resultHint, button('阅读新版本', () => actions.navigate('read')), button('编辑下一版', actions.editDraft), replan));
  work.append(edit.element, review, result);
  root.append(header, nav, status, feedback, reader.element, work, history, historic);
  return { root, version, badges, refresh, readAction, tabs, status, error, notice, reader, readFacts, historic, historicReader, historicFacts, historicLabel,
    historicCompare, historicDiff, history, versions, records, empty, appliedHistory, appliedRecords, work, edit, review, reviewTitle, reviewBadge, reviewBasis, reviewBody, reviewHint,
    backEdit, save, apply, checkApply, backHistory, result, resultTitle, resultReason, resultInfo, resultHint, replan };
}
