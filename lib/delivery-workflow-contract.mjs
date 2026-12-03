import { createHash } from 'node:crypto';

const idPattern = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u;
const validId = value => typeof value === 'string' && idPattern.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const hasText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;
const unique = values => new Set(values).size === values.length;
const validIds = (values, allowed, required = true) => Array.isArray(values)
  && (!required || values.length > 0) && unique(values) && values.every(id => allowed.has(id));
export function isExplicitNonFinding(message) {
  return typeof message === 'string' && /占位.{0,12}(?:不报告|忽略)|placeholder.{0,24}(?:do not report|ignore)|this (?:entry|item) is not a (?:defect|finding)/iu.test(message);
}

export const workflowError = (code, message) => Object.assign(new Error(message), { code });

export function freezeDeliveryDesign(raw, source) {
  const { summary, requirements, tasks } = raw ?? {};
  const invalid = message => { throw workflowError('design_invalid', message); };
  if (!hasText(summary, 2000) || !Array.isArray(requirements) || !requirements.length || requirements.length > 48
    || !Array.isArray(tasks) || !tasks.length || tasks.length > 6) invalid('设计需要实施摘要、原文需求和一至六项可独立启动的任务。');
  const requirementsById = new Set();
  const obligations = requirements.map(item => {
    const { id, sourceQuote, criterion } = item ?? {};
    if (!validId(id) || requirementsById.has(id) || !hasText(sourceQuote, 1500)
      || !source.includes(sourceQuote) || !hasText(criterion, 1000)) invalid('每条设计需求需要唯一编号、原文逐字引用和可观察的验收条件。');
    requirementsById.add(id);
    return { id, sourceQuote, criterion };
  });
  const earlier = new Set();
  const coverage = new Set();
  const schedule = tasks.map(task => {
    const { id, title, requirementIds, dependsOn } = task ?? {};
    if (!validId(id) || earlier.has(id) || !hasText(title, 200)
      || !validIds(requirementIds, requirementsById) || !validIds(dependsOn, earlier, false)) {
      invalid('任务必须关联有效需求，前置任务须已出现在执行顺序中。');
    }
    earlier.add(id);
    for (const requirement of requirementIds) coverage.add(requirement);
    return { id, title, requirementIds: [...requirementIds], dependsOn: [...dependsOn] };
  });
  if (coverage.size !== obligations.length) invalid('存在没有实现任务的设计需求。');
  const design = { summary, requirements: obligations, tasks: schedule };
  return { ...design, revision: digest(JSON.stringify(design)) };
}

export function bindDeliveryReview(raw, { files, candidateCommit, sourceHash, requirementIds, openIssues = [] }) {
  const invalid = message => { throw workflowError('review_evidence_invalid', message); };
  if (!Array.isArray(raw?.issues) || raw.issues.length > 30 || !Array.isArray(raw.resolutions)
    || raw.resolutions.length !== openIssues.length) invalid('独立审查必须逐条处置此前的开放问题，并提供当前提交的确切源码证据。');
  const prior = new Map(openIssues.map(issue => [issue.id, issue]));
  const remainingIds = new Set(prior.keys());
  const sources = new Map(files.map(file => [file.path, file.content.replace(/\r\n/gu, '\n').split('\n')]));
  function anchor(candidate) {
    const { file, line, excerpt, message } = candidate ?? {};
    const lines = sources.get(file);
    if (!lines || !hasText(excerpt, 600) || !hasText(message, 1000)) {
      invalid('审查意见缺少当前候选准确的路径、逐字源码和影响。');
    }
    const quote = excerpt.trim();
    let offset = Number.isSafeInteger(line) && line > 0 ? line - 1 : -1;
    if (lines[offset]?.trim() !== quote) {
      offset = -1;
      for (const [index, source] of lines.entries()) {
        if (source.trim() !== quote) continue;
        if (offset !== -1) invalid('审查引用的逐字源码在此文件内重复，请提供匹配的准确行号。');
        offset = index;
      }
      if (offset === -1) invalid('审查引用的逐字源码未出现在当前候选的指定文件中。');
    }
    return { file, line: offset + 1, excerpt: quote, message };
  }
  const resolutions = raw.resolutions.map(item => {
    if (!remainingIds.delete(item?.id) || !['resolved', 'open'].includes(item.status)) invalid('审查必须用旧问题编号逐条报告当前状态。');
    const current = anchor(item);
    const previous = prior.get(item.id);
    if (item.status === 'resolved' && current.file === previous.file && current.excerpt === previous.excerpt) {
      invalid('关闭的问题需要能显示修复行为的新版源码证据。');
    }
    return { ...previous, ...current, status: item.status, candidateCommit };
  });
  const issues = resolutions.filter(item => item.status === 'open');
  const attached = new Set(openIssues.map(issue => `${issue.file}:\0${issue.code}`));
  const allowedRequirements = new Set(requirementIds);
  for (const observation of raw.issues) {
    const current = anchor(observation);
    if (isExplicitNonFinding(current.message)) invalid('审查把自己标记为占位或不报告的条目放进了阻塞意见。无阻塞时返回空 issues。');
    if (!validId(observation.code) || !validIds(observation.requirementIds, allowedRequirements)) {
      invalid('新审查问题需要唯一缺陷编号和有效的原需求关联。');
    }
    const key = `${current.file}:\0${observation.code}`;
    if (attached.has(key)) invalid('已有问题须通过 resolutions 核对，且本次不能重复报告。');
    attached.add(key);
    issues.push({ id: digest(`${candidateCommit}:\0${key}`).slice(0, 24), code: observation.code,
      requirementIds: [...observation.requirementIds], ...current, candidateCommit, status: 'open' });
  }
  return { candidateCommit, sourceHash, issues, resolutions, status: issues.length ? 'failed' : 'passed' };
}
