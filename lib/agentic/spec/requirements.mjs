// Shared by the controller, the offline Studio preview and the command line.
// A baseline is data only. No templates, prompts or code supplied by the project run here.
export function toRequirementsSpec(meeting) {
  const prd = meeting.prd;
  return {
    schema: 'taskflow.srs.v1',
    title: prd.projectTitle || '未命名项目',
    summary: prd.executiveSummary || '',
    source: { mode: meeting.mode || 'discussion', round: meeting.round ?? 1, prdHash: meeting.prdHash ?? null },
    roles: prd.roles ?? [],
    personas: prd.personas ?? [],
    functional: prd.inScope ?? [],
    scenarios: prd.scenarios ?? [],
    quality: prd.nonFunctionalRequirements ?? [],
    acceptance: prd.acceptanceCriteria ?? [],
    exclusions: prd.outOfScope ?? [],
    decisions: prd.decisions ?? [],
    openIssues: prd.openIssues ?? [],
  };
}

export const specJson = record => JSON.stringify(record, null, 2) + '\n';

function assertList(items, name, pattern, ...textKeys) {
  if (!Array.isArray(items)) throw new Error('需求规格缺少列表 ' + name);
  const seen = new Set();
  for (const row of items) {
    if (typeof row?.id !== 'string' || !pattern.test(row.id)) throw new Error(name + '编号无效');
    if (seen.has(row.id)) throw new Error(name + '编号重复 ' + row.id);
    seen.add(row.id);
    for (const key of textKeys) {
      if (typeof row[key] !== 'string' || !row[key].trim()) throw new Error(name + '缺少内容 ' + row.id + ' · ' + key);
    }
  }
}

function validate(srs) {
  if (srs?.schema !== 'taskflow.srs.v1' || typeof srs.title !== 'string' || !srs.title.trim()) {
    throw new Error('需要 taskflow.srs.v1 需求规格和项目名称');
  }
  assertList(srs.functional, '功能需求', /^PRD-\d+$/u, 'requirement');
  if (!srs.functional.length) throw new Error('请先补充至少一条功能需求');
  assertList(srs.scenarios, '使用场景', /^SCN-\d+$/u, 'title');
  assertList(srs.acceptance, '验收标准', /^AC-\d+$/u, 'given', 'when', 'then');
  assertList(srs.quality, '非功能需求', /^NFR-\d+$/u, 'requirement');
  assertList(srs.personas, '用户画像', /^PER-\d+$/u);
  validateReferences(srs);
}

function validateReferences(srs) {
  for (const item of [...srs.functional, ...srs.quality, ...srs.acceptance]) {
    for (const key of ['sourceIds', 'personaIds', 'relatedPrdIds']) {
      const list = item[key] ?? [];
      if (!Array.isArray(list) || list.some(id => typeof id !== 'string')) throw new Error(item.id + ' 引用格式无效');
    }
  }
  for (const row of srs.scenarios) {
    if (!Array.isArray(row.steps) || !Array.isArray(row.relatedPrdIds) ||
        ![...row.steps, ...row.relatedPrdIds].every(s => typeof s === 'string')) {
      throw new Error(row.id + ' 的操作步骤与需求引用必须为文本列表');
    }
  }
  for (const key of ['roles', 'exclusions', 'openIssues', 'decisions']) {
    if (!Array.isArray(srs[key])) throw new Error('需求规格缺少列表 ' + key);
    const isText = key === 'roles' || key === 'exclusions';
    if (srs[key].some(item => isText ? typeof item !== 'string' : !item || typeof item !== 'object' || Array.isArray(item))) {
      throw new Error('需求规格列表内容无效 ' + key);
    }
  }
}

