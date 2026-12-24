import { createEvidenceManifest, EVIDENCE_LEVELS, inferEvidenceLevel } from '../evidence-manifest.mjs';

function captureMetadata(row,source) {
  const result={};
  if (!row.captureSource && !row.artifacts?.some(a=>a.captureSource)) {
    const kind=row.kind || row.type;
    const visual=['screenshot','full_frame','motion_sequence','video','frame'].includes(kind);
    if (visual && row.composited!==false && !row.evidenceLevel && source!=='visible_window_composited') result.captureSource=source;
    else if (row.composited===true) result.captureSource=source;
    else if (kind) result.captureSource=kind;
  }
  return result;
}

function adapt(row,context,source) {
  const result={scenarioId:context.scenarioId,...row,...captureMetadata(row,source)};
  if (row.ok===true && !row.verdict) result.verdict='pass';
  if (row.ok===false && row.verdict!=='invalidated') result.verdict='fail';
  if (inferEvidenceLevel(result)===EVIDENCE_LEVELS.L1_PROGRAMMATIC) result.composited=false;
  return result;
}

export function defineAdapter(id,stack,defaultCaptureSource,prepare=row=>row) {
  const capabilities=Object.freeze({supportsCompositedFrame:true,supportsMotionSequence:true,supportsInputProbe:true,
    defaultCaptureSource,maxEvidenceLevel:EVIDENCE_LEVELS.L3_COMPOSITED_INTERACTIVE});
  function normalizeEvidence(raw,context={}) {
    const rows=Array.isArray(raw) ? raw : raw?.entries || (raw ? [raw] : []);
    const entries=rows.map(row=>adapt(prepare(row,context),context,defaultCaptureSource));
    return createEvidenceManifest({entries}).entries;
  }
  return Object.freeze({id,stack,capabilities,normalizeEvidence,createSession(options={}) {
    return {adapterId:id,capabilities,normalizeEvidence:raw=>normalizeEvidence(raw,options)};
  }});
}
