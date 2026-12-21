import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {summarizeReceipts} from './llm.mjs';

export function receiptKey(receipts) {
  return createHash('sha256').update(JSON.stringify(receipts.map(r=>[
    r.nodeId,r.purpose,r.inputTokens,r.outputTokens,r.cachedInputTokens,r.transport,
  ]))).digest('hex');
}

function validStep(row,original) {
  return original?.transport==='codex-app-server' &&
    ['inputTokens','outputTokens','cachedInputTokens','peakContextTokens','modelRequests']
      .every(key=>Number.isSafeInteger(row[key]) && row[key]>=0) &&
    row.inputTokens<=original.inputTokens && row.outputTokens<=original.outputTokens &&
    row.cachedInputTokens<=Math.min(row.inputTokens,original.cachedInputTokens) &&
    row.peakContextTokens<=row.inputTokens && row.modelRequests>0;
}

export function correctedView(run,history) {
  const receipts=run.brownfieldState?.receipts;
  if(!receipts?.length || history?.key!==receiptKey(receipts) ||
      receipts.length!==run.automaticDelivery?.usage?.calls || history.steps?.length!==receipts.length) return run;
  let matched=0;
  const corrected=receipts.map((r,i)=>{
    const step=history.steps[i];
    if(!step || !validStep(step,r)) return r;
    matched++;
    const {inputTokens,outputTokens,cachedInputTokens,peakContextTokens,modelRequests}=step;
    return {...r,inputTokens,outputTokens,cachedInputTokens,peakContextTokens,modelRequests};
  });
  if(!matched) return run;
  const usage=summarizeReceipts(corrected);
  const contextTelemetry={...run.contextTelemetry,requestPeaks:true,matchedReceipts:matched,
    totalActualInputTokens:usage.inputTokens,totalEffectiveInputTokens:usage.inputTokens,
    totalCachedInputTokens:usage.cachedInputTokens,peakCallTokens:usage.peakContextTokens,
    cacheHitRatio:usage.inputTokens?usage.cachedInputTokens/usage.inputTokens:null};
  const governance={...run.deliverySummary?.governance,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,
    cachedInputTokens:usage.cachedInputTokens,peakCallTokens:usage.peakContextTokens,cacheHitRatio:contextTelemetry.cacheHitRatio};
  return {...run,contextTelemetry,automaticDelivery:{...run.automaticDelivery,usage,contextTelemetry},
    deliverySummary:run.deliverySummary?{...run.deliverySummary,governance}:run.deliverySummary};
}

// Read-only display overlay. Never use corrected estimates to relax a budget or change original evidence.
export async function historicalUsageView(run,store) {
  if(!store?.directory || run?.status!=='completed' || run.contextTelemetry?.requestPeaks ||
      !/^[\da-f-]{36}$/iu.test(run.id)) return run;
  try {
    const raw=await readFile(path.join(store.directory,'usage-history',run.id+'.json'),'utf8');
    return correctedView(run,JSON.parse(raw));
  } catch {return run;}
}
