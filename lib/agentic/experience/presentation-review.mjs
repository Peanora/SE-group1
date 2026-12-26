import { normalizePresentationSpec } from '../spec/presentation-spec.mjs';
import { normalizeEvidenceManifest, ids, list } from './evidence-manifest.mjs';
import { evaluatePresentationScenarios } from './scenario-evaluator.mjs';
import { GAME_3D_QUALITY_RULES, format3dReviewChecklist, is3dGameContext } from '../workflow/domain-packs/game-3d-quality.mjs';

export function presentation3dChecklist(context) {
  const {presentationSpec}=context;
  const spec = {...context.spec, presentationSpec};
  return is3dGameContext({...context, spec})
    ? format3dReviewChecklist(GAME_3D_QUALITY_RULES) : '';
}

function rules(p) {
  const visual=p.visualSystem || {};
  const interaction=p.interactionModel || {};
  const assets=p.renderingAndAssetIdiom || {};
  const spatial=list(p.spatialOrLayoutArchitecture).slice(0,4)
    .map(l=>[l?.surfaceId,l?.composition,l?.scaleAndConstraints].filter(Boolean).map(v=>typeof v==='string'?v:JSON.stringify(v)).join('/'));
  return {visual:ids([visual.direction,...list(visual.consistencyRules)]).slice(0,5),
    rendering:ids([assets.renderingPath,assets.compositionStrategy]).slice(0,3),
    spatial:ids(spatial).slice(0,4),
    interaction:ids([interaction.initialMode,...list(interaction.modes).map(m=>[m.id,m.inputOwner,m.focusPolicy].join('/'))]).slice(0,6),
    preserve:list(assets.assets).slice(0,6).map(a=>[a.id,...a.preserve].join('/'))};
}

/** @param {any} [context] */
export function buildPresentationReviewPacket(context = {}) {
  const {presentationSpec,manifest,scenarioEvaluation,impactAnalysis,milestone}=context;
  const p=normalizePresentationSpec(presentationSpec) || presentationSpec || {};
  const data=normalizeEvidenceManifest(impactAnalysis?.updatedManifest || manifest);
  const evaluation=impactAnalysis?.updatedManifest && p.scenarios ? evaluatePresentationScenarios({presentationSpec:p,manifest:data})
    : scenarioEvaluation || evaluatePresentationScenarios({presentationSpec:p,manifest:data});
  const audit=ids(data.entries.map(e=>e.evidenceLevel+'='+e.captureSource)).slice(0,10);
  const invalidated=ids([...list(impactAnalysis?.invalidatedEvidenceIds),
    ...data.entries.filter(e=>e.verdict==='invalidated').map(e=>e.id)]);
  const checklist=presentation3dChecklist(context);
  return {profile:p.profile || evaluation.profile,milestone:milestone || data.milestone,...rules(p),...(checklist ? {game3dChecklist:checklist} : {}),
    scenarios:evaluation.summary,audit,summary:data.summary,invalidated:invalidated.slice(0,10),
    blockers:list(evaluation.blockingFailures).slice(0,6).map(s=>[s.scenarioId,...list(s.reasons)].join('/'))};
}

const short=value=>String(value || '-').replace(/[\r\n]+/g,' ').slice(0,250);
export function formatPresentationReviewBrief(packet) {
  const s=packet.scenarios || {};
  return ['PresentationReview · '+short(packet.profile)+' '+short(packet.milestone),
    'visual '+short(packet.visual)+' | interaction '+short(packet.interaction)+' | preserve '+short(packet.preserve),
    'pass/fail/inconclusive '+[s.passed,s.failed,s.inconclusive].join('/')+' '+short(packet.blockers),
    'L0–L4 '+short(packet.audit)+' · L3 合成画面与输入响应需分别核验，L1/L2 不可替代。',
    'invalidated '+short(packet.invalidated)+' · 失效证据不可复用。',packet.game3dChecklist].filter(Boolean).join('\n');
}