// A logical module describes a responsibility, not a file. Neither matching
// numeric suffixes nor adjacency establish a requirement or permission link.
export function deriveDesign(srs) {
  validate(srs);
  const unresolved = srs.openIssues.map(item => [item.title, item.detail].filter(Boolean).join(' · '));
  const modules = srs.functional.map(req => ({
    id: 'MOD-' + req.id, prdId: req.id, title: req.title || req.id,
    ...(srs.source?.mode === 'source' && req.originalReqId ? { originalReqId: req.originalReqId } : {}),
    responsibility: req.requirement, priority: req.priority || null,
    sourceIds: req.sourceIds ?? [], sourceBasis: req.sourceBasis ?? '',
    personaIds: req.personaIds ?? [], serviceIds: [], acceptanceIds: [], qualityIds: [],
  }));
  const moduleByReq = new Map(modules.map(m => [m.prdId, m]));
  function resolveLinks(item, index, key) {
    const links = [];
    for (const id of new Set(item.relatedPrdIds ?? [])) {
      const component = moduleByReq.get(id);
      if (!component) unresolved.push(item.id + ' 引用了未登记的需求 ' + id);
      else {
        component[index].push(key);
        links.push(component.id);
      }
    }
    return links;
  }
  const interactions = srs.scenarios.map(scenario => {
    const moduleIds = resolveLinks(scenario, 'serviceIds', 'SVC-' + scenario.id);
    if (!moduleIds.length) unresolved.push(scenario.id + ' 尚未关联功能模块');
    const actor = srs.personas.find(p => p.id === scenario.personaId);
    if (!actor && scenario.personaId) unresolved.push(scenario.id + ' 的用户画像未登记');
    return {
      id: 'FLOW-' + scenario.id, scenarioId: scenario.id, title: scenario.title,
      personaId: actor?.id ?? null,
      actor: actor?.role || actor?.name || '', moduleIds, context: scenario.context || '',
      steps: scenario.steps, result: scenario.expectedOutcome || '',
    };
  });
  // An application service orchestrates one use case. Its dependencies are
  // unordered. Only the scenario steps imply a sequence, never the PRD IDs.
  const services = interactions.map(flow => ({
    id: 'SVC-' + flow.scenarioId, flowId: flow.id,
    entry: { personaId: flow.personaId, role: flow.actor, context: flow.context },
    requires: flow.moduleIds, result: flow.result,
  }));
  const contracts = srs.acceptance.map(item => ({
    id: 'CHECK-' + item.id, acId: item.id, precondition: item.given || '',
    trigger: item.when || '', postcondition: item.then || '',
    moduleIds: resolveLinks(item, 'acceptanceIds', item.id),
  }));
  const constraints = srs.quality.map(nfr => ({
    id: 'QUALITY-' + nfr.id, nfrId: nfr.id, category: nfr.category,
    invariant: nfr.requirement, metric: nfr.metric || '', check: nfr.testableClause || '',
    moduleIds: resolveLinks(nfr, 'qualityIds', nfr.id),
  }));
  return {
    schema: 'taskflow.design.v1', title: srs.title, summary: srs.summary, source: srs.source,
    roles: srs.roles, modules, services, interactions, contracts, constraints,
    exclusions: srs.exclusions, decisions: srs.decisions, unresolved,
  };
}

export function renderDerivedDesign(design) {
  const section = (title, rows) => ['## ' + title, '', ...(rows.length ? rows : ['需求规格未提供。']), ''];
  const linkedModules = item => item.moduleIds.length ? '　适用模块　' + item.moduleIds.join('、') : '　未指定模块';
  return [
    '# 设计规格（逻辑设计） · ' + design.title, '', design.summary || '',
    '', '程序根据需求规格生成。接口路径、数据表和部署方式由详细设计确定。', '',
    ...section('应用服务与依赖', design.services.map(s => '- ' + s.id + '　' + (s.entry.role || '未指定角色') +
      ' → ' + s.flowId + '　依赖模块　' + (s.requires.join('、') || '待核对') + '　返回　' + s.result)),
    ...section('模块与职责', design.modules.map(m =>
      '- ' + m.id + ' 「' + m.title + '」　' + m.responsibility + '　← ' + [m.prdId, ...m.sourceIds].join(' / ') +
      (m.serviceIds.length > 1 ? '　由 ' + m.serviceIds.length + ' 个服务共用' : '') +
      (m.acceptanceIds.length || m.qualityIds.length ? '　验证项 ' + [...m.acceptanceIds, ...m.qualityIds].join('、') : ''))),
    ...section('交互流程', design.interactions.map(f => '- ' + f.id + ' ' + f.title + '　' +
      [f.actor, f.context, ...f.steps, f.result].filter(Boolean).join(' → ') + '　' + f.moduleIds.join(' / '))),
    ...section('行为契约', design.contracts.map(c => '- ' + c.acId + '　前提「' + c.precondition +
      '」　触发「' + c.trigger + '」　预期「' + c.postcondition + '」' + linkedModules(c))),
    ...section('质量约束', design.constraints.map(c =>
      '- ' + [c.nfrId, c.category, c.invariant, c.metric, c.check].filter(Boolean).join('　') + linkedModules(c))),
    ...section('设计决策', design.decisions.map(d => '- ' + [d.topic, d.resolution, d.rationale].filter(Boolean).join(' · '))),
    ...section('范围外', design.exclusions.map(line => '- ' + line)),
    ...section('待澄清', design.unresolved.length ? design.unresolved.map(line => '- ' + line) : ['暂无记录。']),
  ].join('\n');
}
