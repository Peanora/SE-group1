import { ids, list, normalizeEvidenceManifest, summarizeEvidenceManifest } from './evidence-manifest.mjs';

export function createDecisionRecord({decisionId,producerTaskId,consumerTaskIds,contractVersion=null,surfaceIds,
  experienceIds,milestone=null,summary='',changedAt=new Date().toISOString()}) {
  return {decisionId,producerTaskId,consumerTaskIds:ids(consumerTaskIds),contractVersion,surfaceIds:ids(surfaceIds),
    experienceIds:ids(experienceIds),milestone,summary,changedAt};
}

export function invalidateManifestEntries(manifest,invalidatedIds,reason='upstream_revision') {
  const copy=normalizeEvidenceManifest(manifest);
  const invalid=new Set(invalidatedIds);
  for (const e of copy.entries) {
    if (!invalid.has(e.id)) continue;
    e.verdict='invalidated';
    e.invalidationReason=typeof reason==='string' ? reason : reason[e.id].join(', ');
  }
  copy.summary=summarizeEvidenceManifest(copy);
  return copy;
}

function reasons(row,scope) {
  return [...ids(row.surfaceIds).filter(id=>scope.surfaces.has(id)).map(id=>'surface:'+id),
    ...ids(row.experienceIds).filter(id=>scope.experiences.has(id)).map(id=>'experience:'+id),
    ...ids(row.scenarioIds).filter(id=>scope.scenarios.has(id)).map(id=>'scenario:'+id),
    ...ids(row.dependsOn).filter(id=>scope.tasks.has(id)).map(id=>'task:'+id),
    ...ids(row.decisionIds).filter(id=>scope.decisions.has(id)).map(id=>'decision:'+id)];
}

function mark(scope,id,why) {
  if (!id || !why.length) return;
  scope.tasks.set(id,ids([...scope.tasks.get(id)||[],...why]));
}

function propagate(scope,decisions,tasks) {
  let size;
  const count=()=>scope.tasks.size+scope.decisions.size+scope.scenarios.size+scope.surfaces.size+scope.experiences.size;
  do {
    size=count();
    for (const d of decisions) {
      if (!scope.decisions.has(d.decisionId) && !scope.tasks.has(d.producerTaskId) && !reasons(d,scope).length) continue;
      scope.decisions.add(d.decisionId);
      for (const id of ids(d.surfaceIds)) scope.surfaces.add(id);
      for (const id of ids(d.experienceIds)) scope.experiences.add(id);
      for (const id of list(d.consumerTaskIds)) mark(scope,id,['decision:'+d.decisionId]);
    }
    for (const task of tasks) {
      mark(scope,task.id,reasons(task,scope));
      if (scope.tasks.has(task.id)) for (const id of ids(task.scenarioIds)) scope.scenarios.add(id);
    }
  } while (size!==count());
}

export function analyzeRevisionImpact({decisions=[],revisedDecisionIds=[],revisedTaskIds=[],revisedSurfaceIds=[],
  revisedExperienceIds=[],tasks=[],manifest}={}) {
  const scope={tasks:new Map(),decisions:new Set(revisedDecisionIds),surfaces:new Set(revisedSurfaceIds),
    experiences:new Set(revisedExperienceIds),scenarios:new Set()};
  for (const id of revisedTaskIds) mark(scope,id,['revised_task:'+id]);
  propagate(scope,decisions,tasks);
  const evidence=new Map();
  const copy=normalizeEvidenceManifest(manifest);
  for (const e of copy.entries) {
    const why=reasons({...e,scenarioIds:[e.scenarioId],dependsOn:[e.observations.taskId],decisionIds:[e.observations.decisionId]},scope);
    if (why.length) evidence.set(e.id,why);
  }
  const invalidatedEvidenceIds=[...evidence.keys()];
  const reasonsByEvidence=Object.fromEntries(evidence);
  return {impactedDecisionIds:[...scope.decisions],affectedTaskIds:[...scope.tasks.keys()],invalidatedEvidenceIds,
    invalidatedScenarioIds:ids(copy.entries.filter(e=>evidence.has(e.id)).map(e=>e.scenarioId)),
    reasonsByTask:Object.fromEntries(scope.tasks),reasonsByEvidence,
    updatedManifest:invalidateManifestEntries(copy,invalidatedEvidenceIds,reasonsByEvidence)};
}
