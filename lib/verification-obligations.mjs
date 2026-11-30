// Only explicit, approved repository constraints can use independent artifact proof.
export function approvedVerificationObligations(spec, engineering) {
  const requirements = spec.requirements ?? [];
  const routes = engineering.proposal.routes;
  const views = engineering.proposal.views;
  const paths = [...new Set(engineering.proposal.tasks.flatMap(task => task.writePaths))].sort();
  const artifacts = [], drag = [];
  for (const requirement of requirements) {
    const { id, title, description, acceptance, kind, sourceQuote } = requirement;
    const corpus = [title, description, sourceQuote, ...acceptance].join('\n');
    if (/拖拽|drag.and.drop/iu.test(title) && views.some(view => view.requirementIds.includes(id))) drag.push(id);
    if (kind !== 'constraint' || [...routes, ...views].some(item => item.requirementIds.includes(id))) continue;
    let artifact;
    if (/目录结构|模块划分|工程结构/u.test(title) && /目录|模块/u.test(corpus) && /README/iu.test(corpus) && /分离|职责/u.test(corpus)) {
      artifact = { kind: 'layout', readme: 'README.md', paths: paths.filter(file => /^(?:src|public|migrations)\//u.test(file)) };
    } else if (/README/iu.test(title) && /启动|npm start/iu.test(corpus) && /结构|目录|技术/u.test(corpus)) {
      artifact = { kind: 'readme', path: 'README.md' };
    } else if (/测试/u.test(title) && /自动化测试|编写必要的测试|测试可执行/u.test(corpus) && /通过|执行/u.test(corpus)) {
      artifact = { kind: 'node-tests', paths: paths.filter(file => /^tests\/[^/]+\.test\.mjs$/u.test(file)) };
    } else if (/完整.{0,8}交付|完整开发流程/u.test(title) && /可.{0,3}运行.{0,6}完整|完整.{0,6}可运行/u.test(corpus)
      && /从需求分析.{0,30}测试验收/u.test(corpus)) {
      artifact = { kind: 'delivery', paths };
    }
    if (artifact) artifacts.push({ id: 'source-proof-' + (artifacts.length + 1), type: 'artifact', requirementIds: [id], dependsOn: [], artifact });
  }
  return { artifacts, drag };
}

export function verifiedDragResultId(browser, id) {
  const steps = Array.isArray(browser?.steps) ? browser.steps : [];
  for (const [index, step] of steps.entries()) {
    if (step?.op !== 'drag' || !Array.isArray(step.requirementIds) || !step.requirementIds.includes(id)) continue;
    let before, after;
    for (let offset = index - 1; offset >= 0; offset--) {
      const other = steps[offset];
      if (other?.session !== step.session || !other) continue;
      if (['goto', 'drag', 'click', 'fill', 'select', 'createWithDelayedLoad'].includes(other.op)) break;
      if (other.op === 'text' && other.testId === step.targetTestId && Array.isArray(other.requirementIds) && other.requirementIds.includes(id)) { before = other.value; break; }
    }
    for (const other of steps.slice(index + 1)) {
      if (other?.session !== step.session || !other) continue;
      if (['goto', 'drag', 'click', 'fill', 'select', 'createWithDelayedLoad'].includes(other.op)) break;
      if (other.op === 'containsItem' && typeof step.sourceText === 'string' && other.testId === step.targetTestId
        && other.itemTestId === step.testId && other.value === step.sourceText
        && Array.isArray(other.requirementIds) && other.requirementIds.includes(id)) return other.id;
      if (other.op === 'text' && other.testId === step.targetTestId && Array.isArray(other.requirementIds) && other.requirementIds.includes(id)) { after = other; break; }
    }
    if (typeof before === 'string' && typeof after?.value === 'string' && before !== after.value
      && (step.sourceText === undefined || !before.includes(step.sourceText) && after.value.includes(step.sourceText))) return after.id;
  }
  return null;
}

export function missingVerifiedDrags(browser, ids = []) {
  return ids.filter(id => !verifiedDragResultId(browser, id));
}

export function browserDragRequirementIds(browser) {
  const steps = Array.isArray(browser?.steps) ? browser.steps : [];
  const actions = steps.filter(step => step?.op === 'drag' && Array.isArray(step.requirementIds));
  return [...new Set(actions.flatMap(step => step.requirementIds.length === 1
    ? step.requirementIds : step.requirementIds.filter(id => verifiedDragResultId(browser, id))))];
}

export function verifiedItemOrderResultId(browser, id) {
  const sessions = new Map();
  for (const step of Array.isArray(browser?.steps) ? browser.steps : []) {
    if (!step || typeof step.session !== 'string') continue;
    const previous = sessions.get(step.session);
    const covers = Array.isArray(step.requirementIds) && step.requirementIds.includes(id);
    if (step.op === 'itemOrder' && covers && Array.isArray(step.values) && step.values.length >= 2) {
      if (previous?.changed && previous.check.testId === step.testId && previous.check.itemTestId === step.itemTestId
        && previous.check.values.length === step.values.length && previous.check.values.every(value => step.values.includes(value))
        && previous.check.values.some((value, index) => value !== step.values[index])) return step.id;
      sessions.set(step.session, { check: step, changed: false });
    } else if (previous && ['select', 'click'].includes(step.op) && covers && !previous.changed) {
      previous.changed = true;
    } else if (['goto', 'fill', 'select', 'click', 'drag'].includes(step.op)) sessions.delete(step.session);
  }
  return null;
}

export function missingViewportProofs(browser, requirements) {
  const covered = new Set((Array.isArray(browser?.steps) ? browser.steps : [])
    .filter(step => step?.op === 'fitsViewport' && Array.isArray(step.requirementIds)).flatMap(step => step.requirementIds));
  return requirements.filter(requirement => /响应式|responsive/iu.test(requirement.title ?? requirement.text?.split('\n', 1)[0] ?? '')
    && !covered.has(requirement.id)).map(requirement => requirement.id);
}
