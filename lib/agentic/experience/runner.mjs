import playwright from './adapters/playwright.mjs';
import desktop from './adapters/desktop.mjs';
import unity from './adapters/unity.mjs';
import unreal from './adapters/unreal.mjs';
import { createEvidenceManifest } from './evidence-manifest.mjs';
import { evaluatePresentationScenarios } from './scenario-evaluator.mjs';
import { buildPresentationReviewPacket } from './presentation-review.mjs';

export const DEFAULT_EXPERIENCE_ADAPTERS=Object.freeze({playwright,desktop,unity,unreal});
export function resolveExperienceAdapter(stackOrId) {
  if (stackOrId?.normalizeEvidence) return stackOrId;
  const key=String(stackOrId).toLowerCase();
  const aliases={web:playwright,browser:playwright,web_app:playwright,desktop_app:desktop,ue5:unreal};
  const adapter=Object.values(DEFAULT_EXPERIENCE_ADAPTERS).find(a=>a.id===key);
  if (adapter) return adapter;
  if (Object.hasOwn(aliases,key)) return aliases[key];
  throw Error('Unknown experience adapter '+key);
}

async function collect(input,adapter,errors) {
  const {launch,execute,capture,dispose,rawEvidence}=input;
  let session,started=false,stage='launch';
  try {
    session=await (launch || adapter.createSession)(input);
    started=true;
    stage='execute';
    const result=await execute?.(session,input);
    stage='capture';
    const raw=await capture?.(session,result,input) ?? rawEvidence ?? result ?? [];
    stage='normalize';
    return await adapter.normalizeEvidence(raw,input);
  } catch (error) {
    errors.push({stage,message:String(error?.message || error)});
    return [];
  } finally {
    if (started && dispose) {
      try { await dispose(session); }
      catch (error) { errors.push({stage:'dispose',message:String(error?.message || error)}); }
    }
  }
}

export function createExperienceRunner(options={}) {
  return {async run(args={}) {
    const input={...options,...args};
    const adapter=resolveExperienceAdapter(input.adapter || input.stack || input.spec?.stack || 'playwright');
    const presentationSpec=input.presentationSpec || input.spec?.presentationSpec || {};
    const errors=[];
    const entries=await collect(input,adapter,errors);
    const manifest=createEvidenceManifest({...input,adapterId:adapter.id,entries});
    const evaluation=evaluatePresentationScenarios({presentationSpec,manifest,requiredEvidenceOverrides:input.requiredEvidenceOverrides});
    const reviewPacket=buildPresentationReviewPacket({presentationSpec,manifest,scenarioEvaluation:evaluation});
    return {ok:!errors.length && evaluation.ok,adapterId:adapter.id,capabilities:adapter.capabilities,manifest,evaluation,reviewPacket,errors};
  }};
}
