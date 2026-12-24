import { presentationFindings } from './spec/presentation-guards.mjs';
import path from 'node:path';

function assemblies(paths) {
  return (paths || []).filter(p => typeof p === 'string' && /\.asmdef$/iu.test(p) && !/[*?]/u.test(p))
    .map(p => path.posix.normalize(p.replaceAll('\\','/')));
}

function assemblyIssues(paths, tasks, findings) {
  const existing = new Set(assemblies(paths));
  const folders = new Map([...existing].map(p => [path.posix.dirname(p),p]));
  const planned = new Map();
  for (const task of tasks) {
    for (const file of assemblies(task.writePaths)) {
      if (existing.has(file)) continue;
      const folder = path.posix.dirname(file);
      const other = folders.get(folder) || planned.get(folder);
      if (other && other !== file) findings.push({
        id: folders.has(folder) ? 'DR-U01' : 'DR-U02', target: 'planning', title: 'Unity 程序集目录冲突',
        detail: file + ' 与 ' + other + ' 同目录。复用现有程序集或将新程序集和脚本放到独立子目录。',
      });
      planned.set(folder,file);
    }
  }
}

function owns(t,c) {
  return (c.ownerTaskId && t.id === c.ownerTaskId) || t.experienceIds?.includes(c.id) || t.requirementIds?.includes(c.id);
}

function verifies(t,c) {
  return (t.acceptance || []).some(line => {
    const ids = String(line).match(/EXP-\d+/gu) || [];
    if (/^完成「.*」并通过开发自测$/u.test(line)) return false;
    return (ids.length ? ids.includes(c.id) : owns(t,c) && t.experienceIds?.length === 1) && String(line).replace(/EXP-\d+/gu,'').trim().length > 2;
  });
}

export function runDeterministicDesignGuards(options) {
  const { repositoryProfile, existingPaths, spec, experienceContract = spec?.experienceContract, taskPlan } = options;
  const tasks = taskPlan?.tasks || [];
  const blockingFindings = presentationFindings(options,experienceContract);
  if (repositoryProfile?.engine === 'unity') assemblyIssues(existingPaths, tasks, blockingFindings);
  for (const c of experienceContract?.criteria || []) {
    if (c.required === false) continue;
    if (!tasks.some(t => owns(t,c))) blockingFindings.push({
      id:'DR-X01', target:'planning', title:'缺少体验实现责任', detail:c.id + ' 请在实施任务 experienceIds 中认领 ' + c.outcome,
    });
    if (/visual|interaction|interactive|camera|control|onboarding|hud|^ui|ux|视觉|交互/iu.test(c.domain) && !tasks.some(t => verifies(t,c))) {
      blockingFindings.push({id:'DR-X02', target:'planning', title:'缺少体验验证', detail:c.id + ' 请在 acceptance 中标注条款和可观察结果 ' + c.outcome});
    }
  }
  return {blockingFindings,warnings:[]};
}
