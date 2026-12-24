import { EVIDENCE_LEVEL_RANK as rank, highest, ids, list, normalizeEvidenceManifest } from './evidence-manifest.mjs';

const interactive=new Set(['full_frame','composited_frame','motion_sequence','hud_visible','input_response']);
function responds(o) {
  return o.inputResponse===true || o.cursorLocked===true || o.domStateTransition===true ||
    (Number.isFinite(o.cameraDelta) && o.cameraDelta!==0);
}

function interactiveProof(token,e) {
  if (!e.composited || rank[e.evidenceLevel]!==3) return false;
  const o=e.observations;
  if (token==='input_response') return responds(o);
  if (token==='hud_visible') return o.hasHud===true || o.hudVisible===true;
  if (token!=='motion_sequence') return true;
  return o.frameCount>=2 || list(o.frames).length>=2 || list(o.motionSequence).length>=2 ||
    e.artifacts.filter(a=>rank[a.evidenceLevel]===3 && /frame|screenshot/i.test(a.type)).length>=2 ||
    e.artifacts.some(a=>a.frameCount>=2 && rank[a.evidenceLevel]===3);
}

const NON_INTERACTIVE_CHECKS = {
  screenshot: (n, e) => n === 2 || (n === 3 && e.composited),
  unit_test: (n, _e, types) => n === 1 && types.some(t => /test|editmode|playmode/i.test(t)),
  state_assertion: (n, _e, types, o) => n >= 1 && (o.stateAssertion === true || types.includes('state_assertion')),
  dom_snapshot: (n, _e, types, o) => n >= 1 && (!!o.domSnapshot || types.includes('dom_snapshot')),
  interaction_log: (n, _e, types, o) => n >= 1 && (!!o.interactionLog || types.some(t => ['trace', 'interaction_log', 'input_trace'].includes(t))),
  input_trace: (n, _e, types, o) => n >= 1 && (!!o.interactionLog || types.some(t => ['trace', 'interaction_log', 'input_trace'].includes(t))),
  human_review: (n, _e, types) => n === 4 && types.some(t => ['human_review', 'human_approval'].includes(t)),
};

function satisfies(token,e) {
  if (interactive.has(token)) return interactiveProof(token,e);
  const check=NON_INTERACTIVE_CHECKS[token];
  if (!check) return false;
  const n=rank[e.evidenceLevel];
  const types=[e.captureSource,...e.artifacts.map(a=>a.type)];
  return check(n,e,types,e.observations);
}

function missingReasons(missing,entries) {
  const reasons=missing.map(t=>'missing_'+t);
  if (!entries.length) reasons.push('missing_evidence_entry');
  if (entries.some(e=>e.verdict==='invalidated')) reasons.push('evidence_invalidated');
  if (missing.some(t=>interactive.has(t))) {
    if (entries.some(e=>rank[e.evidenceLevel]===1)) reasons.push('l1_cannot_substitute_l3');
    if (entries.some(e=>rank[e.evidenceLevel]===2)) reasons.push('offscreen_capture_not_composited');
  }
  return reasons;
}

function evaluate(s,entries,overrides) {
  const rows=entries.filter(e=>s.id && e.scenarioId===s.id);
  const passes=rows.filter(e=>e.verdict==='pass');
  const requiredEvidence=ids([...list(s.requiredEvidence),...list(overrides?.[s.id])]);
  const satisfiedEvidence=requiredEvidence.filter(t=>passes.some(e=>satisfies(t,e)));
  const missingEvidence=requiredEvidence.filter(t=>!satisfiedEvidence.includes(t));
  const reasons=missingEvidence.length || !passes.length ? missingReasons(missingEvidence,rows) : [];
  const failed=rows.some(e=>e.verdict==='fail');
  if (failed) reasons.push('evidence_failed');
  if (!passes.length && !reasons.length) reasons.push('evidence_inconclusive');
  return {scenarioId:s.id,milestone:s.milestone,core:s.core!==false,experienceIds:ids(s.experienceIds),
    verdict:failed?'fail':reasons.length?'inconclusive':'pass',requiredEvidence,satisfiedEvidence,missingEvidence,reasons,
    highestEvidenceLevel:highest(rows.filter(e=>e.verdict!=='invalidated')),captureSources:ids(rows.map(e=>e.captureSource))};
}

/** @param {{ presentationSpec?: any, manifest?: any, requiredEvidenceOverrides?: Record<string, any> }} [input] */
export function evaluatePresentationScenarios({presentationSpec={},manifest,requiredEvidenceOverrides}={}) {
  const {entries}=normalizeEvidenceManifest(manifest);
  const scenarioResults=list(presentationSpec.scenarios).map(s=>evaluate(s,entries,requiredEvidenceOverrides));
  const blockingFailures=scenarioResults.filter(s=>s.core && s.verdict!=='pass');
  const count=v=>scenarioResults.filter(s=>s.verdict===v).length;
  return {ok:!blockingFailures.length,profile:presentationSpec.profile || 'none',evaluatedAt:new Date().toISOString(),
    scenarioResults,blockingFailures,summary:{total:scenarioResults.length,passed:count('pass'),failed:count('fail'),inconclusive:count('inconclusive')}};
}
