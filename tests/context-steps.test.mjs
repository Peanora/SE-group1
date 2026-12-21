import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createContextTelemetry} from '../lib/agentic/context-budget.mjs';
import {summarizeReceipts} from '../lib/agentic/llm.mjs';

test('native cumulative input never becomes peak, including ledger restore and legacy receipts',()=>{
  const tel=createContextTelemetry();
  tel.record({native:true,actualInputTokens:542429,peakContextTokens:92571});
  assert.equal(tel.snapshot().peakCallTokens,92571);
  assert.equal(tel.snapshot().totalActualInputTokens,542429);
  const old={executor:'native',inputTokens:2851022,outputTokens:13920};
  const restored=createContextTelemetry();
  restored.seedFromReceipts([old],{receiptCount:1,totalEffectiveInputTokens:2851022,peakCallTokens:2851022});
  assert.equal(restored.snapshot().peakCallTokens,0);
  assert.equal(restored.snapshot().totalEffectiveInputTokens,2851022);
  const usage=summarizeReceipts([{...old,role:'coding',peakContextTokens:92571,modelRequests:6}]);
  assert.equal(usage.byStage[0].peakContextTokens,92571);
  assert.equal(usage.byStage[0].modelRequests,6);
});

import {correctedView, receiptKey} from '../lib/agentic/usage-history.mjs';
import {compactReviewPatch,workerBrief,workerPaths} from '../lib/agentic/workflow/worker-context.mjs';

test('display correction binds to exact native receipts and never rewrites originals or estimates missing steps',()=>{
  const receipt={role:'coding',executor:'native',transport:'codex-app-server',inputTokens:2851022,outputTokens:13920,cachedInputTokens:2770717};
  const receipts=[receipt,{...receipt,role:'review',inputTokens:100,cachedInputTokens:50}];
  const run={brownfieldState:{receipts},automaticDelivery:{usage:{calls:2}},contextTelemetry:{peakCallTokens:2851022}};
  const corrected={inputTokens:542429,outputTokens:1683,cachedInputTokens:533263,peakContextTokens:92571,modelRequests:6};
  const history={key:receiptKey(receipts),steps:[corrected,null]};
  const view=correctedView(run,history);
  assert.equal(view.automaticDelivery.usage.inputTokens,542529);
  assert.equal(view.contextTelemetry.peakCallTokens,92571);
  assert.equal(view.contextTelemetry.matchedReceipts,1);
  assert.equal(view.automaticDelivery.usage.byStage[0].modelRequests,6);
  assert.equal(run.contextTelemetry.peakCallTokens,2851022);
  assert.equal(receipts[0].inputTokens,2851022);
  assert.equal(correctedView(run,{...history,key:'old'}),run);
  assert.equal(correctedView(run,{...history,steps:[{...corrected,inputTokens:-1},null]}),run);
});

test('review drops only a byte-equivalent added file hunk and retains deletion evidence',()=>{
  const addition='diff --git a/A.cs b/A.cs\nnew file mode 100644\nindex 0000000..abcdeff\n--- /dev/null\n+++ b/A.cs\n@@ -0,0 +1 @@\n+hello\n';
  const deletion='diff --git a/B.cs b/B.cs\ndeleted file mode 100644\n-old\n';
  const patch=addition+deletion;
  const compact=compactReviewPatch(patch,[{path:'A.cs',content:'hello\n'}]);
  assert.ok(compact.includes('candidateFiles: A.cs'));
  assert.ok(compact.endsWith(deletion));
  assert.ok(!compact.includes('+hello'));
  assert.equal(compactReviewPatch(patch,[{path:'A.cs',content:'new text'}]),patch);
  assert.equal(compactReviewPatch(patch,[]),patch);
});

test('worker scope filters unrelated generated issues but preserves shared requirements and manual feedback',()=>{
  const task={writePaths:['Assets/A.cs']};
  assert.equal(workerBrief(undefined,task),'');
  const brief='原始要求\n\n## 主管自动返工\n共同约束\n- [Assets/A.cs] fix\n- [Assets/B.cs] other';
  assert.equal(workerBrief(brief,task),brief.split('\n- [Assets/B.cs]')[0]);
  const manual=brief.replace('主管自动返工','人工补充指令');
  assert.equal(workerBrief(manual,task),manual);
  assert.equal(workerBrief(brief,{writePaths:['X.cs']}),brief);
  assert.deepEqual(workerPaths(['Assets/A.cs','Assets/A.cs.meta','Assets/B.cs','Web/c.js'],task),['Assets/B.cs']);
});
