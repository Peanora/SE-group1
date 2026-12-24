const levels = ['L0_STATIC','L1_PROGRAMMATIC','L2_RENDER_CAPTURE','L3_COMPOSITED_INTERACTIVE','L4_HUMAN_REVIEW'];
export const EVIDENCE_LEVELS = Object.freeze(Object.fromEntries(levels.map(id=>[id,id])));
export const EVIDENCE_LEVEL_RANK = Object.freeze(Object.fromEntries(levels.map((id,i)=>[id,i])));
export const list = value=>Array.isArray(value) ? value : [];
export const ids = value=>[...new Set(list(value).filter(x=>typeof x==='string' && x.trim()))];
export const highest = entries=>entries.reduce((best,e)=>
  EVIDENCE_LEVEL_RANK[e.evidenceLevel]>(EVIDENCE_LEVEL_RANK[best] ?? -1) ? e.evidenceLevel : best,null);
const windows = ['visible_window_composited','browser_composited','desktop_window_composited','composited_window','headless_browser'];
const tests = /unit_test|edit_?mode|play_?mode|automation_test|programmatic|state_assertion|dom_snapshot|interaction_log|input_trace|^test$/iu;
const render = /offscreen|render_texture|headless_render|scene_capture|scene_camera/iu;
const tags = row=>[row.captureSource,row.type,row.kind].filter(Boolean);

export function inferEvidenceLevel(input={}) {
  const row=typeof input==='string' ? {captureSource:input} : input;
  const names=tags(row);
  if (names.some(n=>tests.test(n)) || row.evidenceLevel===levels[1]) return levels[1];
  if (names.some(n=>render.test(n)) || row.evidenceLevel===levels[2]) return levels[2];
  if (names.some(n=>/^(static|compile|syntax|asset_manifest|static_check)$/i.test(n))) return levels[0];
  if (names.some(n=>['human_review','human_approval','human_rejection'].includes(n))) return levels[4];
  if (row.composited===false) return row.evidenceLevel===levels[0] ? levels[0] : levels[2];
  if (names.some(n=>windows.includes(n)) || row.composited===true) return levels[3];
  if (renderLike(row,names)) return levels[2];
  return levels[0];
}

function renderLike(row,names) {
  return row.frames || row.hasHud || names.some(n=>/screenshot|frame|render|motion_sequence/i.test(n));
}

function artifact(a,parentSource) {
  const {path='',sha256,width,height,frameCount,notes,captureSource}=a;
  return Object.fromEntries(Object.entries({type:a.type || a.kind || 'artifact',path,sha256,width,height,
    frameCount,notes,captureSource,evidenceLevel:inferEvidenceLevel({...a,captureSource:captureSource || parentSource})}).filter(([,v])=>v!==undefined));
}

function observations(row) {
  const result=structuredClone(row.observations || {});
  for (const key of ['hasHud','hudVisible','inputResponse','cameraDelta','cursorLocked','domStateTransition',
    'stateAssertion','interactionLog','domSnapshot','frameCount','motionSequence','taskId','decisionId']) {
    if (row[key]!==undefined) result[key]=row[key];
  }
  if (row.frames) result.frameCount=Array.isArray(row.frames) ? row.frames.length : row.frames;
  return result;
}

function visualConflict(artifacts) {
  const visuals=artifacts.filter(a=>/screenshot|frame|video|motion_sequence/i.test(a.type));
  return visuals.length>0 && visuals.every(a=>EVIDENCE_LEVEL_RANK[a.evidenceLevel]<3);
}

function provenance(row,artifacts) {
  const source=artifacts.find(a=>a.captureSource);
  const captureSource=row.captureSource || source?.captureSource || row.kind || row.type || 'unknown';
  const inferred=inferEvidenceLevel({...row,captureSource});
  const evidenceLevel=inferred===levels[3] && visualConflict(artifacts) ? levels[2] : inferred;
  const composited=evidenceLevel===levels[3] && (windows.includes(captureSource) || row.composited===true);
  return {captureSource,evidenceLevel,composited};
}

function entry(row,i) {
  const artifacts=list(row.artifacts).filter(Boolean).map(a=>artifact(a,row.captureSource));
  if (row.path) artifacts.push(artifact(row));
  const verdict=['pass','fail','invalidated'].includes(row.verdict) ? row.verdict : 'inconclusive';
  return {id:row.id || 'evidence-'+(i+1),scenarioId:row.scenarioId || '',experienceIds:ids(row.experienceIds),
    surfaceIds:ids(row.surfaceIds),...provenance(row,artifacts),artifacts,observations:observations(row),verdict,
    ...(row.invalidationReason ? {invalidationReason:row.invalidationReason} : {})};
}

export function summarizeEvidenceManifest(manifest) {
  const entries=list(manifest.entries);
  const count=v=>entries.filter(e=>e.verdict===v).length;
  const active=entries.filter(e=>e.verdict!=='invalidated');
  return {total:entries.length,passed:count('pass'),failed:count('fail'),inconclusive:count('inconclusive'),
    invalidated:count('invalidated'),highestLevel:highest(active),hasCompositedVisual:active.some(e=>e.composited)};
}

export function createEvidenceManifest(input={}) {
  const {executionId=null,adapterId=null,candidateCommit=null,buildHash=null,contractHash=null,milestone=null,
    capturedAt=new Date().toISOString()}=input;
  const entries=list(Array.isArray(input)?input:input.entries).filter(Boolean).map(entry);
  return {version:1,executionId,adapterId,candidateCommit,buildHash,contractHash,milestone,capturedAt,entries,
    summary:summarizeEvidenceManifest({entries})};
}
export const normalizeEvidenceManifest = raw=>createEvidenceManifest(raw || {});
