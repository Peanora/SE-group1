import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { contentRevision, planningRevision, assertSpecApproval } from './planning-review.mjs';
import { assertEngineeringAlignment } from './engineering-planner.mjs';
import { executionWorkflowTask } from './workflow-module.mjs';
import { engineeringPlanPolicy } from './engineering-plan.mjs';
import { createVerificationModel, discardModelTaskScopes, MAX_VERIFICATION_REPAIR_DRAFT_BYTES, verificationModelPolicy, verificationRequestEvidence } from './verification-model.mjs';
import { HTTP_LIMITS, inspectVerificationProposal, createVerificationControl, compileManifest, restoreFrozenWorkerManifest, verificationPolicyHash } from './verification-contract.mjs';
import { compileHttpValueReferences } from './verification-http-references.mjs';
import { httpRemovedRecordIssue, inspectStagedHttp, isHttpGeneration, missingStagedHttpRequirements } from './staged-http-verification.mjs';
import { decodeStrictHttp, guardStrictHttpContent, strictHttpEndpoint, verificationHttpFocus } from './strict-http-wire.mjs';
import { guardModelContent } from './model-content-guard.mjs';
import { getModelConfig, snapshotModelControls } from './planner.mjs';
import { repeatedCounterSteps } from '../public/verification-draft.js';
import { configuredModelPrice, estimateModelCall } from './planned-model-cost.mjs';
import { missingObservableBrowserRequirements } from './verification-browser-coverage.mjs';
import { describeBrowserDragTargetGaps, diagnoseBrowserScenarioShape, repairBrowserDragTargetProof, repairBrowserScenarioShape, repairJointBrowserScenarioShape } from './browser-scenario-repair.mjs';
import { normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { decodeBrowserVerificationPatch } from './browser-verification-patch.mjs';
import { browserEngineeringIssues, browserOrderRepairEvidence, browserScopeObligations, browserStageShapeIssue, browserTaskScopePrefixIssues, browserTaskTargets, httpFocusPriorityRequirementIds, httpTaskScopeClosureIssues, missingApprovedBrowserDeletes, missingHttpTaskChecks, missingVerifiedItemOrders, planVerificationTaskScopes } from './verification-task-scope-inference.mjs';
import { missingVerifiedDrags, missingViewportProofs, taskNeedsDragResult, verifiedDragResultId, verifiedItemOrderResultId } from './verification-obligations.mjs';
import { approvedRepositoryObligations } from './verification-repository-evidence.mjs';
import { approvedVerificationBehaviors, draftWithBehaviorCoverage, verificationBehaviorScenarios } from './verification-behavior-witnesses.mjs';
import { repairRedundantBehaviorReferences } from './verification-behavior-coverage.mjs';
import { compileSharedBrowserObservations } from './verification-shared-observations.mjs';
import { decodeBehaviorReferencePatch } from './verification-behavior-patch.mjs';
import { behaviorRepairReferenceGuide, behaviorRepairDiagnostics } from './verification-behavior-repair-guide.mjs';
import { classifyVerificationFailure } from './verification-failure-routing.mjs';
import { browserScopeRepairTargets, compileBrowserScopeDefect } from './verification-browser-scope-repair.mjs';
import { compileBrowserDeleteDefect } from './verification-browser-delete-repair.mjs';
import { completeHttpSettingsDependencies } from './verification-http-settings-dependencies.mjs';
import { compileHttpRecordReadbacks } from './verification-http-record-readback.mjs';
import { compileHttpDomProofs } from './verification-http-dom-proof.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/u, HASH = /^[a-f0-9]{64}$/u;
const MAX_MANUAL_DEFINITIONS = 20;
const retryableStatuses = new Set(['failed', 'timed_out', 'draft']);
const repairInterruptionCodes = new Set(['transport_error', 'interrupted', 'model_timeout']);
export function isVerificationRepairInterruption(code) {
  return repairInterruptionCodes.has(code);
}
export function mayRepairVerificationFailure(row) {
  return row?.status === 'failed' && row.receiptState === 'saved'
    && ['invalid_model_response', 'invalid_proposal', 'abnormal_finish', 'behavior_coverage_missing'].includes(row.errorCode)
    && ['stop', 'length', 'tool_calls'].includes(row.finishReason);
}
const digest = value => createHash('sha256').update(value).digest('hex');
export const verificationPlanningPolicy = Object.freeze({ version: 'verification-planning-v1', coverage: 'structural_only',
  hash: contentRevision({ service: digest(readFileSync(new URL(import.meta.url))), model: verificationModelPolicy.hash, dsl: verificationPolicyHash,
    httpValueReferences: digest(readFileSync(new URL('./verification-http-references.mjs', import.meta.url))),
    httpSettingsDependencies: digest(readFileSync(new URL('./verification-http-settings-dependencies.mjs', import.meta.url))),
    httpRecordReadbacks: digest(readFileSync(new URL('./verification-http-record-readback.mjs', import.meta.url))),
    httpDomProof: digest(readFileSync(new URL('./verification-http-dom-proof.mjs', import.meta.url))),
    browserCoverage: digest(readFileSync(new URL('./verification-browser-coverage.mjs', import.meta.url))),
    browserReadiness: digest(readFileSync(new URL('./engineering-browser-readiness.mjs', import.meta.url))),
    viewportRequirements: digest(readFileSync(new URL('./viewport-requirements.mjs', import.meta.url))),
    behaviorRepairGuide: digest(readFileSync(new URL('./verification-behavior-repair-guide.mjs', import.meta.url))),
    sharedObservations: digest(readFileSync(new URL('./verification-shared-observations.mjs', import.meta.url))),
    behaviorPatch: digest(readFileSync(new URL('./verification-behavior-patch.mjs', import.meta.url))),
    taskScopeInference: digest(readFileSync(new URL('./verification-task-scope-inference.mjs', import.meta.url))),
    browserScopeRepair: digest(readFileSync(new URL('./verification-browser-scope-repair.mjs', import.meta.url))),
    browserDeleteRepair: digest(readFileSync(new URL('./verification-browser-delete-repair.mjs', import.meta.url))),
    obligations: digest(readFileSync(new URL('./verification-obligations.mjs', import.meta.url))),
    repositoryEvidence: digest(readFileSync(new URL('./verification-repository-evidence.mjs', import.meta.url))),
    engineering: engineeringPlanPolicy.hash, alignment: digest(readFileSync(new URL('./engineering-planner.mjs', import.meta.url))), planning: digest(readFileSync(new URL('./planning-review.mjs', import.meta.url))) }) });
// Keep exact approval bindings from earlier generators when their DSL is unchanged.
// The same checked-in revision can have different hashes across line-ending layouts.
const previousPlanningPolicies = new Map([
  // The bounded-reference transport changed generation only. Already frozen
  // executable checks, expectations and their manifest hash remain exact.
  ['4cba1306b053bcf9c34a44e2188bb15b0ffed895d5594246a8e4a4d60d0457df', [
    '95f142ca7e7f28723d959314306a8ef227a2b54dc5558668668fe5cd3540e6db',
    'f29bcfcdc73a8f7c8449a2f3af39fbfbf17ed510fe6d221da4753530deab26eb',
    // Retain this frozen failed manifest solely for its formal checklist revision.
    '005aa1a16a518642a77024bc5b4f3f1285bc066e10e88ca78902dce25fdb74b5',
    'b5f4b9bd32f6dfa896a90d772acce5b4b548f0479017ef92ccb85625c55d3ff1',
  ]],
  ['37f5b18d51fad5020a81d005048c1f85a879a809d0b0b4ce2cae6e8be18a023d', [
    // The Codex transport leaves the approved verification DSL and evidence unchanged.
    'a6b10aaa37e287f06560e69c52f60df17584ded2ac0a5f4461c5adee7365f276',
    // The saved-browser checkpoint update changes service recovery metadata, not the DSL or approval evidence.
    '7fea423ab5455147d265339b654ba59c4bc9cae28305f932662039a40dba6f9f',
    'afe9a6ca2a70fe61bfcc151db971de61556b44c51dec67ae743e42cd31b5bf57',
    '82cea8504fb4288a184c6191349d1ef29a62d91be980e505b3034b3ac3df1810',
    'f7dca9151e039a2ba99e4e7fc3f42af231f2ce37a296f46f30cca72319b66c1a',
    '8ce87f398ac6b1c5a87a20f596a3485d817c28a9a61ba6fec4e07e76d56a6d4c',
    'a24a7c00040943ed465f8fcad03d3d13a901a70fe255e98cf5b5f0055f12ef50',
    'ce7c601542f5d7c090a76308d266eebfece6169a2abdf37695b898510a13ae79',
    '0db1d37a7e1e8f8c12a6028311bd0ede174c96f53a9cedc62d7fc691846d10b9',
    '220d139a71a14f787e9ce5d774a4dc0cb31530459a5a2ac64defa506904fc504',
  ]],
  ['7195939fcf3afb41324bd73c8976a3f89154cb295cb77d58cd6bb61370bcff25', [
    '2f43612dabc57f718957b775d5b58d7fecf9406ad5ff09f99d88f2c8377b70f5',
    '03e786a8ba6c10c5692fef144d1259c06a98af41cead9778a848ffc3192bf72a',
    'a93af7289671b066d3c3807543605e969b546a11f24259c8962f0da2a38b7c03',
    '023b95fe849c303bf1db28f629d8c204aed9cfe6ca8f321e15ac757c873f2c58',
    '32a58986a74cb8999fe2c5e4e080833db14641382615a2d01283411f579a5de1',
    'edc196940bea18dfe788cf5fdde45500406443e26362c6479f6735a63a5acacb',
  ]],
  ['9dc9ec361fb49b34282e66b348e3dda23ea6fd7f80a072ef591fb96d3cbd3300', [
    '4ebb1eea5ff4621d07514ab103afcfe27ceb750b596f4cf0d1df22e365759c44',
    '776cd0f6f932c83b7f13495d4c129b610198434c8570461f1a8f15fc3288e25b',
    '9b54c0405e21cfedd64ae4e7bdfdabba46e224df60865181b6af8070eed49749',
    'd93c91f9a939adb500fc81880f67c4e1dde2a57c4d94b271f80150382845d948',
    '6ed1d4230dd2f42fff65c4484a9bfd2d4306754c29789fcb5fa99dbacd9a6eee',
    'daf5a44375adfbc1881a49a0b9502286a935cfd7a2802f032ab656173ca52f80',
    'd9539ac94a8ca35123adb246a8a436f11d77994c649330d74a88fbc532bf57a2',
    '53ca8f09683c59fc4b9d7ceefd9f3b0b67cd7202d727880f75ad022af5b0ffcd',
    'e46608246881a8a2124bb5e590f4758f1eeb04e6c74563cb85a9c13a207bb311',
  ]],
  ['1c47f19146e8952ba739a57c60cfd778bda549f4fa77d116b50b8c8023bbba80', [
    'd32035dd3b497d8115f7346228c79d2048ad9fede48e85a41a6a2d0018f7cda0',
    'cbdc3cee8803ebe23048fefd287866f2ee0a9dd166ca7055d31f1d257551639a',
    'ccd17542294b61c811c01042e7d93a64a7331731ef71ad97b2a44027638e361e',
    '3c94a9ec4863f95e9ebafca3e5a0fcbed9e7c1f75a429ea20f7cd32f983069b1',
    'c0376edad7aa2b1321ea298c11e6a1c1e97a23b29521fb5ef87c699cfb89fdfd',
    'b5a4acb409ccaff5270e989a9a1bc85cb7d41861ec93458ad695d6c668ffba85',
    '8f27cc807f176b8b5a2b482d0136d4be179af2588c303d1c2815c9dfaf182dbe',
    '664576521f75c97bbe4aec9577cb941c325bf961a15c528f466b348d2e4d954f',
    '2ef285c2220773e7e4b8aa53dd0b4983de91dde93e54461357e103ee5075384b',
    '7e0b6b2a9510a83ddbd72d099182b89418f73f01e86883fb930385164c746cf4',
    'b97bf8f2716b6ae334d4a3e858e2ea00a086e8abb2e3fd4aaa8b1e39e44a0a66',
    '2ad4d9cae0d5b0f9176e84f5d26f1624135f1780206fe78517875d742d6c789a',
    '3a88d3becb4bc9419c50408439ef7ed32f05472ffce03c1bcb6512431fef0dc9',
  ]],
  ['1a2f269ca3d663fc90a10273b3cb3c8eeed366f11d0c32d98152d74e560b714c', [
    'cc771ddf230f6ddccb1d5cc413ea5cd47e5d5e6cec0570064bf6269bd1c2f9a4',
    'bf169f27795295672ff6e7587eab04a19424904798985c13d66446f406b3a0a9',
  ]],
  ['c3d90eb76c23183e8d9b47057119e0ea449887db1cab43c04882bf341736a8b7', ['30178f9cdbad793616ad18c44602ae76c687983b8bb40d8275a70f09ebb4d53a']],
  ['8677f3ef36551cc493f66f25efe9039928eef92f9f2948ac2e5034cdaa33441f', ['d1016534a0cb999c792299ade73252db6302c86431b3b032b15f5167a79bf21f']],
  ['d5a338c4910ad09f29072576a9973a1a5d5dab4570a128894e524196984258bf', [
    '2e4b41ce79c21023b2179ec562daf14680882e25ff1f246ef74afa91e058a667',
    '0c7ab335d847674431d1e3cb52f71e636bc4004ea2d104855d99ba5b22f3ff00',
    'e8ffa9068770a1f3d9449b14fb702dbbb4c834c75ce313cce8d8b3b4e5f6eab4',
    '25a0c0f0fb500ca002f509eb3a1a04ddff11137ff60783d616da6df6a64cbe61',
    'd09f228d030cbb5db898da8486301eb65f2e57a8faa307459a9b279125cf254f',
    '52ca9f60240138b1b0dec6805ec6943b986939f0d3d5cbb388fda9e42248e701',
    'f2c3fb9ab136ce0c19b6f5b287c5c35d92c5838861d2eff4eea24afeb838ade6',
    'f79d82246fc201532f9ab7ef5e233cff38b9497a90e4cdb7c0aeac4e7d5cce26',
    '663897fa2f3a7b66ece6273a2359614084a18d36c11b40af19bfefc1c30e851c',
    '1942e8766fe66c4fc71d0711d7c93921524b7f015b034903c40831b2eb95d1cb',
    '4611c9098d13e16c6cee64ed61c275ff492195dde6c80ecf7aff20ebd9e0f4c8',
    '2fd697e0971667ead899e14b668178bdcb20a04158a3f770e141939a281640f9',
  ]],
  ['360d2b140c0dd10fd1c3a0dfcd6bce701b9d09b06961077e7d20cd7db935fdc4', [
    '18e17562dee139e183c6d60cbf0a4aa2e9ad1e1ee8e8a2718c53a1fee1e2c8e8',
    '49c3a66bfbd6ba4b967003c6c46d65f1cbea2ce588a512434fa4b2293f10c196',
    'cef36e512c0a88054d3638296353267e8fa6604d45db0351c83e5278d2138af6',
    '3c70eede33c9c91543600f244c0ce730c9e09662165d119c97bf6649fa627c50',
  ]],
]);
const directoryEvidenceRuntimePolicy = '37f5b18d51fad5020a81d005048c1f85a879a809d0b0b4ce2cae6e8be18a023d';
// The brief split-directory classifier release changed fingerprints without changing executable checks.
// These pairs are for completed Worker deliveries only, bound to the original plan, approval and manifest.
const retainedWorkerVerificationPolicies = new Map([
  ['21f01949b279eb3c46d21d3298b899bcdf01cc00660b5873c8a565d6903d6ab9', '0d8839a0e4fb006e23f6b699c39596ed57c1ce625d39080db8a917135b654a6b'],
  ['972f07deab815886412b68cadba510d51d885f8a5d4976d536d1fee30203598b', 'b4ccb7ed61418397e806e90e3d90e5e9d541f35005417369a7825f23a68cae6a'],
  // Old frozen DSL has no ordinal fields. Restore only complete, signed Worker
  // histories with the exact original manifest; this never grants a new dispatch.
  ...previousPlanningPolicies.get('4cba1306b053bcf9c34a44e2188bb15b0ffed895d5594246a8e4a4d60d0457df').map(policy => [policy, '4cba1306b053bcf9c34a44e2188bb15b0ffed895d5594246a8e4a4d60d0457df']),
  // Only generation guidance changed after this completed freeze. Historical restoration
  // still verifies the original manifest, human approval and completed Worker; never grants dispatch.
  ['4c5e8150abdd4b22cc02eacd3d7178a8a06f297138a69326e85d016f0e4528dd', 'aff299cb481974148a7f606eec25308bad4cd530d411522af27bf8dee4359612'],
  ...previousPlanningPolicies.get(directoryEvidenceRuntimePolicy).map(policy => [policy, directoryEvidenceRuntimePolicy]),
  ['e01773b9fb90ca56b2152504919a904299aa903205aec85e5db900d46a6dde38', directoryEvidenceRuntimePolicy],
  ['f14541e8e87f69f5e37bed2b1fa00dec95443fe453865696a127925dfe5f8d34', directoryEvidenceRuntimePolicy],
  ['8d49d2aea29168eb06ac908f261d741ff775d9b9c4132adaa61ec71a6283b6f3', 'c1eec9c22e5c5aff2e38a5fbc398b0ec80f33c89957dd56725440bc5872888e1'],
]);
// Internal read-only inspection for a separately verified prior frozen approval.
// Caller must still verify the original approval, freeze, plan graph and source.
export function inspectPreviouslyFrozenDefinition(input, { planningPolicyHash, manifestHash }) {
  const policyHash = retainedWorkerVerificationPolicies.get(planningPolicyHash);
  return policyHash && policyHash !== verificationPolicyHash
    ? restoreFrozenWorkerManifest(input, { policyHash, manifestHash }) : inspectVerificationProposal(input);
}
function proposalSnapshot(current, row) {
  if (!current || !row) return null;
  if (current.key === row.context_key) {
    const policyRenewal = JSON.parse(row.snapshot).policyRenewal;
    return policyRenewal ? { ...current, policyRenewal } : current;
  }
  for (const policyHash of previousPlanningPolicies.get(verificationPolicyHash) ?? []) {
    const binding = { ...current.binding, policyHash };
    const key = contentRevision(binding);
    if (key === row.context_key) return { ...current, binding, key };
  }
  return null;
}
export function matchesVerificationPlanningContext(current, saved) {
  if (!current || !saved) return false;
  const { policyHash: _savedPolicy, ...previousBinding } = saved.binding;
  const { policyHash: _currentPolicy, ...currentBinding } = current.binding;
  return contentRevision(saved.binding) === saved.key && contentRevision(previousBinding) === contentRevision(currentBinding)
    && contentRevision(saved.context) === previousBinding.contextHash;
}
const receiptFinish = generation => generation?.slotCount ? 'tool_calls' : 'stop';
const decodeReceipt = (content, generation) => {
  if (generation?.behaviorRepair) return decodeBehaviorReferencePatch(content, generation.behaviorRepair);
  if (generation?.browserRepairBaseline) return decodeBrowserVerificationPatch(content, generation.browserRepairBaseline,
    generation.browserRepairTargets ? { targets: generation.browserRepairTargets } : undefined);
  return generation?.slotCount ? decodeStrictHttp(content, generation.stage === 'http-supplement', generation.slotCount) : JSON.parse(content);
};
const failures = new WeakSet();
const fail = (status, code, message, details) => { const e = Object.assign(new Error(message), { status, code }, details); failures.add(e); throw e; };
const need = (condition, status, code, message) => { if (!condition) fail(status, code, message); };
const identifier = value => { need(typeof value === 'string' && ID.test(value), 400, 'invalid_id', '提案编号无效。'); return value; };
function fields(value, required, optional = [], exact = true) {
  need(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype && Object.getOwnPropertySymbols(value).length === 0, 400, 'invalid_input', '只接受普通数据对象。');
  const own = Object.getOwnPropertyDescriptors(value), allowed = [...required, ...optional];
  need(required.every(k => Object.hasOwn(own, k)) && (!exact || Object.keys(own).every(k => allowed.includes(k)))
    && allowed.filter(k => Object.hasOwn(own, k)).every(k => own[k].enumerable && Object.hasOwn(own[k], 'value')), 400, 'invalid_input', '字段缺失、含访问器或未授权能力字段。');
  return Object.fromEntries(allowed.filter(k => Object.hasOwn(own, k)).map(k => [k, own[k].value]));
}
function copyData(raw, maximum = 512 * 1024) {
  let count = 0, bytes = 0; const ancestors = new Set();
  function copy(value, depth) {
    need(++count <= 40000 && depth <= 24, 400, 'invalid_input', '提案数据结构超限。');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') { bytes += Buffer.byteLength(value); need(value.isWellFormed() && bytes <= maximum, 400, 'invalid_input', '提案文本无效或超限。'); return value; }
    if (typeof value === 'number') { need(Number.isFinite(value), 400, 'invalid_input', '提案数值必须有限。'); return value; }
    const array = Array.isArray(value);
    need(value && typeof value === 'object' && Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype) && !ancestors.has(value), 400, 'invalid_input', '仅接受无循环纯JSON。');
    const keys = Reflect.ownKeys(value); need(keys.length <= 40000, 400, 'invalid_input', '字段数量超限。');
    const own = Object.getOwnPropertyDescriptors(value), length = array ? own.length.value : 0;
    need(!array || length <= 2000 && keys.length === length + 1, 400, 'invalid_input', '数组必须连续且有界。');
    ancestors.add(value); const result = array ? [] : {};
    for (const key of keys) {
      if (array && key === 'length') continue;
      need(typeof key === 'string' && key.isWellFormed() && !['__proto__', 'prototype', 'constructor'].includes(key) && own[key].enumerable && Object.hasOwn(own[key], 'value')
        && (!array || /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < length), 400, 'invalid_input', '数据不能含访问器、符号或附加数组字段。');
      bytes += Buffer.byteLength(key); need(bytes <= maximum, 400, 'invalid_input', '数据超出字节预算。'); result[key] = copy(own[key].value, depth + 1);
    }
    ancestors.delete(value); return result;
  }
  const value = copy(raw, 0); need(Buffer.byteLength(JSON.stringify(value)) <= maximum, 400, 'invalid_input', '编码后数据超限。'); return value;
}
const feedbackText = value => { need(typeof value === 'string' && value.trim() && value.length <= 5000, 400, 'invalid_feedback', '请提供最多5000字符的审阅依据。'); return value; };
const known = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
async function directory(value) {
  need(typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') && path.resolve(value) !== path.parse(value).root, 500, 'invalid_root', '需要专用可信绝对目录。');
  const absolute = path.resolve(value); let at = path.parse(absolute).root;
  for (const part of absolute.slice(at.length).split(path.sep).filter(Boolean)) {
    at = path.join(at, part); try { await mkdir(at, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const stat = await lstat(at); need(stat.isDirectory() && !stat.isSymbolicLink() && samePath(await realpath(at), at), 500, 'invalid_root', '目录父链不可使用链接。');
  }
  return absolute;
}
function race(callback, signal) {
  if (signal.aborted) return Promise.reject(new Error('interrupted'));
  let abort; const pending = Promise.resolve().then(() => { if (signal.aborted) throw new Error('interrupted'); return callback(); });
  const stop = new Promise((_, reject) => { abort = () => reject(new Error('interrupted')); signal.addEventListener('abort', abort, { once: true }); });
  return Promise.race([pending, stop]).finally(() => signal.removeEventListener('abort', abort));
}

const stepIdentifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value);
const listValue = value => Array.isArray(value) ? value : [];

function variableReferences(request) {
  const names = typeof request?.path === 'string' ? [...request.path.matchAll(/\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}/gu)].map(match => match[1]) : [];
  const pending = [request?.body, ...listValue(request?.assertions).filter(item => item?.op === 'jsonEquals').map(item => item.value)];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (Object.hasOwn(value, '$var') && stepIdentifier(value.$var)) names.push(value.$var);
    else pending.push(...Object.values(value));
  }
  return new Set(names);
}

function dependencyDiagnostics(steps) {
  const positions = new Map(steps.map((step, index) => [step?.id, index]));
  const ancestors = new Map(), captureSources = new Map(), issues = [];
  for (const [index, step] of steps.entries()) {
    if (!stepIdentifier(step?.id)) continue;
    const prior = new Set();
    if (!Array.isArray(step.dependsOn) || step.dependsOn.some(value => !stepIdentifier(value))) {
      issues.push(`${step.id} 的 dependsOn 必须是前序步骤编号的字符串数组`);
    }
    for (const dependency of listValue(step.dependsOn).filter(stepIdentifier)) {
      const position = positions.get(dependency);
      if (position === undefined) issues.push(`${step.id} 引用了不存在的依赖 ${dependency}`);
      else if (position >= index) issues.push(`${step.id} 引用了并非前序的依赖 ${dependency}`);
      else { prior.add(dependency); for (const inherited of ancestors.get(dependency) ?? []) prior.add(inherited); }
    }
    const requests = step.type === 'request' ? [step.request] : step.type === 'concurrent' ? listValue(step.requests) : [];
    for (const request of requests) for (const name of variableReferences(request)) {
      const source = captureSources.get(name);
      if (!source) issues.push(`${step.id} 使用的 ${name} 没有前序捕获`);
      else if (!prior.has(source)) issues.push(`${step.id} 使用 ${name}，缺少对捕获步骤 ${source} 的依赖`);
    }
    for (const request of requests) for (const capture of listValue(request?.captures)) {
      if (stepIdentifier(capture?.name)) captureSources.set(capture.name, step.id);
    }
    ancestors.set(step.id, prior);
    if (issues.length >= 8) break;
  }
  return issues.slice(0, 8);
}

export function runtimeVerificationRequirements(context) {
  const artifactIds = new Set((context.artifactSteps ?? []).flatMap(step => step.requirementIds));
  return context.requirements.filter(requirement => !artifactIds.has(requirement.id));
}
const remainingRuntimeHttpSteps = (context, steps = []) => HTTP_LIMITS.steps - (context.artifactSteps?.length ?? 0) - steps.length;

function httpTaskGaps(steps, context) {
  if (context.task.dependencyExecution !== true) return [];
  return missingHttpTaskChecks({ steps, tasks: context.task.tasks, requirements: context.requirements.map(item => item.id),
    engineeringContract: context.engineeringContract, artifactIds: (context.artifactSteps ?? []).flatMap(step => step.requirementIds) });
}

export function describeHttpTaskGaps(steps, context) {
  return describeHttpGaps(httpTaskGaps(steps, context));
}

function describeHttpGaps(gaps) {
  if (!gaps.length) return '';
  const examples = gaps.slice(0, 8).map(gap => gap.kind === 'owned_route_status_missing'
    ? `${gap.taskId} 的 ${gap.method} ${gap.path}` : `${gap.taskId} 的 ${gap.requirementId}`).join('、');
  const closures = gaps.filter(gap => gap.stepId || gap.kind === 'owned_route_status_missing').slice(0, 4).map(describeHttpTaskClosureIssue);
  return `逐任务 HTTP 缺少可运行的直接断言：${examples}。${closures.join(' ')}在已确认路由或页面上提供直接断言。当前任务的持久化可用自己的写入、重启与读取依赖链。没有实际前置状态要求的页面 GET 可直接请求。`;
}

const actionableHttpGaps = (steps, missing, context) => httpTaskGaps(steps, context).filter(gap =>
  gap.kind === 'owned_route_status_missing' || gap.stepId || !missing.includes(gap.requirementId));

const httpGapIdentity = gap => gap.kind === 'owned_route_status_missing'
  ? JSON.stringify([gap.taskId, gap.method, gap.path, gap.expectedStatus]) : JSON.stringify([gap.taskId, gap.requirementId]);

function supplementCanCoverHttpGap(gap, missing, context) {
  if (gap.kind !== 'owned_route_status_missing') return missing.includes(gap.requirementId);
  const route = context.engineeringContract.routes.find(item => item.method === gap.method && item.path === gap.path);
  const targets = new Set(route?.requirementIds.filter(id => missing.includes(id)) ?? []);
  const byId = new Map(context.task.tasks.map(task => [task.id, task]));
  const pending = [gap.taskId], seen = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const task = byId.get(id);
    if (task.requirementIds.some(requirementId => targets.has(requirementId))) return true;
    pending.push(...task.dependsOn);
  }
  return false;
}

function describeHttpTaskClosureIssue({ kind, taskId, checkId, stepId, method, path, ownerTaskIds, unavailableFiles, requirementIds = [], expectedStatus = '2xx', dependency }) {
  if (kind === 'owned_route_status_missing') {
    const blocked = dependency ? describeHttpTaskClosureIssue({ taskId, ...dependency }) : '';
    return `为任务 ${taskId} 直接请求它交付的 ${method} ${path}，断言约定状态 ${expectedStatus}。通过该任务及其已就绪前置建立独立数据，避免依赖后续任务。${blocked}`;
  }
  const reason = ownerTaskIds?.length ? `${method} ${path} 由尚未完成的任务 ${ownerTaskIds.join('、')} 交付`
    : unavailableFiles?.length ? `访问的页面文件 ${unavailableFiles.join('、')} 尚未交付`
      : `只涉及该任务及前置任务尚未交付的需求 ${requirementIds.join('、')}`;
  return `任务 ${taskId} 不能在当前阶段执行 HTTP 检查 ${checkId}，因为它包含步骤 ${stepId}，该步骤${reason}。`;
}

const directJsonField = /^\$\.([A-Za-z_][A-Za-z0-9_]*)$/u;
function compileJsonObjectAssertions(definition) {
  const draft = structuredClone(definition);
  const conversions = [];
  for (const step of draft.steps) {
    const requests = step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : [];
    for (const request of requests) {
      const rootLengths = request.assertions.filter(assertion => assertion.op === 'jsonLength' && assertion.path === '$');
      if (!rootLengths.length) continue;
      const objectFields = request.assertions.filter(assertion => ['jsonEquals', 'jsonExists'].includes(assertion.op)
        && directJsonField.test(assertion.path));
      if (!objectFields.length) continue;
      const exact = new Map();
      for (const field of objectFields) {
        if (field.op !== 'jsonEquals' || field.value !== null && typeof field.value === 'object') continue;
        const [, name] = directJsonField.exec(field.path);
        if (exact.has(name) && exact.get(name) !== field.value) {
          fail(400, 'invalid_model_response', `请求 ${request.id} 对 ${field.path} 给出了冲突的精确断言。`,
            { compilationFailure: { kind: 'http_object_assertion', stepId: step.id, assertionId: field.id } });
        }
        exact.set(name, field.value);
      }
      for (const length of rootLengths) {
        const complete = length.value > 0 && exact.size === length.value && objectFields.every(field => exact.has(directJsonField.exec(field.path)[1]))
          && !request.assertions.some(assertion => ['jsonEquals', 'jsonExists', 'jsonLength'].includes(assertion.op) && assertion.path.startsWith('$['));
        if (!complete) {
          fail(400, 'invalid_model_response', `请求 ${request.id} 的断言 ${length.id} 试图用 jsonLength 数 JSON 对象属性，但现有断言未精确确定整个对象。按工程合同提交完整对象的 jsonEquals 或分别断言已确认字段。`,
            { compilationFailure: { kind: 'http_object_assertion', stepId: step.id, assertionId: length.id } });
        }
        length.op = 'jsonEquals';
        length.value = Object.fromEntries(exact);
        conversions.push({ stepId: step.id, requestId: request.id, assertionId: length.id });
      }
    }
  }
  return { definition: draft, conversions };
}

export function describeBrowserTaskPrefixIssue({ taskId, checkId, stepId, requirementIds, method, path, ownerTaskId, resultTestId, sourceStepId, sourceSession, consumerSession }) {
  if (sourceStepId) return `任务 ${taskId} 不能使用断言 ${checkId}。会话 ${consumerSession} 的步骤 ${stepId} 使用了在 ${sourceSession} 由 ${sourceStepId} 确认创建的卡片，但本任务没有执行那段准备数据。请保留原来的创建与结果步骤，或在当前会话先创建卡片再验证。`;
  if (resultTestId) return `任务 ${taskId} 不能使用断言 ${checkId}。同会话步骤 ${stepId} 观察了后续任务 ${ownerTaskId} 才交付的 ${resultTestId}。请先用当前可用的列表、卡片或状态观察本任务的实际结果和持久化，再保留后续任务的结果检查。`;
  if (ownerTaskId) return `任务 ${taskId} 不能使用断言 ${checkId}。同会话此前的卡片操作 ${stepId} 由 ${ownerTaskId} 交付${method && path ? `（${method} ${path}）` : ''}。请在该操作前完成当前任务的结果与持久化断言，保留后续任务的真实操作。`;
  return `任务 ${taskId} 不能使用断言 ${checkId}。同会话此前的步骤 ${stepId} 仅涉及该任务和其前置任务尚未交付的需求 ${requirementIds.join('、')}。请在这些后续操作前完成该任务的真实结果断言，或为该任务安排独立会话。`;
}

export function describeMissingBrowserDelete({ ownerTaskId, page, testId, itemTestId }) {
  return `${ownerTaskId} 缺少 ${page} 上指定卡片的删除场景。用 ${itemTestId} 定位已经存在的卡片，触发 ${testId}，再核对删除后的实际结果。保留已有的统计、拖拽和查询断言。`;
}

function retryDiagnostic(proposal, context, { httpOnly = false } = {}) {
  const requirements = context.requirements.map(item => item.id);
  const runtime = runtimeVerificationRequirements(context);
  const targetIds = httpOnly ? verificationHttpFocus(runtime, undefined, undefined,
    httpFocusPriorityRequirementIds(context.task, context.engineeringContract)).focus.map(item => item.id) : runtime.map(item => item.id);
  const steps = listValue(proposal?.steps);
  const hints = [];
  const sessionArray = values => Array.isArray(values) && new Set(values).size === values.length && values.every(stepIdentifier);
  const fixSessions = '会话声明只能是唯一字符串数组，例如 ["owner","operator"]。不要在 sessions 放对象、凭据或角色。';
  if (!sessionArray(proposal?.sessions)) hints.push(`HTTP sessions 无效。${fixSessions} request.session 必须是已声明会话名，匿名请求不提供该字段。`);
  if (proposal?.browser && !sessionArray(proposal.browser.sessions)) hints.push(`浏览器 sessions 无效。${fixSessions} 每个浏览器步骤都必须引用已声明会话。`);
  if (steps.length > HTTP_LIMITS.steps) hints.push(`上一稿有 ${steps.length} 个 HTTP 步骤，硬上限为 ${HTTP_LIMITS.steps}。先把相同会话与业务数据按状态路径编排，合并同一请求的多项断言并保留必要负例，再生成完整清单。`);
  const browserShape = browserStageShapeIssue(proposal?.browser, verificationModelPolicy.browserStepLimit) ?? diagnoseBrowserScenarioShape(proposal?.browser);
  if (browserShape) hints.push(browserShape.message);
  try {
    if (httpOnly) {
      const inspected = inspectStagedHttp(proposal, { requirements: runtime.map(item => item.id), binding: context.binding, engineeringContract: context.engineeringContract });
      if (!inspected.missing.length) {
        const gaps = describeHttpTaskGaps(inspected.proposal.steps, context);
        if (gaps) hints.push(gaps);
      }
    }
    else inspectVerificationProposal({ proposal, requirements, binding: context.binding, tasks: context.task.tasks });
  }
  catch (error) {
    // Reuse only fixed diagnostics from the platform validators.
    if (['invalid_staged_http', 'invalid_contract', 'invalid_browser_scenario'].includes(error.code)) hints.push(error.message);
  }
  const covered = new Set(steps.flatMap(step => listValue(step?.requirementIds)));
  const missing = targetIds.filter(id => !covered.has(id));
  if (missing.length) hints.push(`HTTP 步骤缺少需求编号 ${missing.join('、')}。请为这些需求补齐有实际断言的检查。`);
  const dependencies = dependencyDiagnostics(steps);
  if (dependencies.length) hints.push(`请修正步骤依赖或捕获顺序。${dependencies.join('；')}。`);
  if (httpOnly) return hints.join('\n') || '请按已确认工程接口重写 HTTP 阶段清单并复核真实前置状态。';
  const missingDrag = missingVerifiedDrags(proposal?.browser, context.dragRequirements);
  if (missingDrag.length) hints.push('需要同一会话的真实拖拽和目标列结果断言，覆盖 ' + missingDrag.join('、')
    + '。使用 sourceText 精确定位卡片，然后紧接 containsItem，同一目标列、卡片选择器与标题。');
  const missingOrders = missingVerifiedItemOrders(proposal?.browser, context);
  if (missingOrders.length) hints.push(`排序 ${missingOrders.join('、')} 需要同一会话和列表的两次 itemOrder，期间进行一次真实排序操作。两次卡片标题集合相同且顺序不同，数量或成员存在无法证明顺序。`);
  const missingViewport = missingViewportProofs(proposal?.browser, context.requirements);
  if (missingViewport.length) hints.push('请用 fitsViewport 核对所声明页面及布局区域在两个视口的横向适配，覆盖 ' + missingViewport.join('、') + '。');
  const missingBrowser = missingObservableBrowserRequirements(proposal, context.engineeringContract.views);
  if (missingBrowser.length) hints.push(`浏览器业务断言缺少页面相关需求编号 ${missingBrowser.join('、')}。请补充对应的可观察结果断言；仅打开页面或执行点击不构成检查。`);
  if (!proposal?.browser) hints.push('上一稿缺少浏览器清单。请补充访问和能够验证业务结果的浏览器断言。');
  else {
    const counterSteps = repeatedCounterSteps(proposal).map(step => step.id).filter(stepIdentifier).slice(0, 8);
    if (counterSteps.length) hints.push(`浏览器步骤 ${counterSteps.join('、')} 的总数显示和列表条目须使用不同检查目标。`);
  }
  return hints.join('\n') || '上一稿未能成为可用于开发的联合清单。请依据工程接口和验收条件重写完整清单。';
}
function planningArchitecture(artifacts) {
  need(Array.isArray(artifacts) && Object.getPrototypeOf(artifacts) === Array.prototype && artifacts.length <= 2000
    && Reflect.ownKeys(artifacts).length === artifacts.length + 1, 400, 'invalid_input', '规划产物列表无效。');
  const entries = Object.getOwnPropertyDescriptors(artifacts);
  let architecture;
  for (let index = 0; index < artifacts.length; index++) {
    const entry = entries[index];
    need(entry?.enumerable && Object.hasOwn(entry, 'value'), 400, 'invalid_input', '规划产物必须为普通数据。');
    const { name } = fields(entry.value, ['name'], [], false);
    if (name === 'architecture.md' && !architecture) architecture = fields(entry.value, ['name', 'content'], [], false);
  }
  return architecture ? [architecture] : [];
}

function confirmedBehaviorReviews(raw, run) {
  if (raw === undefined || !run.approvals.spec?.meetingRevision) return [];
  const { currentRoundId, rounds } = fields(raw, ['currentRoundId', 'rounds'], [], false);
  need(Array.isArray(rounds) && rounds.length <= 100, 409, 'stale_planning', '规格评审轮次记录无效。');
  const current = rounds.find(round => fields(round, ['id'], [], false).id === currentRoundId);
  const round = fields(current, ['confirmation', 'bundleRevision', 'featureReviews'], [], false);
  const confirmation = fields(round.confirmation, ['bundleRevision', 'specRevision'], [], false);
  need(round.bundleRevision === run.approvals.spec.meetingRevision && confirmation.bundleRevision === round.bundleRevision
    && confirmation.specRevision === run.specRevision, 409, 'stale_planning', '必验行为与当前联合确认版本不匹配。');
  return copyData(round.featureReviews, verificationModelPolicy.contextBytes);
}

function planningData(raw, projectId, runId) {
  const pair = fields(raw, ['project', 'run']);
  const project = fields(pair.project, ['id'], ['currentSourceRevision', 'sourceGeneration'], false);
  const { specReview, ...runFields } = fields(pair.run, ['id', 'projectId', 'workflowVersion', 'sourceSnapshot', 'sourceRevision', 'spec', 'specRevision', 'planRevision', 'approvals', 'tasks', 'artifacts', 'engineeringPlan', 'review', 'status', 'stages'], ['sourceSuperseded', 'sourceGeneration', 'specQuestions', 'dependencyExecution', 'executionPreference', 'verificationBehaviorVersion', 'specReview'], false);
  const generation = value => { need(value === undefined || Number.isSafeInteger(value) && value >= 0, 409, 'stale_planning', '需求来源代次无效。'); return value === undefined ? 0 : value; };
  const projectGeneration = generation(project.sourceGeneration), runGeneration = generation(runFields.sourceGeneration);
  // Legacy absence/undefined is the only default; never repair malformed persisted attribution.
  if (runFields.sourceGeneration === undefined) delete runFields.sourceGeneration;
  need(!Object.hasOwn(runFields, 'dependencyExecution') || runFields.dependencyExecution === true,
    409, 'stale_planning', '当前计划的依赖执行标记无效。');
  // The plan revision binds architecture.md. Exported meeting minutes, evidence
  // and reports are history, outside the verification proposal's input budget.
  const run = copyData({ ...runFields, artifacts: planningArchitecture(runFields.artifacts) }, 2 * 1024 * 1024);
  if (Object.hasOwn(run, 'executionPreference')) {
    const choice = run.executionPreference;
    need(choice && ['overall', 'dependency'].includes(choice.mode) && Number.isSafeInteger(choice.version) && choice.version > 0
      && (choice.mode === 'dependency') === (run.dependencyExecution === true), 409, 'stale_planning', '当前计划的开发执行方式无效。');
  }
  need(project.id === projectId && run.id === runId && run.projectId === projectId, 404, 'not_found', '未找到该项目运行。');
  need(run.workflowVersion === 2 && run.sourceSuperseded !== true && (!Object.hasOwn(project, 'currentSourceRevision') || project.currentSourceRevision === run.sourceRevision)
    && projectGeneration === runGeneration, 409, 'stale_planning', '需求来源已变化或不是当前新版运行。');
  try {
    assertSpecApproval(run);
    need(contentRevision(run.sourceSnapshot) === run.sourceRevision && planningRevision(run) === run.planRevision && run.approvals.plan?.revision === run.planRevision
      && run.approvals.plan.specRevision === run.specRevision && run.review?.passed === true && !run.review.issues?.length && ['succeeded', 'running'].includes(run.status)
      && !run.stages.some(s => s.status === 'running' && s.id !== 'export'), 409, 'approval_required', '当前规格和工程计划须先完成双确认。');
    const engineering = assertEngineeringAlignment(run);
    need(run.tasks.length > 0 && [run.sourceRevision, run.specRevision, run.planRevision, engineering.hash].every(v => typeof v === 'string' && HASH.test(v)), 409, 'approval_required', '当前版本绑定不完整。');
    const binding = { projectId, runId, specRevision: run.specRevision, planRevision: run.planRevision };
    const context = { binding, task: { title: run.spec.title, summary: run.spec.summary, goals: run.spec.goals, roles: run.spec.roles, constraints: run.spec.constraints,
      ...(run.dependencyExecution === true ? { dependencyExecution: true } : {}),
      ...(run.executionPreference?.mode === 'overall' ? { executionMode: 'overall' } : {}),
      acceptanceScenarios: run.spec.acceptanceScenarios, tasks: run.tasks.map(executionWorkflowTask) },
    requirements: run.spec.requirements.map(r => ({ id: r.id, text: `${r.title}\n${r.description}\n${r.acceptance.join('\n')}` })),
    engineeringContract: { entities: engineering.proposal.entities, routes: engineering.proposal.routes, views: engineering.proposal.views, roleDefinitions: engineering.roleDefinitions } };
    const { artifacts, drag } = approvedRepositoryObligations(run.spec, engineering);
    if (artifacts.length) context.artifactSteps = artifacts;
    if (drag.length) context.dragRequirements = drag;
    if (run.verificationBehaviorVersion === 1) context.behaviorRequirements = approvedVerificationBehaviors(run.spec, engineering.proposal,
      confirmedBehaviorReviews(specReview, run));
    copyData(context, verificationModelPolicy.contextBytes);
    const fullBinding = { ...binding, sourceRevision: run.sourceRevision, sourceGeneration: runGeneration, engineeringHash: engineering.hash,
      contextHash: contentRevision(context), policyHash: verificationPlanningPolicy.hash };
    return { context, binding: fullBinding, key: contentRevision(fullBinding) };
  } catch (e) { if (failures.has(e)) throw e; fail(409, 'approval_required', '当前规格、计划和工程草案不一致或尚未确认。'); }
}

/** Stores structural proposals only. No compile, beginCoding or runner capability is exposed. */
export function inspectVerificationPlanning(raw, projectId, runId) {
  return planningData(raw, projectId, runId);
}

export function hasDependencyExecutionDefinition(definition) {
  return Array.isArray(definition?.taskScopes) && definition.taskScopes.length >= 2
    && Array.isArray(definition.steps) && definition.steps.length > 0
    && Array.isArray(definition.browser?.steps) && definition.browser.steps.length > 0;
}

export const DEPENDENCY_SCOPE_COVERAGE_ERROR = 'dependency_verification_coverage_required';
export const dependencyExecutionDefinitionReason = '按图执行须先确认当前计划的联合 HTTP 与浏览器验收清单。请编辑草案或人工导入 JSON，使用 taskScopes 为每个任务关联两类验收断言。';

function assertDependencyExecutionDefinition(snapshot, definition) {
  need(snapshot.context.task.dependencyExecution !== true || hasDependencyExecutionDefinition(definition),
    409, 'dependency_execution_definition_required', dependencyExecutionDefinitionReason);
}

export async function createVerificationPlanningService(options) {
  const ownOptions = fields(options, ['rootDir', 'getPlanning'], ['getPlanningSync', 'config', 'getConfig', 'timeoutMs', 'cleanupMs', 'dependencies']);
  const { getPlanning, timeoutMs: requestTimeoutMs = verificationModelPolicy.requestTimeoutMs, cleanupMs = 250 } = ownOptions;
  need(typeof getPlanning === 'function' && (ownOptions.getPlanningSync === undefined || typeof ownOptions.getPlanningSync === 'function')
    && Number.isInteger(requestTimeoutMs) && requestTimeoutMs >= 1 && requestTimeoutMs <= verificationModelPolicy.requestTimeoutMs
    && Number.isInteger(cleanupMs) && cleanupMs >= 1 && cleanupMs <= 2000, 500, 'invalid_config', '提案服务时限或规划入口无效。');
  const operationTimeoutMs = Math.min(requestTimeoutMs, 60_000);
  need(ownOptions.getConfig === undefined || typeof ownOptions.getConfig === 'function', 500, 'invalid_config', '模型配置入口无效。');
  const initialPublicConfig = getModelConfig();
  const initialSelected = fields(ownOptions.getConfig ? { baseUrl: '', model: '', apiKey: '', thinking: undefined, jsonMode: undefined } : ownOptions.config ?? { baseUrl: initialPublicConfig.baseUrl, model: initialPublicConfig.model, apiKey: process.env.LLM_API_KEY || '' }, ['baseUrl', 'model'], ['apiKey', 'thinking', 'jsonMode', 'pricing', 'wireFormat', 'codexExecutable']);
  const initialControls = snapshotModelControls(initialSelected);
  const initialConfig = { ...copyData(Object.fromEntries(Object.entries(initialSelected).filter(([key]) => !['thinking', 'jsonMode'].includes(key))), 8192), thinking: initialControls.thinking, jsonMode: initialControls.jsonMode };
  const secrets = new Set();
  function modelSelection() {
    try {
      const supplied = fields(ownOptions.getConfig ? ownOptions.getConfig() : initialConfig, ['baseUrl', 'model'], ['apiKey', 'thinking', 'jsonMode', 'pricing', 'wireFormat', 'codexExecutable']);
    const controls = snapshotModelControls(supplied);
      const modelPrice = configuredModelPrice(supplied);
      const values = copyData(Object.fromEntries(Object.entries(supplied).filter(([key]) => !['thinking', 'jsonMode', 'pricing'].includes(key))), 8192);
    need(typeof values.baseUrl === 'string' && typeof values.model === 'string' && (values.apiKey === undefined || typeof values.apiKey === 'string'), 500, 'invalid_config', '模型配置无效。');
    const settings = Object.freeze({ ...values, thinking: controls.thinking, jsonMode: controls.jsonMode });
    try { strictHttpEndpoint(settings); } catch { fail(500, 'invalid_config', '测试模型的严格 HTTP 回包配置无效。'); }
    if (settings.apiKey) secrets.add(settings.apiKey);
    noSecret({ model: settings.model });
      return { settings, modelPrice, ready: !!settings.baseUrl.trim() && !!settings.model.trim() && (!!ownOptions.getConfig || ownOptions.config !== undefined || initialPublicConfig.configured),
        contractRevision: contentRevision({ policyHash: verificationPlanningPolicy.hash, endpoint: settings.baseUrl.trim(), model: settings.model.trim(), controls, timeoutMs: requestTimeoutMs,
          ...(settings.wireFormat ? { wireFormat: settings.wireFormat } : {}), ...(settings.codexExecutable ? { codexExecutable: settings.codexExecutable } : {}), ...(modelPrice ? { modelPrice } : {}) }) };
    } catch (error) {
      if (!ownOptions.getConfig) throw error;
      return { settings: Object.freeze({ baseUrl: '', model: '', apiKey: '', thinking: undefined, jsonMode: undefined }), ready: false,
        contractRevision: contentRevision({ policyHash: verificationPlanningPolicy.hash, configured: false, timeoutMs: requestTimeoutMs }) };
    }
  }
  const deps = fields(ownOptions.dependencies === undefined ? {} : ownOptions.dependencies, [], ['createModel', 'writeReceipt', 'isProcessAlive', 'readPriorBrowser']);
  for (const value of Object.values(deps)) need(typeof value === 'function', 500, 'invalid_config', '可信依赖必须是函数。');
  const createModel = deps.createModel ?? createVerificationModel;
  function noSecret(value) { for (const key of secrets) need(!guardModelContent(JSON.stringify(value), key, 512 * 1024).credentialResponse, 400, 'credential_response', '资料包含配置凭据，拒绝保存或发送。'); }
  modelSelection();
  const root = await directory(ownOptions.rootDir), receipts = await directory(path.join(root, 'receipts')), filename = path.join(root, 'verification.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) { try { const s = await lstat(filename + suffix); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1, 500, 'invalid_root', '私有数据库不可使用链接。'); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  const db = new DatabaseSync(filename);
  try { await chmod(filename, 0o600); db.exec(`PRAGMA busy_timeout=1000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY,token TEXT,pid INTEGER);
    CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,run_id TEXT NOT NULL,owner TEXT NOT NULL,attempt INTEGER NOT NULL,
    context_key TEXT NOT NULL,snapshot TEXT NOT NULL,status TEXT NOT NULL,active INTEGER NOT NULL,proposal TEXT,revision TEXT,manifest_hash TEXT,rejected_hash TEXT,
    history TEXT NOT NULL,approval TEXT,model TEXT,input_tokens INTEGER,output_tokens INTEGER,finish_reason TEXT,receipt_state TEXT NOT NULL,receipt_hash TEXT,receipt_bytes INTEGER,
    dispatched INTEGER NOT NULL DEFAULT 0,error TEXT,started_at TEXT NOT NULL,finished_at TEXT);
    CREATE TABLE IF NOT EXISTS rejections(context_key TEXT NOT NULL,manifest_hash TEXT NOT NULL,PRIMARY KEY(context_key,manifest_hash));
    CREATE INDEX IF NOT EXISTS rejected_manifest ON rejections(manifest_hash);
    CREATE TABLE IF NOT EXISTS execution_freezes(proposal_id TEXT PRIMARY KEY,context_key TEXT NOT NULL,revision TEXT NOT NULL,manifest_hash TEXT NOT NULL,started_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS worker_executions(job_id TEXT PRIMARY KEY,execution_id TEXT UNIQUE NOT NULL,proposal_id TEXT NOT NULL,
      context_key TEXT NOT NULL,revision TEXT NOT NULL,manifest_hash TEXT NOT NULL,approval_hash TEXT NOT NULL,phase TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS active_project ON proposals(project_id,active);
    CREATE UNIQUE INDEX IF NOT EXISTS run_attempt ON proposals(project_id,run_id,attempt);`);
    if (!db.prepare('PRAGMA table_info(proposals)').all().some(column => column.name === 'origin')) db.exec("ALTER TABLE proposals ADD COLUMN origin TEXT NOT NULL DEFAULT 'model' CHECK(origin IN ('model','manual'))");
    db.exec('COMMIT'); }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} db.close(); throw e; }
  const owner = randomUUID(), states = new Map(), operations = new Set(), barriers = new Map(), generations = new Map(), control = createVerificationControl(), handles = new Map(), executions = new Map(), workerGrants = new WeakMap();
  let closing = false, closed = false, shutdownPromise;
  const transaction = work => { db.exec('BEGIN IMMEDIATE'); try { const value = work(); db.exec('COMMIT'); return value; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  try { transaction(() => {
    const old = db.prepare('SELECT * FROM owner WHERE id=1').get();
    let alive = false; if (old?.token) { try { alive = deps.isProcessAlive ? deps.isProcessAlive(old.pid) : (process.kill(old.pid, 0), true); } catch (e) { alive = e.code !== 'ESRCH'; } }
    need(!alive, 409, 'owner_active', '该提案目录已有活动控制器。');
    db.prepare(`UPDATE proposals SET status='reconciliation_required',active=1,
      error=CASE WHEN status='reconciliation_required' AND error IS NOT NULL THEN error ELSE 'interrupted' END,
      receipt_state=CASE WHEN receipt_state='writing' THEN 'unknown' ELSE receipt_state END
      WHERE active=1 AND NOT EXISTS(SELECT 1 FROM worker_executions w WHERE w.proposal_id=proposals.id AND w.phase='active')`).run();
    db.prepare('INSERT INTO owner VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,pid=excluded.pid').run(owner, process.pid);
  }); } catch (e) { db.close(); throw e; }
  const owns = () => !closed && db.prepare('SELECT token FROM owner WHERE id=1').get()?.token === owner;
  const available = () => { need(owns(), 409, 'stale_owner', '提案控制器归属已失效。'); need(!closing, 503, 'shutting_down', '提案服务正在停止。'); };
  const active = pid => !!db.prepare('SELECT 1 FROM proposals WHERE project_id=? AND active=1 LIMIT 1').get(pid);
  const admission = (pid, generation = generations.get(pid) ?? 0) => { available(); need(!barriers.has(pid), 409, 'project_checkpoint', '项目正在安全检查点。'); need((generations.get(pid) ?? 0) === generation, 409, 'stale_planning', '项目检查点已变化。'); };
  const select = id => db.prepare('SELECT * FROM proposals WHERE id=?').get(id);
  function retainedWorkerSnapshot(current, row) {
    if (!current || row?.status !== 'approved' || row.active || !row.approval || !HASH.test(row.manifest_hash ?? '')) return null;
    const saved = JSON.parse(row.snapshot), policyHash = retainedWorkerVerificationPolicies.get(saved.binding?.policyHash);
    if (!policyHash || saved.policyRenewal || saved.key !== row.context_key || !matchesVerificationPlanningContext(current, saved)) return null;
    const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(row.id);
    if (frozen?.context_key !== row.context_key || frozen.revision !== row.revision || frozen.manifest_hash !== row.manifest_hash) return null;
    const completed = db.prepare(`SELECT 1 FROM worker_executions WHERE proposal_id=? AND phase='completed'
      AND context_key=? AND revision=? AND manifest_hash=? AND approval_hash=? LIMIT 1`)
      .get(row.id, row.context_key, row.revision, row.manifest_hash, digest(row.approval));
    if (!completed) return null;
    const approval = JSON.parse(row.approval), definition = JSON.parse(row.proposal);
    const approved = approval.revision === row.revision && approval.phase === 'definition_only' && approval.coverage === 'structural_only'
      && revisionOf(definition, saved) === row.revision && JSON.parse(row.history).some(entry => entry.status === 'approve'
        && entry.revision === row.revision && entry.manifestHash === row.manifest_hash
        && contentRevision(entry.proposal) === contentRevision(definition));
    return approved ? { ...current, binding: saved.binding, key: saved.key,
      ...(policyHash !== verificationPolicyHash ? { retainedManifest: { policyHash, manifestHash: row.manifest_hash } } : {}) } : null;
  }
  // The DSL manifest already binds project/run/spec/plan, requirements and DSL
  // policy. A service implementation fingerprint must not erase a human reject.
  const rejectedManifest = manifestHash => !!db.prepare('SELECT 1 FROM rejections WHERE manifest_hash=? LIMIT 1').get(manifestHash);
  const originCount = (input, origin) => db.prepare('SELECT COUNT(*) n FROM proposals WHERE project_id=? AND run_id=? AND origin=?').get(input.projectId, input.runId, origin).n;
  const nextAttempt = input => db.prepare('SELECT COALESCE(MAX(attempt),0)+1 n FROM proposals WHERE project_id=? AND run_id=?').get(input.projectId, input.runId).n;
  function frozenPlanning(binding) {
    return db.prepare('SELECT p.snapshot FROM execution_freezes f JOIN proposals p ON p.id=f.proposal_id WHERE p.project_id=? AND p.run_id=?').all(binding.projectId, binding.runId)
      .some(item => { const saved = JSON.parse(item.snapshot).context.binding;
        return ['projectId', 'runId', 'specRevision', 'planRevision'].every(key => saved[key] === binding[key]); });
  }
  const lookup = input => { const row = select(input.proposalId); need(row && row.project_id === input.projectId && row.run_id === input.runId, 404, 'not_found', '未找到该运行提案。'); return row; };
  const latestModel = input => db.prepare("SELECT * FROM proposals WHERE project_id=? AND run_id=? AND origin='model' ORDER BY attempt DESC LIMIT 1").get(input.projectId, input.runId);
  const repairable = row => row && mayRepairVerificationFailure({ status: row.status, receiptState: row.receipt_state,
    errorCode: row.error, finishReason: row.finish_reason });

  function interruptedRepairSource(snapshot, interrupted, wireFormat) {
    if (!snapshot || interrupted?.origin !== 'model' || interrupted.status !== 'reconciliation_required' || interrupted.active !== 1
      || !isVerificationRepairInterruption(interrupted.error) || states.has(interrupted.id)
      || interrupted.receipt_state !== 'not_received' || interrupted.dispatched !== 1 || !Number.isFinite(Date.parse(interrupted.finished_at))
      || [interrupted.proposal, interrupted.revision, interrupted.manifest_hash, interrupted.approval, interrupted.receipt_hash,
        interrupted.receipt_bytes, interrupted.model, interrupted.finish_reason, interrupted.input_tokens, interrupted.output_tokens].some(value => value !== null)
      || db.prepare('SELECT 1 FROM proposals WHERE project_id=? AND id<>? AND active=1 LIMIT 1').get(interrupted.project_id, interrupted.id)
      || db.prepare('SELECT 1 FROM worker_executions WHERE proposal_id=?').get(interrupted.id)
      || frozenPlanning(snapshot.context.binding)) return null;
    const saved = JSON.parse(interrupted.snapshot);
    if (saved.supersedesUnconfirmed || !ID.test(saved.repairOf ?? '') || saved.retryFrom !== saved.repairOf
      || interrupted.context_key !== saved.key || !matchesVerificationPlanningContext(snapshot, saved)
      || saved.generation?.wireFormat !== wireFormat) return null;
    const prior = select(saved.repairOf);
    if (!prior || prior.origin !== 'model' || prior.active || prior.project_id !== interrupted.project_id || prior.run_id !== interrupted.run_id
      || prior.attempt >= interrupted.attempt || prior.dispatched !== 1 || !repairable(prior)) return null;
    const previous = JSON.parse(prior.snapshot);
    if (prior.context_key !== previous.key || !matchesVerificationPlanningContext(snapshot, previous)
      || previous.generation?.wireFormat !== wireFormat || prior.finish_reason !== receiptFinish(previous.generation)) return null;
    try { lstatSync(path.join(receipts, `${interrupted.id}.json`)); return null; }
    catch (error) { return error.code === 'ENOENT' ? { prior, saved } : null; }
  }
  function retrySource(input, proposalId, snapshot) {
    const prior = lookup({ ...input, proposalId });
    const saved = JSON.parse(prior.snapshot);
    // The previous policy may have changed since the failed attempt. Its
    // receipt can inform a retry, but it cannot be approved under that policy.
    need(prior.origin === 'model' && !prior.active && retryableStatuses.has(prior.status) && latestModel(input)?.id === prior.id
      && prior.context_key === saved.key && matchesVerificationPlanningContext(snapshot, saved),
    409, 'stale_retry_source', '只能参考当前规划最近一次已结束的模型提案。');
    return prior;
  }
  function inspectHttp(raw, snapshot, previous) {
    try {
      const requirements = runtimeVerificationRequirements(snapshot.context).map(item => item.id);
      const inspected = inspectStagedHttp(raw, { requirements, binding: snapshot.context.binding, previous, engineeringContract: snapshot.context.engineeringContract });
      need(remainingRuntimeHttpSteps(snapshot.context, inspected.proposal.steps) >= 0, 400, 'invalid_model_response', 'HTTP 清单未给独立项目验收留出固定槽位。');
      return inspected;
    } catch { fail(400, 'invalid_model_response', 'HTTP 阶段的步骤、预算、依赖或补充范围无效。'); }
  }
  function failedSupplementPhase(snapshot, row) {
    if (!row || row.origin !== 'model' || row.active || row.status !== 'failed' || row.error !== 'invalid_model_response'
      || row.receipt_state !== 'saved' || row.dispatched !== 1 || !row.finished_at
      || row.project_id !== snapshot.context.binding.projectId || row.run_id !== snapshot.context.binding.runId) return null;
    const saved = JSON.parse(row.snapshot), phase = saved.generation;
    return row.context_key === saved.key && !saved.policyRenewal && matchesVerificationPlanningContext(snapshot, saved)
      && phase?.stage === 'http-supplement' && typeof phase.httpSourceId === 'string' && row.finish_reason === receiptFinish(phase) ? phase : null;
  }

  function failedSupplementPair(snapshot, latest) {
    const phase = failedSupplementPhase(snapshot, latest);
    if (!phase) return null;
    const earlier = db.prepare("SELECT * FROM proposals WHERE project_id=? AND run_id=? AND origin='model' AND attempt<? ORDER BY attempt DESC LIMIT 1")
      .get(latest.project_id, latest.run_id, latest.attempt);
    const earlierPhase = failedSupplementPhase(snapshot, earlier);
    return earlierPhase?.httpSourceId === phase.httpSourceId && earlierPhase.wireFormat === phase.wireFormat
      ? { sourceId: phase.httpSourceId, rows: [latest, earlier], phases: [phase, earlierPhase] } : null;
  }

  async function repeatedSupplementBlockage(snapshot, latest) {
    const pair = failedSupplementPair(snapshot, latest);
    if (!pair) return null;
    try {
      const source = await httpSource(snapshot, { httpSourceId: pair.sourceId }, new Set(), true);
      const gapSets = await Promise.all(pair.rows.map(async (row, index) => {
        const phase = pair.phases[index], receipt = await readSavedPrivateReceipt(row);
        if (receipt.model !== row.model || contentRevision(receipt.usage) !== contentRevision({ inputTokens: row.input_tokens, outputTokens: row.output_tokens })) {
          fail(409, 'invalid_retry_receipt', '上一份清单的私有回执未通过完整性检查。');
        }
        let checked = source;
        try {
          const raw = decodeReceipt(receipt.content, phase);
          checked = inspectHttp(raw, snapshot, source.proposal);
        } catch { /* Diagnose the authenticated prefix if the failed response cannot be merged. */ }
        return actionableHttpGaps(checked.proposal.steps, checked.missing, snapshot.context);
      }));
      const earlier = new Set(gapSets[1].map(httpGapIdentity));
      const gaps = gapSets[0].filter(gap => earlier.has(httpGapIdentity(gap)));
      return gaps.length ? { sourceId: pair.sourceId, attempts: pair.rows.map(row => row.id), gaps } : null;
    } catch (error) {
      if (!['stale_verification_stage', 'invalid_retry_receipt'].includes(error.code)) throw error;
      return null;
    }
  }

  async function generationStage(snapshot, prior) {
    if (!snapshot.context.engineeringContract.views.length) return null;
    const savedPrior = prior && JSON.parse(prior.snapshot);
    const previous = proposalSnapshot(snapshot, prior) || repairable(prior) && prior.context_key === savedPrior?.key
      && matchesVerificationPlanningContext(snapshot, savedPrior) ? savedPrior?.generation : null;
    const jointSourceId = previous?.jointSourceId ?? (!previous ? prior?.id : null);
    if (jointSourceId) {
      try {
        await readJointBrowserCheckpoint(snapshot, jointSourceId);
        return { stage: 'browser', httpSourceId: jointSourceId, jointSourceId };
      } catch (error) {
        if (previous?.jointSourceId || error.code !== 'stale_verification_stage') throw error;
        // The receipt had no independently reusable HTTP section.
      }
    }
    let incompleteJointHttp = false;
    if (!previous && prior?.status === 'failed' && prior.error === 'invalid_model_response' && prior.receipt_state === 'saved') {
      try {
        const receipt = await readSavedPrivateReceipt(prior);
        const { browser, behaviorMappings: _mappings, taskScopes: _scopes, ...http } = decodeReceipt(receipt.content);
        incompleteJointHttp = Boolean(browser && inspectHttp(http, snapshot).missing.length);
      } catch { /* An unreadable or invalid HTTP draft is not a reusable phase. */ }
    }
    if (!snapshot.context.artifactSteps?.length && snapshot.context.requirements.length < verificationModelPolicy.largePlanRequirementCount
      && !previous && !incompleteJointHttp) return null;
    const priorDraft = isHttpGeneration(previous?.stage) && prior.status === 'draft' ? prior.id : null;
    const sourceId = priorDraft ?? previous?.httpSourceId;
    let incomplete, invalidCurrentDraft, restartFromSupplement;
    if (sourceId) {
      try {
        const source = await httpSource(snapshot, { httpSourceId: sourceId });
        const gaps = httpTaskGaps(source.proposal.steps, snapshot.context);
        const remaining = remainingRuntimeHttpSteps(snapshot.context, source.proposal.steps);
        if (!source.missing.length && !gaps.length) return { stage: 'browser', httpSourceId: sourceId };
        if (source.missing.length && remaining > 0) incomplete = { stage: 'http-supplement', httpSourceId: sourceId };
        if (prior.status === 'failed' && prior.error === 'invalid_model_response' && prior.receipt_state === 'saved'
          && previous.stage === 'http-supplement' && prior.finish_reason === receiptFinish(previous)
          && gaps.some(gap => remaining <= 0 || !supplementCanCoverHttpGap(gap, source.missing, snapshot.context))) {
          restartFromSupplement = sourceId;
        }
      } catch (error) {
        if (error.code !== 'stale_verification_stage') throw error;
        if (priorDraft) invalidCurrentDraft = error;
      }
    }
    const { projectId, runId } = snapshot.context.binding;
    const drafts = db.prepare(`SELECT id FROM proposals WHERE project_id=? AND run_id=? AND origin='model'
      AND status='draft' AND active=0 AND receipt_state='saved' AND approval IS NULL
      AND json_extract(snapshot,'$.generation.stage') IN ('http','http-supplement') ORDER BY attempt DESC LIMIT 40`).all(projectId, runId);
    for (const { id } of drafts) {
      if (id === sourceId) continue;
      try {
        const source = await httpSource(snapshot, { httpSourceId: id });
        if (!source.missing.length && !describeHttpTaskGaps(source.proposal.steps, snapshot.context)) return { stage: 'browser', httpSourceId: id };
      } catch (error) { if (error.code !== 'stale_verification_stage') throw error; }
    }
    if (invalidCurrentDraft) throw invalidCurrentDraft;
    const repeated = await repeatedSupplementBlockage(snapshot, prior);
    if (repeated) return { stage: 'http', restartFromSupplement: repeated.sourceId, supplementAttempts: repeated.attempts };
    if (restartFromSupplement) return { stage: 'http', restartFromSupplement };
    return incomplete ?? { stage: 'http' };
  }

  async function proposalGeneration(snapshot, prior, wireFormat) {
    const generation = await generationStage(snapshot, prior);
    const previous = prior && JSON.parse(prior.snapshot).generation;
    need(!previous || previous.wireFormat === wireFormat, 409, 'contract_changed', '测试模型的回包配置已变化，原阶段不能直接续用。');
    const source = generation?.httpSourceId ? await httpSource(snapshot, generation) : null;
    if (generation && wireFormat) {
      generation.wireFormat = wireFormat;
      if (isHttpGeneration(generation.stage)) generation.slotCount = verificationHttpFocus(runtimeVerificationRequirements(snapshot.context),
        source?.missing, source || snapshot.context.artifactSteps?.length ? remainingRuntimeHttpSteps(snapshot.context, source?.proposal.steps) : undefined,
        generation.stage === 'http' ? httpFocusPriorityRequirementIds(snapshot.context.task, snapshot.context.engineeringContract) : []).targetSteps;
    }
    return generation;
  }

  async function browserRepairBaseline(snapshot, generation, prior) {
    if (!deps.readPriorBrowser || !sameBrowserPhase(snapshot, generation, prior)) return null;
    const earlier = db.prepare(`SELECT * FROM proposals WHERE project_id=? AND run_id=? AND origin='model' AND status='failed'
      AND active=0 AND attempt<? AND receipt_state='saved' AND json_extract(snapshot,'$.generation.stage')='browser'
      AND json_extract(snapshot,'$.generation.httpSourceId')=? ORDER BY attempt DESC LIMIT 10`)
      .all(prior.project_id, prior.run_id, prior.attempt, generation.httpSourceId)
      .some(row => row.error === 'invalid_model_response' && sameBrowserPhase(snapshot, generation, row));
    if (!earlier) return null;
    const browser = await deps.readPriorBrowser(snapshot.context.binding);
    if (!browser) return null;
    const baseline = normalizeBrowserScenario(browser, runtimeVerificationRequirements(snapshot.context).map(({ id }) => id));
    noSecret(baseline);
    return baseline;
  }

  const sameGeneration = (left, right) => contentRevision(left ?? null) === contentRevision(right ?? null);

  function sameBrowserPhase(snapshot, generation, row) {
    if (!row || generation?.stage !== 'browser' || !generation.httpSourceId || row.origin !== 'model'
      || row.active || row.status !== 'failed' || row.receipt_state !== 'saved') return false;
    const saved = JSON.parse(row.snapshot);
    return saved.key === row.context_key && matchesVerificationPlanningContext(snapshot, saved)
      && saved.generation?.stage === 'browser' && saved.generation.httpSourceId === generation.httpSourceId
      && row.finish_reason === receiptFinish(saved.generation);
  }
  async function httpSource(snapshot, generation, seen = new Set(), diagnosticOnly = false) {
    if (generation.jointSourceId) {
      need(generation.stage === 'browser' && generation.httpSourceId === generation.jointSourceId && seen.size === 0,
        409, 'stale_verification_stage', '联合清单的 HTTP 检查点归属无效。');
      return (await readJointBrowserCheckpoint(snapshot, generation.jointSourceId)).http;
    }
    try {
      const source = select(identifier(generation.httpSourceId));
      const saved = JSON.parse(source.snapshot), prior = saved.generation;
      const bound = proposalSnapshot(snapshot, source);
      const { projectId, runId } = snapshot.context.binding;
      if (source.project_id !== projectId || source.run_id !== runId || source.context_key !== saved.key
        || !matchesVerificationPlanningContext(snapshot, saved) || source.origin !== 'model' || source.status !== 'draft'
        || source.approval !== null || saved.policyRenewal || source.active || source.dispatched !== 1 || !source.finished_at
        || source.receipt_state !== 'saved' || source.finish_reason !== receiptFinish(prior) || !isHttpGeneration(prior?.stage)
        || seen.has(source.id) || seen.size >= HTTP_LIMITS.steps) throw new Error('incompatible_http_source');
      const result = inspectHttp(JSON.parse(source.proposal), snapshot);
      const checked = inspect(result.proposal, saved, result.inspected);
      if (checked.manifestHash !== source.manifest_hash || checked.revision !== source.revision) throw new Error('changed_http_source');
      if (!bound || diagnosticOnly) {
        // A historical partial draft may establish ancestry of a complete
        // supplement but never becomes the next proposal's continuation itself.
        if (!diagnosticOnly && !seen.size && (result.missing.length || describeHttpTaskGaps(checked.definition.steps, snapshot.context))) throw new Error('incomplete_http_source');
        const receipt = await readSavedPrivateReceipt(source);
        const parent = prior.stage === 'http-supplement' ? await httpSource(snapshot, prior, new Set([...seen, source.id]), diagnosticOnly) : null;
        if (receipt.model !== source.model || contentRevision(receipt.usage) !== contentRevision({ inputTokens: source.input_tokens, outputTokens: source.output_tokens })) throw new Error('changed_http_receipt');
        const reconstructed = inspectHttp(decodeReceipt(receipt.content, prior), snapshot, parent?.proposal);
        if (inspect(reconstructed.proposal, saved, reconstructed.inspected).revision !== source.revision) throw new Error('changed_http_receipt');
      }
      return { proposal: checked.definition, missing: result.missing };
    } catch { fail(409, 'stale_verification_stage', '上一阶段 HTTP 清单未通过当前规划、版本或私有回执核对。'); }
  }
  async function readSavedPrivateReceipt(prior) {
    const invalidReceipt = () => fail(409, 'invalid_retry_receipt', '上一份清单的私有回执未通过完整性检查。');
    let receipt;
    try {
      if (!Number.isSafeInteger(prior.receipt_bytes) || prior.receipt_bytes < 1 || prior.receipt_bytes > 2 * 1024 * 1024) invalidReceipt();
      const filename = path.join(receipts, `${identifier(prior.id)}.json`);
      const initial = await lstat(filename);
      if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1 || !samePath(await realpath(filename), filename)) invalidReceipt();
      const file = await open(filename, 'r');
      try {
        const opened = await file.stat();
        if (opened.ino !== initial.ino || opened.dev !== initial.dev || opened.size !== prior.receipt_bytes) invalidReceipt();
        const buffer = Buffer.alloc(opened.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const bytes = buffer.subarray(0, bytesRead);
        if (bytesRead !== prior.receipt_bytes || digest(bytes) !== prior.receipt_hash) invalidReceipt();
        receipt = JSON.parse(bytes.toString('utf8'));
      } finally { await file.close(); }
      if (receipt?.finishReason !== prior.finish_reason || typeof receipt?.content !== 'string'
        || Buffer.byteLength(receipt.content) > verificationModelPolicy.responseBytes) invalidReceipt();
    } catch { invalidReceipt(); }
    return receipt;
  }
  async function readJointBrowserCheckpoint(snapshot, id) {
    try {
      const row = select(identifier(id)), saved = JSON.parse(row.snapshot);
      const { context } = snapshot;
      need(row.project_id === context.binding.projectId && row.run_id === context.binding.runId
        && row.origin === 'model' && row.status === 'failed' && !row.active && row.dispatched === 1
        && row.finish_reason === 'stop' && !saved.generation && repairable(row)
        && row.context_key === saved.key && matchesVerificationPlanningContext(snapshot, saved),
      409, 'stale_verification_stage', '原联合清单的版本或回执未确认。');
      const receipt = await readSavedPrivateReceipt(row);
      need(receipt.model === row.model && contentRevision(receipt.usage) === contentRevision({ inputTokens: row.input_tokens, outputTokens: row.output_tokens }),
        409, 'invalid_retry_receipt', '联合清单的回执归属无效。');
      const raw = copyData(decodeReceipt(receipt.content), verificationModelPolicy.responseBytes);
      noSecret(raw);
      const { browser, taskScopes: _taskScopes, behaviorMappings: _behaviorMappings, ...httpDefinition } = raw;
      need(browser && !context.artifactSteps?.length, 409, 'stale_verification_stage', '联合清单没有可单独保留的 HTTP 阶段。');
      const browserShape = diagnoseBrowserScenarioShape(browser);
      const repairedBrowser = repairBrowserScenarioShape(browser, context.engineeringContract) ?? browser;
      const issues = browserShape ? [browserShape.message] : browserEngineeringIssues(repairedBrowser, context.engineeringContract, context.requirements, context.task.tasks)
        .map(({ stepId, message }) => `${stepId}：${message}`);
      const failure = saved.compilationFailure;
      if (failure?.kind === 'task_scope' && failure.missing?.length && failure.missing.every(gap => gap.modality === 'browser')) issues.unshift(failure.message);
      if (failure?.kind === 'browser_delete') issues.unshift(failure.message);
      if (failure?.kind === 'behavior_coverage' && failure.missing?.length) {
        const browserBehaviors = new Set(context.behaviorRequirements?.flatMap(item => item.behaviors.filter(behavior => behavior.kind === 'browser').map(({ id }) => id)));
        if (failure.missing.every(id => browserBehaviors.has(id))) issues.unshift(failure.message);
      }
      need(issues.length, 409, 'stale_verification_stage', '原失败原因不能明确归入浏览器阶段。');
      const http = inspectHttp(httpDefinition, snapshot);
      need(!http.missing.length && !describeHttpTaskGaps(http.proposal.steps, context)
        && contentRevision(http.proposal.steps) === contentRevision(httpDefinition.steps),
      409, 'stale_verification_stage', '原接口清单的检查项无法按原内容完整保留。');
      return { http: { proposal: http.proposal, missing: [] }, issues, browser, behaviorMappings: raw.behaviorMappings };
    } catch { fail(409, 'stale_verification_stage', '联合清单的 HTTP 阶段未通过同版回执和原内容核对。'); }
  }
  function planTargetedBrowserRetry(browser, gaps, blockedPrefixes, context) {
    if (browserEngineeringIssues(browser, context.engineeringContract, context.requirements, context.task.tasks).length
      || missingApprovedBrowserDeletes(browser, context.task, context.engineeringContract).length
      || missingVerifiedDrags(browser, context.dragRequirements).length || missingVerifiedItemOrders(browser, context).length
      || missingViewportProofs(browser, context.requirements).length
      || missingObservableBrowserRequirements({ browser }, context.engineeringContract.views).length) return null;
    const targets = browserScopeRepairTargets(browser, gaps, blockedPrefixes, verificationModelPolicy.browserStepLimit);
    if (!targets) return null;
    return { feedback: blockedPrefixes.map(describeBrowserTaskPrefixIssue).join('\n'), proposal: null,
      browserRepair: { baseline: browser, targets } };
  }

  async function prepareRetry(prior, snapshot, generation) {
    const { context } = snapshot;
    const priorSnapshot = JSON.parse(prior.snapshot);
    const previous = priorSnapshot.generation;
    const result = (feedback, proposal = null) => {
      const retry = { feedback, proposal }, failure = priorSnapshot.compilationFailure;
      if (generation?.stage === 'browser' && failure?.kind === 'behavior_coverage' && failure.missing?.length
        && proposal && Array.isArray(proposal.behaviorMappings)) {
        try {
          const { behaviorMappings: _mappings, ...browser } = proposal;
          const requirementIds = context.requirements.map(item => item.id);
          normalizeBrowserScenario(browser, requirementIds);
          retry.behaviorRepair = { baseline: proposal, targets: failure.missing, requirementIds,
            behaviorOwners: Object.fromEntries(context.behaviorRequirements.flatMap(item => item.behaviors.map(behavior => [behavior.id, item.id]))) };
        } catch { /* Shape or business-step repairs still use the full browser protocol. */ }
      }
      return retry;
    };
    if (generation?.jointSourceId === prior.id) {
      const { issues, browser: raw, http, behaviorMappings } = await readJointBrowserCheckpoint(snapshot, prior.id);
      if (priorSnapshot.compilationFailure?.kind === 'task_scope' && context.task.dependencyExecution === true) {
        const requirements = context.requirements.map(item => item.id);
        try {
          const browser = normalizeBrowserScenario(repairBrowserScenarioShape(raw, context.engineeringContract) ?? raw, requirements);
          const { missing, blockedPrefixes = [] } = planVerificationTaskScopes({ proposal: { ...http.proposal, browser }, tasks: context.task.tasks,
            requirements, engineeringContract: context.engineeringContract, ...browserScopeObligations(context) });
          const targeted = planTargetedBrowserRetry(browser, missing, blockedPrefixes, context);
          if (targeted) return targeted;
        } catch (error) {
          if (!['invalid_contract', 'invalid_browser_scenario'].includes(error.code)) throw error;
        }
      }
      const coverage = priorSnapshot.compilationFailure;
      if (coverage?.kind === 'behavior_coverage') {
        issues.push(`逐项修正实际引用：${JSON.stringify(coverage.issues ?? [])}`,
          behaviorRepairReferenceGuide(raw, coverage, { stage: 'browser' }));
      }
      return result(issues.join('\n'), Array.isArray(behaviorMappings) ? { ...raw, behaviorMappings } : raw);
    }
    if (generation?.httpSourceId && (generation.stage !== previous?.stage || generation.httpSourceId !== previous?.httpSourceId)) return result('');
    if (previous?.browserRepairTargets && sameBrowserPhase(snapshot, generation, prior)) {
      await readSavedPrivateReceipt(prior);
      const feedback = priorSnapshot.compilationFailure?.blockedPrefixes?.map(describeBrowserTaskPrefixIssue).join('\n');
      return { ...result(`请在原定点位置补齐实际业务结果。${feedback ?? ''}`), browserRepair: {
        baseline: previous.browserRepairBaseline, targets: previous.browserRepairTargets,
      } };
    }
    if (generation?.restartFromSupplement && generation.restartFromSupplement === previous?.httpSourceId) {
      let diagnosis, reason;
      if (generation.supplementAttempts) {
        const repeated = await repeatedSupplementBlockage(snapshot, prior);
        need(repeated?.sourceId === generation.restartFromSupplement
          && contentRevision(repeated.attempts) === contentRevision(generation.supplementAttempts), 409, 'stale_retry_source', '补充阶段的校验记录已变化。');
        diagnosis = describeHttpGaps(repeated.gaps);
        reason = '同一接口草案的两次补充仍缺少这些任务检查。';
      } else {
        const { proposal } = await httpSource(snapshot, { httpSourceId: generation.restartFromSupplement });
        diagnosis = describeHttpTaskGaps(proposal.steps, context);
        reason = '原接口草案只能追加尚未覆盖的需求，无法修复以上任务检查。';
      }
      return result(`${diagnosis}\n${reason}请重写本阶段的首批 HTTP 清单，保留必要成功和失败用例，为各任务建立独立数据和依赖。若已有兼容请求，保留其有效业务断言，在同一步补齐显式成功状态与有意义的响应内容检查。暂未纳入本阶段目标的需求留到后续补充。`);
    }

    if (prior.error === 'credential_response') return result('上一稿出现凭据字段。仅使用虚构测试数据，按当前阶段格式返回。');
    if (prior.receipt_state !== 'saved') return result('上一稿没有完整可读取的清单。请按当前阶段格式返回一个完整的清单对象。');
    const receipt = await readSavedPrivateReceipt(prior);
    if (receipt.finishReason === 'length') return result('上一稿输出被截断。请使用紧凑的步骤和短编号，减少重复步骤，同时保留所有需求和必要断言，按当前阶段格式返回完整清单。');
    if (receipt.finishReason !== receiptFinish(previous)) return result(previous?.slotCount ? '上一稿没有正确提交唯一的限定槽位数据调用。' : '上一稿未正常结束。请只输出完整裸 JSON 对象，不调用工具，不添加代码围栏和说明。');
    for (const key of secrets) {
      if ((previous?.slotCount ? guardStrictHttpContent : guardModelContent)(receipt.content, key, verificationModelPolicy.responseBytes).credentialResponse) {
        return result('上一稿出现凭据字段。仅使用虚构测试数据，按当前阶段格式返回。');
      }
    }
    let proposal;
    try { proposal = copyData(decodeReceipt(receipt.content, previous), verificationModelPolicy.responseBytes); }
    catch (error) {
      if (previous?.behaviorRepair && generation?.stage === 'browser' && sameBrowserPhase(snapshot, generation, prior)) {
        return { feedback: '上一份行为补丁未通过结构校验。严格返回tagAdditions、assertionCopies、replacements三个数组；不能返回完整清单或修改原期望。'
          + (error.code === 'invalid_behavior_patch' ? error.message : '')
          + behaviorRepairDiagnostics(previous.behaviorRepair.baseline, context.behaviorRequirements, { stage: 'browser' }),
        proposal: previous.behaviorRepair.baseline, behaviorRepair: { ...previous.behaviorRepair,
          behaviorOwners: Object.fromEntries(context.behaviorRequirements.flatMap(item => item.behaviors.map(behavior => [behavior.id, item.id]))) } };
      }
      return result('上一稿无法解析为有效的清单 JSON。请按当前阶段格式返回完整对象，补齐引号和括号，不加代码围栏、不包装在 proposal 字段内。');
    }
    const candidate = proposal && typeof proposal === 'object' && !Array.isArray(proposal) ? proposal : null;
    if (candidate && generation?.stage === 'http' && !previous) {
      const { browser: _browser, behaviorMappings: _mappings, taskScopes: _scopes, ...http } = candidate;
      return result('原联合稿的HTTP检查未覆盖全部义务。本次只修复HTTP阶段，不输出browser或behaviorMappings。'
        + retryDiagnostic(http, context, { httpOnly: true }), http);
    }
    const coverage = priorSnapshot.compilationFailure;
    if (candidate && coverage?.kind === 'behavior_coverage' && generation?.stage === previous?.stage) {
      const feedback = `保留上一稿中已核对的实际操作、断言和有效映射。补齐缺失行为 ${JSON.stringify(coverage.missing)}。逐项修正以下引用，未经有效映射的行为不能冻结。${JSON.stringify((coverage.issues ?? []).slice(0, 40))}\n${behaviorRepairReferenceGuide(candidate, coverage, { stage: generation?.stage })}`;
      return result(new TextDecoder().decode(Buffer.from(feedback).subarray(0, 16000), { stream: true }), candidate);
    }
    if (generation?.stage === 'browser') {
      const previousHttp = (await httpSource(snapshot, generation)).proposal;
      const joint = { ...previousHttp, steps: [...previousHttp.steps, ...(context.artifactSteps ?? [])], browser: proposal };
      const feedback = [priorSnapshot.compilationFailure?.message, retryDiagnostic(joint, context)];
      if (candidate) {
        try {
          const requirements = context.requirements.map(item => item.id);
          const { behaviorMappings: _behaviorMappings, ...scenario } = repairBrowserScenarioShape(proposal, context.engineeringContract) ?? proposal;
          const originalBrowser = normalizeBrowserScenario(scenario, requirements);
          feedback.unshift(...describeBrowserDragTargetGaps(originalBrowser, context.engineeringContract, context.dragRequirements,
            { requirements: context.requirements, stepLimit: verificationModelPolicy.browserStepLimit }));
          const browser = repairBrowserDragTargetProof(originalBrowser, context.engineeringContract, context.dragRequirements, verificationModelPolicy.browserStepLimit);
          feedback.unshift(...browserOrderRepairEvidence(browser, context));
          const issues = browserEngineeringIssues(browser, context.engineeringContract, context.requirements, context.task.tasks);
          if (issues.length) feedback.push(issues.map(issue => `${issue.stepId}：${issue.message}`).join('\n'));
          const missingDeletes = missingApprovedBrowserDeletes(browser, context.task, context.engineeringContract);
          feedback.push(...missingDeletes.map(describeMissingBrowserDelete));
          if (context.task.dependencyExecution === true) {
            const { missing: gaps, blockedPrefixes = [] } = planVerificationTaskScopes({ proposal: { ...joint, browser }, tasks: context.task.tasks,
              requirements, engineeringContract: context.engineeringContract, ...browserScopeObligations(context) });
            feedback.push(...blockedPrefixes.slice(0, 8).map(describeBrowserTaskPrefixIssue));
            const targeted = planTargetedBrowserRetry(browser, gaps, blockedPrefixes, context);
            if (targeted && !context.behaviorRequirements) return targeted;
            const targets = browserTaskTargets(context.task, context.engineeringContract);
            for (const { taskId, requirementId } of gaps.filter(gap => gap.modality === 'browser').slice(0, 8)) {
              if (blockedPrefixes.some(blocked => blocked.taskId === taskId && blocked.requirementId === requirementId)) continue;
              const target = targets.find(item => item.taskId === taskId);
              const pages = target?.requirements.find(item => item.id === requirementId)?.pages ?? [];
              const blocked = target?.unavailablePages ?? [];
              if (pages.length) feedback.push(`任务 ${taskId} 缺 ${requirementId} 的浏览器结果，请在 ${pages.join('、')} 断言${blocked.length ? `，此前该会话不可访问 ${blocked.join('、')}` : ''}。`);
            }
          }
        } catch { /* Malformed prior content is already described by retryDiagnostic. */ }
      }
      feedback.push(behaviorRepairDiagnostics(candidate, context.behaviorRequirements, { stage: 'browser' }));
      return result(feedback.filter(Boolean).join('\n'), candidate);
    }
    if (generation?.stage === 'http-supplement') {
      const { proposal: original, missing } = await httpSource(snapshot, generation);
      let specific = '';
      try {
        const inspected = inspectStagedHttp(proposal, { requirements: runtimeVerificationRequirements(context).map(item => item.id), binding: context.binding, previous: original, engineeringContract: context.engineeringContract });
        if (!inspected.missing.length) specific = describeHttpTaskGaps(inspected.proposal.steps, context);
      }
      catch (error) {
        if (['invalid_staged_http', 'invalid_contract'].includes(error.code)) specific = error.message;
      }
      return result(`${specific}追加阶段必须在 ${remainingRuntimeHttpSteps(context, original.steps)} 个剩余步骤内使用原草案的会话与依赖，为 ${missing.join('、')} 追加真实请求断言。保留原有步骤与断言，只输出 sessions 字符串数组和新增 steps。`, candidate);
    }
    return result([priorSnapshot.compilationFailure?.message, retryDiagnostic(proposal, context, { httpOnly: generation?.stage === 'http' }),
      !isHttpGeneration(generation?.stage) && behaviorRepairDiagnostics(candidate, context.behaviorRequirements)]
      .filter(Boolean).join('\n'), candidate);
  }
  const revisionOf = (definition, snapshot) => contentRevision({ proposal: definition, binding: snapshot.binding, policyHash: snapshot.binding.policyHash,
    ...(snapshot.policyRenewal ? { policyRenewal: snapshot.policyRenewal } : {}) });
  function renewalOrigin(snapshot, row, revision) {
    const saved = JSON.parse(row.snapshot), definition = JSON.parse(row.proposal), approval = JSON.parse(row.approval);
    const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(row.id);
    const { policyHash: previousPolicy, ...previousBinding } = saved.binding;
    const { policyHash: currentPolicy, ...currentBinding } = snapshot.binding;
    const approvalHistory = JSON.parse(row.history).some(entry => entry.status === 'approve' && entry.revision === revision
      && entry.manifestHash === row.manifest_hash && contentRevision(entry.proposal) === contentRevision(definition));
    need(row.status === 'approved' && !row.active && row.revision === revision && HASH.test(revision) && HASH.test(row.manifest_hash)
      && approval?.revision === revision && approval.phase === 'definition_only' && approval.coverage === 'structural_only' && approvalHistory
      && frozen?.context_key === row.context_key && frozen.revision === revision && frozen.manifest_hash === row.manifest_hash
      && saved.key === row.context_key && contentRevision(saved.binding) === saved.key && revisionOf(definition, saved) === revision
      && HASH.test(previousPolicy) && previousPolicy !== currentPolicy && contentRevision(previousBinding) === contentRevision(currentBinding)
      && contentRevision(saved.context) === previousBinding.contextHash && definition?.browser && !definition.taskScopes,
    409, 'policy_renewal_unavailable', '旧清单必须具有完整冻结批准，且当前规划只改变验收运行规则。');
    return { definition, binding: saved.binding };
  }
  function assertRenewalEvidence(snapshot, row, sourceExecutionId, sourceCommit) {
    const proof = snapshot.policyRenewal;
    need(proof && proof.sourceExecutionId === sourceExecutionId && proof.sourceCommit === sourceCommit && HASH.test(proof.sourcePolicyHash)
      && HASH.test(proof.sourceRecordHash),
      409, 'policy_renewal_changed', '续认清单没有绑定本次保留源码的原候选。');
    const source = lookup({ projectId: row.project_id, runId: row.run_id, proposalId: proof.sourceProposalId });
    const prior = renewalOrigin(snapshot, source, proof.sourceRevision);
    const definition = JSON.parse(row.proposal);
    need(source.manifest_hash === proof.sourceManifestHash && prior.binding.policyHash === proof.sourcePolicyHash
      && row.manifest_hash !== source.manifest_hash && contentRevision(definition) === contentRevision(prior.definition)
      && revisionOf(definition, snapshot) === row.revision, 409, 'policy_renewal_changed', '原清单或续认清单内容已经变化。');
    return proof;
  }
  function inspect(proposal, snapshot, stagedInspection) {
    need(snapshot.context.task.executionMode !== 'overall' || !proposal || !Object.hasOwn(proposal, 'taskScopes'),
      409, 'overall_execution_definition_required', '整体开发需要整项目联合验收清单，请移除逐任务分组 taskScopes。');
    const behaviorRequirements = snapshot.context.behaviorRequirements;
    if (behaviorRequirements && !stagedInspection && (!proposal?.behaviorCoverage?.requirements
      || contentRevision(proposal.behaviorCoverage.requirements) !== contentRevision(behaviorRequirements))) {
      fail(400, 'behavior_coverage_missing', '联合清单必须引用当前规格的全部必验行为。',
        { compilationFailure: { kind: 'behavior_coverage', missing: behaviorRequirements.flatMap(item => item.behaviors.map(({ id }) => id)) } });
    }
    try { const checked = stagedInspection ?? inspectVerificationProposal({ proposal, requirements: snapshot.context.requirements.map(r => r.id), binding: snapshot.context.binding, tasks: snapshot.context.task.tasks });
      if (!stagedInspection) {
        const removedRecord = httpRemovedRecordIssue(checked.steps, snapshot.context.engineeringContract);
        if (removedRecord) fail(400, 'invalid_proposal', removedRecord);
        const artifacts = checked.steps.filter(step => step.type === 'artifact');
        need(contentRevision(artifacts) === contentRevision(snapshot.context.artifactSteps ?? []), 400, 'invalid_proposal', '项目验收必须使用当前规格和计划确定的独立证据。');
        if (checked.browser) {
          const { engineeringContract, requirements, task } = snapshot.context;
          const issue = browserEngineeringIssues(checked.browser, engineeringContract, requirements, task.tasks)[0];
          if (issue) fail(400, 'invalid_proposal', `${issue.stepId}：${issue.message}`);
        }
        if (checked.browser) need(!missingVerifiedDrags(checked.browser, snapshot.context.dragRequirements).length,
          400, 'invalid_proposal', '清单需要真实拖拽和目标列前后状态断言。');
        if (checked.browser) need(!missingViewportProofs(checked.browser, snapshot.context.requirements).length,
          400, 'invalid_proposal', '清单缺少响应式页面的视口适配断言。');
        if (checked.taskScopes && snapshot.context.task.dependencyExecution === true) {
          const { context } = snapshot;
          const httpIssue = httpTaskScopeClosureIssues({ steps: checked.steps, taskScopes: checked.taskScopes, tasks: context.task.tasks,
            requirements: context.requirements.map(item => item.id), engineeringContract: context.engineeringContract })[0];
          if (httpIssue) fail(400, 'invalid_proposal', describeHttpTaskClosureIssue(httpIssue));
          const issue = browserTaskScopePrefixIssues({ browser: checked.browser, taskScopes: checked.taskScopes,
            tasks: context.task.tasks, requirements: context.requirements.map(item => item.id), engineeringContract: context.engineeringContract })[0];
          if (issue) fail(400, 'invalid_proposal', describeBrowserTaskPrefixIssue(issue));
          const { dragRequirements, viewportRequirements, sortRequirements } = browserScopeObligations(context);
          for (const scope of checked.taskScopes) {
            const task = context.task.tasks.find(item => item.id === scope.taskId);
            need(dragRequirements.every(id => !task.requirementIds.includes(id) || !taskNeedsDragResult(task, context.task.tasks, id)
              || scope.browserStepIds.includes(verifiedDragResultId(checked.browser, id))),
              400, 'invalid_proposal', `任务 ${scope.taskId} 的验收分组需要直接包括真实拖拽结果。`);
            need(viewportRequirements.every(id => !task.requirementIds.includes(id) || checked.browser.steps.some(step => step.op === 'fitsViewport'
              && step.requirementIds.includes(id) && scope.browserStepIds.includes(step.id))), 400, 'invalid_proposal',
            `任务 ${scope.taskId} 的验收分组需要直接包括视口适配结果。`);
            need(sortRequirements.every(id => !task.requirementIds.includes(id) || scope.browserStepIds.includes(verifiedItemOrderResultId(checked.browser, id))),
              400, 'invalid_proposal', `任务 ${scope.taskId} 的验收分组需要直接包括真实排序后的顺序。`);
          }
        }
      }
      const definition = Object.fromEntries(['version', 'id', 'name', 'sessions', 'steps', 'limits', ...(checked.browser ? ['browser'] : []), ...(checked.taskScopes ? ['taskScopes'] : []), ...(checked.behaviorCoverage ? ['behaviorCoverage'] : [])].map(k => [k, checked[k]]));
      return { definition, manifestHash: checked.manifestHash, revision: revisionOf(definition, snapshot) };
    } catch (error) {
      if (failures.has(error)) throw error;
      if (error.code === 'behavior_coverage_missing') fail(400, error.code, error.message,
        { compilationFailure: { kind: 'behavior_coverage', missing: error.coverage.missing, covered: error.coverage.covered, issues: error.coverage.issues } });
      fail(400, 'invalid_proposal', '提案未满足当前HTTP DSL结构、覆盖或依赖规则。');
    }
  }
  function compileGeneratedDefinition(inspected, snapshot, generation) {
    const { context } = snapshot;
    // Keep a partial HTTP receipt exact until it is joined with the browser stage.
    if (isHttpGeneration(generation?.stage)) return { inspected, corrections: [] };
    const objects = compileJsonObjectAssertions(inspected.definition);
    let compiled;
    try { compiled = compileHttpValueReferences(objects.definition, context.engineeringContract); }
    catch (error) {
      if (!error.diagnostic) throw error;
      fail(400, 'invalid_model_response', error.message, { compilationFailure: error.diagnostic });
    }
    let { definition } = compiled;
    const conversions = [...objects.conversions, ...compiled.conversions];
    const recordReads = compileHttpRecordReadbacks(definition, context.engineeringContract);
    if (recordReads.unresolved.length) {
      const [{ stepId, collection }] = recordReads.unresolved;
      fail(400, 'invalid_model_response', `${stepId} 使用了未声明的单条记录 GET。请使用已批准的 ${collection} 读回同一条记录，并核对其编号及原有字段。`,
        { compilationFailure: { kind: 'http_record_readback', missing: recordReads.unresolved } });
    }
    definition = recordReads.definition;
    conversions.push(...recordReads.corrections);
    const steps = definition.steps.map(step => ({ ...step, dependsOn: [...step.dependsOn] }));
    const stateRepairs = completeHttpSettingsDependencies(steps, context.engineeringContract);
    if (stateRepairs.length) {
      definition = { ...definition, steps };
      conversions.push(...stateRepairs.map(repair => ({ kind: 'http_restart_state', ...repair })));
    }
    const domProof = compileHttpDomProofs(definition, context.engineeringContract);
    definition = domProof.definition;
    conversions.push(...domProof.corrections);
    if (context.task.dependencyExecution !== true) {
      return { inspected: conversions.length ? inspect(definition, snapshot) : inspected, corrections: conversions };
    }
    const deletion = definition.browser && compileBrowserDeleteDefect({ browser: definition.browser, task: context.task,
      engineeringContract: context.engineeringContract, stepLimit: verificationModelPolicy.browserStepLimit });
    if (deletion) {
      definition = { ...definition, browser: deletion.browser };
      validateGeneratedBrowser(definition, context);
      conversions.push(...deletion.corrections);
    }
    const scopeOptions = { tasks: context.task.tasks, requirements: context.requirements.map(item => item.id),
      engineeringContract: context.engineeringContract, ...browserScopeObligations(context) };
    let scoped;
    try {
      scoped = planVerificationTaskScopes({ proposal: definition, ...scopeOptions });
    } catch (error) {
      if (error.code !== 'invalid_contract') throw error;
      fail(409, DEPENDENCY_SCOPE_COVERAGE_ERROR, error.message,
        { compilationFailure: { kind: 'task_scope', missing: [] } });
    }
    const fixed = compileBrowserScopeDefect({ proposal: definition, options: scopeOptions, scoped });
    if (fixed) {
      ({ proposal: definition, scoped } = fixed);
      conversions.push(...fixed.corrections);
    }
    if (!scoped.taskScopes) {
      const missing = scoped.missing.slice(0, 12);
      const canRepairBrowser = missing.length && scoped.missing.every(gap => gap.modality === 'browser'
        && context.engineeringContract.views.some(view => view.requirementIds.includes(gap.requirementId)));
      const reason = scoped.blockedPrefixes?.length ? describeBrowserTaskPrefixIssue(scoped.blockedPrefixes[0])
        : scoped.blockedHttpClosures?.length ? describeHttpTaskClosureIssue(scoped.blockedHttpClosures[0])
          : `逐任务清单缺少直接验收断言：${missing.map(gap => `${gap.taskId} / ${gap.requirementId} / ${gap.modality}`).join('、')}。`;
      fail(409, !generation || canRepairBrowser ? 'invalid_model_response' : DEPENDENCY_SCOPE_COVERAGE_ERROR,
        reason, { compilationFailure: { kind: 'task_scope', missing, ...(scoped.blockedPrefixes?.length
          ? { blockedPrefixes: scoped.blockedPrefixes.slice(0, 12) } : {}) } });
    }
    const missingDeletes = missingApprovedBrowserDeletes(definition.browser, context.task, context.engineeringContract);
    if (missingDeletes.length) {
      fail(400, 'invalid_model_response', describeMissingBrowserDelete(missingDeletes[0]),
        { compilationFailure: { kind: 'browser_delete', missing: missingDeletes, ...(fixed ? { scopeCorrections: fixed.corrections } : {}) } });
    }
    return { inspected: inspect({ ...definition, taskScopes: scoped.taskScopes }, snapshot), corrections: conversions };
  }

  function validateGeneratedBrowser(definition, context) {
    need(!missingVerifiedDrags(definition.browser, context.dragRequirements).length,
      400, 'invalid_model_response', '浏览器阶段缺少真实拖拽和目标列前后状态断言。');
    need(!missingVerifiedItemOrders(definition.browser, context).length,
      400, 'invalid_model_response', '浏览器阶段需要同一列表排序动作前后真实顺序变化的 itemOrder 断言。');
    need(!missingViewportProofs(definition.browser, context.requirements).length,
      400, 'invalid_model_response', '浏览器阶段缺少响应式页面的视口适配断言。');
    need(!missingObservableBrowserRequirements(definition, context.engineeringContract.views).length,
      400, 'invalid_model_response', '浏览器阶段还缺页面关联需求的可观察断言。');
    const browser = normalizeBrowserScenario(definition.browser, context.requirements.map(item => item.id));
    const issue = browserEngineeringIssues(browser, context.engineeringContract, context.requirements, context.task.tasks)[0];
    if (issue) fail(400, 'invalid_model_response', `${issue.stepId}：${issue.message}`);
  }

  function joinBrowserStage({ behaviorMappings, ...browser }, source, context) {
    return { ...source.proposal, steps: [...source.proposal.steps, ...(context.artifactSteps ?? [])],
      browser: repairBrowserDragTargetProof(normalizeBrowserScenario(browser, context.requirements.map(item => item.id)),
        context.engineeringContract, context.dragRequirements, verificationModelPolicy.browserStepLimit),
      ...(context.behaviorRequirements ? { behaviorCoverage: { requirements: context.behaviorRequirements, mappings: behaviorMappings ?? [] } } : {}) };
  }

  function mayCompileSavedDefinition(row, snapshot, definition) {
    return snapshot.context.task.dependencyExecution === true && !snapshot.generation && !snapshot.policyRenewal
      && row.origin === 'model' && row.status === 'draft' && !row.active && !row.approval && !row.rejected_hash
      && row.dispatched === 1 && row.receipt_state === 'saved' && row.finish_reason === 'stop' && HASH.test(row.revision ?? '')
      && HASH.test(row.manifest_hash ?? '') && HASH.test(row.receipt_hash ?? '') && definition?.browser
      && !Object.hasOwn(definition, 'taskScopes') && JSON.parse(row.history).length === 0;
  }

  function lastScopeCompilation(row) {
    const event = JSON.parse(row.history).findLast(entry => entry.status === 'compiled_dependency_scope');
    return event?.compiledRevision === row.revision && event.compiledManifestHash === row.manifest_hash
      && event.receiptHash === row.receipt_hash && HASH.test(event.revision ?? '') ? event : null;
  }

  function compiledBrowserCheckpointId(row) {
    if (row.status !== 'draft' || row.receipt_state !== 'saved' || !HASH.test(row.receipt_hash ?? '')) return null;
    const entry = JSON.parse(row.history).at(-1);
    return entry?.status === 'compiled_failed_browser' && entry.revision === row.revision
      && entry.manifestHash === row.manifest_hash && entry.receiptHash === row.receipt_hash && ID.test(entry.recoveryCheckpointId ?? '')
      ? entry.recoveryCheckpointId : null;
  }

  const metadataHistory = row => JSON.parse(row.history).map(({ revision, manifestHash, status, feedback, at }) => ({ revision, manifestHash, status, feedback, at }));
  function hasApprovedSibling(row) {
    return !!db.prepare("SELECT 1 FROM proposals WHERE project_id=? AND run_id=? AND context_key=? AND status='approved' AND id<>? LIMIT 1")
      .get(row.project_id, row.run_id, row.context_key, row.id);
  }
  function dto(row, current, verifiedNextStage, archiveOnly = false) {
    const approval = row.approval ? JSON.parse(row.approval) : null, definition = row.proposal ? JSON.parse(row.proposal) : null;
    const snapshot = JSON.parse(row.snapshot), policyRenewal = snapshot.policyRenewal;
    const compilation = lastScopeCompilation(row);
    const frozen = policyRenewal ? !!db.prepare('SELECT 1 FROM execution_freezes WHERE proposal_id=?').get(row.id) : frozenPlanning(snapshot.context.binding);
    const usage = { inputTokens: row.input_tokens, outputTokens: row.output_tokens };
    const costEstimate = row.receipt_state === 'saved' && row.receipt_hash ? estimateModelCall({ model: row.model, usage }, snapshot.modelPrice) : null;
    const approved = current && row.status === 'approved' && approval?.revision === row.revision;
    const stage = snapshot.generation?.stage, partial = isHttpGeneration(stage);
    const browserCheckpoint = current && !frozen && stage === 'browser' ? compiledBrowserCheckpointId(row) : null;
    const graphDefinitionRequired = snapshot.context.task.dependencyExecution === true && !hasDependencyExecutionDefinition(definition);
    const missingHttpRequirementIds = partial && definition
      ? missingStagedHttpRequirements(definition, runtimeVerificationRequirements(snapshot.context).map(item => item.id), snapshot.context.engineeringContract) : null;
    let nextGenerationStage;
    if (partial && row.status === 'draft' && definition) nextGenerationStage = missingHttpRequirementIds.length
      ? remainingRuntimeHttpSteps(snapshot.context, definition.steps) > 0 ? 'http-supplement' : 'http' : 'browser';
    else if (stage && row.error !== DEPENDENCY_SCOPE_COVERAGE_ERROR && ['failed', 'timed_out'].includes(row.status)) nextGenerationStage = verifiedNextStage ?? stage;
    return { id: row.id, projectId: row.project_id, runId: row.run_id, attempt: row.attempt, origin: row.origin, status: row.status, current, coverage: 'structural_only', executed: false, approved,
      ...(archiveOnly ? { archiveOnly: true } : {}),
      notice: partial ? 'HTTP 阶段草案须完成后续阶段，当前尚不能确认联合清单。' : policyRenewal ? '已固定原清单和已停止候选的账本记录。开始修复前会核对源码、Git 和原始回执。' : row.status === 'draft' && graphDefinitionRequired ? dependencyExecutionDefinitionReason : '仅测试定义与人工审阅，尚未执行测试或证明软件通过。',
      ...(stage ? { generationStage: stage } : {}), ...(snapshot.generation?.slotCount ? { wireFormat: snapshot.generation.wireFormat, slotCount: snapshot.generation.slotCount } : {}),
      ...(snapshot.generation?.browserRepairBaseline ? { repairFormat: 'browser_patch' } : {}),
      ...(snapshot.generation?.behaviorRepair ? { repairFormat: 'behavior_reference_patch' } : {}),
      ...(nextGenerationStage ? { nextGenerationStage } : {}), ...(missingHttpRequirementIds ? { missingHttpRequirementIds } : {}),
      ...(snapshot.repairOf ? { agentRole: 'verification_repair', repairOf: snapshot.repairOf } : {}),
      ...(snapshot.supersedesUnconfirmed ? { supersedesUnconfirmed: snapshot.supersedesUnconfirmed } : {}),
      ...(row.status === 'reconciliation_required' ? { active: !!row.active } : {}),
      ...(compilation ? { compiledFromRevision: compilation.revision } : {}),
      ...(browserCheckpoint ? { compiledBrowserCheckpointId: browserCheckpoint } : {}),
      ...(snapshot.compilationFailure ? { compilationFailure: snapshot.compilationFailure } : {}),
      ...(snapshot.compilationFailure?.kind === 'behavior_coverage' && snapshot.compilationFailure.missing.length ? {
        failureClassification: classifyVerificationFailure({ reason: 'coverage_omission', scope: 'verification:definition', obligationIds: snapshot.compilationFailure.missing }),
      } : {}),
      ...(snapshot.assertionCorrections?.length ? { assertionCorrections: snapshot.assertionCorrections } : {}),
      ...(policyRenewal ? { policyRenewal } : {}), binding: snapshot.binding, revision: row.revision, proposal: definition,
      manifestHash: row.manifest_hash, policyHash: snapshot.binding.policyHash, approval, history: metadataHistory(row), frozenForCoding: frozen,
      model: row.model, usage, ...(costEstimate ? { costEstimate } : {}), finishReason: row.finish_reason, dispatched: !!row.dispatched,
      receiptState: row.receipt_state, receipt: row.receipt_hash ? { sha256: row.receipt_hash, bytes: row.receipt_bytes } : null,
      error: row.error ? '提案未获得完整有效结论，请保留历史并核对状态。' : null, errorCode: row.error, startedAt: row.started_at, finishedAt: row.finished_at,
      actions: { canCancel: states.has(row.id) && row.status === 'generating', canRevise: current && !policyRenewal && !frozen && !partial && ['draft', 'rejected', 'approved'].includes(row.status),
        ...(current && !frozen && mayCompileSavedDefinition(row, snapshot, definition) && latestModel({ projectId: row.project_id, runId: row.run_id })?.id === row.id
          && !rejectedManifest(row.manifest_hash) ? { canCompileDependencyDefinition: true } : {}),
        canApprove: current && !frozen && !partial && !graphDefinitionRequired && row.status === 'draft' && !rejectedManifest(row.manifest_hash) && (!policyRenewal || !hasApprovedSibling(row)), canReject: current && !frozen && !partial && ['draft', 'approved'].includes(row.status) } };
  }
  const readPlanning = async (pid, rid, signal) => {
    const raw = await race(() => getPlanning(pid, rid), signal);
    try { return planningData(raw, pid, rid); }
    catch (e) { if (e.status === 404 || e.status === 409) throw e; fail(409, 'approval_required', '当前规格、计划和工程草案尚未完整发布。'); }
  };
  const revoke = row => { const handle = handles.get(row.id); if (handle) { try { control.revoke(handle); } catch {} handles.delete(row.id); } };
  const errorCodes = new Set(['invalid_input', 'invalid_model_response', 'invalid_proposal', 'behavior_coverage_missing', 'credential_response', 'receipt_failed', 'abnormal_finish', 'response_too_large', 'response_error', 'transport_error', 'http_error', 'model_timeout', 'cancelled', 'stale_planning', 'not_configured', DEPENDENCY_SCOPE_COVERAGE_ERROR]);
  const boundedSettle = async promises => { let timer; try { await Promise.race([Promise.allSettled(promises), new Promise(r => { timer = setTimeout(r, cleanupMs); })]); } finally { clearTimeout(timer); } };
  function runModel(row, settings, retry) {
    const key = settings.apiKey ?? '';
    const snapshot = JSON.parse(row.snapshot), controller = new AbortController(), state = { row, controller, alive: true, modelSettled: true, receiptSettled: true, receiptStarted: false, receiptFailed: false, pending: [], timedOut: false };
    const deadline = Date.parse(row.started_at) + snapshot.requestTimeoutMs;
    state.check = () => {
      need(owns() && state.alive, 409, 'stale_owner', '旧提案回调不可发布。');
      if (Date.now() >= deadline) { state.timedOut = true; controller.abort(); }
      need(!controller.signal.aborted && !closing && select(row.id)?.status === 'generating', 409, state.timedOut ? 'model_timeout' : 'cancelled', '提案请求已停止。');
      need(!state.receiptFailed, 400, 'receipt_failed', '本次回执边界已失效。');
      admission(row.project_id);
    };
    const timer = setTimeout(() => { state.timedOut = true; controller.abort(); }, Math.max(1, deadline - Date.now()));
    const receiptPath = path.join(receipts, `${row.id}.json`);
    state.done = Promise.resolve().then(async () => {
      try {
        const generation = snapshot.generation;
        state.check(); const current = await readPlanning(row.project_id, row.run_id, controller.signal); state.check();
        need(current.key === row.context_key, 409, 'stale_planning', '规划版本已变化。'); noSecret(snapshot.context);
        const sourceHttp = generation?.httpSourceId ? await httpSource(snapshot, generation) : null;
        const model = createModel({ config: { ...settings, timeoutMs: Math.max(1, deadline - Date.now()) } });
        need(typeof model === 'function', 500, 'model_failed', '模型工厂无效。'); state.check();
        const onReceipt = async raw => {
          try {
            state.check(); need(!state.receiptStarted, 409, 'receipt_failed', '回执重复。');
            const receipt = copyData(fields(raw, ['model', 'finishReason', 'usage', 'content']), 2 * 1024 * 1024);
            fields(receipt.usage, ['inputTokens', 'outputTokens']);
            need(receipt.model === settings.model.trim() && typeof receipt.content === 'string' && Buffer.byteLength(receipt.content) <= 256 * 1024
              && ['stop', 'length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', 'unknown'].includes(receipt.finishReason)
              && Object.values(receipt.usage).every(v => v === null || known(v) !== null), 400, 'receipt_failed', '回执结构无效。');
            state.receiptStarted = true; const guarded = (generation?.slotCount ? guardStrictHttpContent : guardModelContent)(receipt.content, key, 256 * 1024); receipt.content = guarded.content; state.credentialResponse = guarded.credentialResponse;
            state.receipt = receipt; db.prepare("UPDATE proposals SET model=?,input_tokens=?,output_tokens=?,finish_reason=?,receipt_state='writing' WHERE id=?").run(receipt.model, receipt.usage.inputTokens, receipt.usage.outputTokens, receipt.finishReason, row.id);
            const contents = JSON.stringify(receipt), writer = deps.writeReceipt ?? (async ({ filename, contents, signal }) => writeFile(filename, contents, { flag: 'wx', mode: 0o600, signal }));
            state.receiptSettled = false;
            const writing = Promise.resolve().then(async () => { state.check(); await writer({ filename: receiptPath, contents, signal: controller.signal });
              const stat = await lstat(receiptPath); need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024, 400, 'receipt_failed', '回执文件无效。');
              await chmod(receiptPath, 0o600);
              const bytes = await readFile(receiptPath); need(bytes.equals(Buffer.from(contents)), 400, 'receipt_failed', '回执落盘内容不一致。');
              state.check(); db.prepare("UPDATE proposals SET receipt_state='saved',receipt_hash=?,receipt_bytes=? WHERE id=?").run(digest(bytes), bytes.length, row.id);
            });
            state.pending.push(writing); writing.then(() => { state.receiptSettled = true; }, () => { state.receiptSettled = true; });
            try { await race(() => writing, controller.signal); } catch { state.check(); fail(500, 'receipt_failed', '私有回执未完整保存。'); }
          } catch (error) { state.receiptFailed = true; throw error; }
        };
        state.modelSettled = false;
        const request = Promise.resolve().then(() => { state.check(); db.prepare('UPDATE proposals SET dispatched=1 WHERE id=?').run(row.id);
          const { artifactSteps, dragRequirements, behaviorRequirements, ...modelContext } = structuredClone(snapshot.context);
          if (generation) modelContext.requirements = runtimeVerificationRequirements(snapshot.context);
          const confirmedRequirementCount = snapshot.context.requirements.length;
          return model({ ...modelContext, ...(generation ? { generationStage: generation.stage } : {}),
            ...(generation?.browserRepairBaseline ? { browserRepairBaseline: generation.browserRepairBaseline } : {}),
            ...(generation?.behaviorRepair ? { behaviorRepair: generation.behaviorRepair } : {}),
            ...(generation?.browserRepairTargets ? { browserRepairTargets: generation.browserRepairTargets } : {}),
            ...(modelContext.requirements.length !== confirmedRequirementCount ? { confirmedRequirementCount } : {}),
            ...(artifactSteps?.length && isHttpGeneration(generation?.stage) ? { reservedHttpSteps: artifactSteps.length } : {}),
            ...(dragRequirements?.length && !isHttpGeneration(generation?.stage) ? { dragRequirements } : {}),
            ...(behaviorRequirements && !isHttpGeneration(generation?.stage) ? { behaviorRequirements } : {}),
            ...(behaviorRequirements && generation?.stage === 'browser' && sourceHttp ? { httpBehaviorWitnesses:
              verificationBehaviorScenarios({ steps: [...sourceHttp.proposal.steps, ...(artifactSteps ?? [])] })[0].steps } : {}),
            ...(generation?.stage === 'http-supplement' ? { previousHttp: sourceHttp.proposal } : {}),
            ...(retry?.feedback ? { retryFeedback: retry.feedback } : {}),
            ...(snapshot.repairOf ? { repair: { fromProposalId: snapshot.repairOf, proposal: retry.proposal } } : {}),
            signal: controller.signal, onReceipt }); });
        state.pending.push(request); request.then(() => { state.modelSettled = true; }, () => { state.modelSettled = true; });
        const response = copyData(await race(() => request, controller.signal)); state.check();
        fields(response, ['proposal', 'model', 'usage', 'policyHash', 'coverage']);
        need(state.receipt && select(row.id).receipt_state === 'saved' && state.receipt.finishReason === receiptFinish(generation) && !state.credentialResponse, 400, state.credentialResponse ? 'credential_response' : 'receipt_failed', '未取得正常完整回执。');
        let returned; try { returned = decodeReceipt(state.receipt.content, generation); } catch (error) {
          fail(400, 'invalid_model_response', generation?.browserRepairBaseline ? error.message : '回执不是JSON提案。');
        }
        // Independently derive known browser format corrections from the original receipt.
        if (generation?.stage === 'browser') returned = repairBrowserScenarioShape(returned, snapshot.context.engineeringContract) ?? returned;
        else if (!generation) returned = discardModelTaskScopes(repairJointBrowserScenarioShape(returned, snapshot.context.engineeringContract), snapshot.context.task);
        const modelProposal = !generation ? discardModelTaskScopes(response.proposal, snapshot.context.task) : response.proposal;
        need(contentRevision(modelProposal) === contentRevision(returned) && response.model === state.receipt.model && contentRevision(response.usage) === contentRevision(state.receipt.usage)
          && response.policyHash === verificationModelPolicy.hash && response.coverage === 'structural_only', 400, 'receipt_failed', '返回提案与回执或当前规则不一致。');
        const latestSource = generation?.httpSourceId ? await httpSource(snapshot, generation) : null;
        const staged = isHttpGeneration(generation?.stage) ? inspectHttp(response.proposal, snapshot, latestSource?.proposal) : null;
        if (staged && !staged.missing.length) {
          const taskGaps = describeHttpTaskGaps(staged.proposal.steps, snapshot.context);
          if (taskGaps) fail(400, 'invalid_model_response', taskGaps);
        }
        if (generation?.stage === 'browser') need(!latestSource.missing.length, 409, 'stale_verification_stage', 'HTTP 阶段仍有缺项。');
        const definition = generation?.stage === 'browser' ? joinBrowserStage(response.proposal, latestSource, snapshot.context)
          : staged?.proposal ?? draftWithBehaviorCoverage(modelProposal, snapshot.context.behaviorRequirements);
        if (snapshot.context.task.executionMode === 'overall') delete definition.taskScopes;
        if (generation?.stage === 'browser') validateGeneratedBrowser(definition, snapshot.context);
        const { inspected, corrections } = compileGeneratedDefinition(inspect(definition, snapshot, staged?.inspected), snapshot, generation);
        if (generation?.behaviorRepair) corrections.push({ kind: 'behavior_reference_patch', fromProposalId: snapshot.repairOf,
          targetBehaviorIds: generation.behaviorRepair.targets, originalStepCount: generation.behaviorRepair.baseline.steps.length,
          compiledStepCount: definition.browser.steps.length });
        const currentFinal = await readPlanning(row.project_id, row.run_id, controller.signal); state.check();
        need(currentFinal.key === row.context_key, 409, 'stale_planning', '规划版本已变化。');
        if (corrections.length) snapshot.assertionCorrections = corrections;
        transaction(() => { state.check(); db.prepare("UPDATE proposals SET proposal=?,revision=?,manifest_hash=?,snapshot=?,status='draft',active=0,error=NULL,finished_at=? WHERE id=? AND owner=?").run(JSON.stringify(inspected.definition), inspected.revision, inspected.manifestHash, JSON.stringify(snapshot), new Date().toISOString(), row.id, owner); });
      } catch (e) {
        controller.abort(); await boundedSettle(state.pending);
        if (owns()) {
          const code = state.timedOut ? 'model_timeout' : closing || select(row.id)?.status === 'cancel_requested' ? 'cancelled' : state.receiptFailed ? 'receipt_failed' : errorCodes.has(e.code) ? e.code : 'model_failed';
          // All incomplete dispatched requests (reset, truncated stream, abort,
          // timeout or an unproven adapter) remain unknown, not only cancellations.
          const evidence = verificationRequestEvidence(e);
          if (evidence && !evidence.dispatched) db.prepare('UPDATE proposals SET dispatched=0 WHERE id=? AND owner=?').run(row.id, owner);
          const remoteUnconfirmed = select(row.id)?.dispatched === 1 && !state.receiptStarted
            && !(evidence && (!evidence.dispatched || evidence.responseComplete));
          const unknown = !state.modelSettled || !state.receiptSettled || remoteUnconfirmed;
          const status = unknown ? 'reconciliation_required' : code === 'cancelled' ? 'cancelled' : code === 'model_timeout' ? 'timed_out' : code === 'stale_planning' ? 'stale' : 'failed';
          if (!unknown && e.compilationFailure) snapshot.compilationFailure = { ...e.compilationFailure, message: e.message };
          db.prepare("UPDATE proposals SET status=?,active=?,error=?,snapshot=?,receipt_state=CASE WHEN receipt_state='writing' THEN ? ELSE receipt_state END,finished_at=? WHERE id=? AND owner=?").run(status, unknown ? 1 : 0, code, JSON.stringify(snapshot), state.receiptSettled ? 'failed' : 'unknown', new Date().toISOString(), row.id, owner);
        }
      } finally { state.alive = false; clearTimeout(timer); states.delete(row.id); }
    });
    states.set(row.id, state);
  }

  async function recompileBrowserReceipt(row, saved, source, snapshot) {
    const receipt = await readSavedPrivateReceipt(row);
    need(receipt.model === row.model && contentRevision(receipt.usage) === contentRevision({ inputTokens: row.input_tokens, outputTokens: row.output_tokens })
      && ![...secrets].some(key => guardModelContent(receipt.content, key, verificationModelPolicy.responseBytes).credentialResponse),
    409, 'invalid_retry_receipt', '浏览器清单的模型回执未通过核对。');
    const generation = saved.generation;
    try {
      const raw = copyData(decodeReceipt(receipt.content, generation), verificationModelPolicy.responseBytes);
      const shaped = repairBrowserScenarioShape(raw, snapshot.context.engineeringContract) ?? raw;
      const definition = joinBrowserStage(shaped, source, snapshot.context);
      validateGeneratedBrowser(definition, snapshot.context);
      const compiled = compileGeneratedDefinition(inspect(definition, snapshot), snapshot, generation);
      return compiled.corrections.some(item => item.kind?.startsWith('browser_')) ? compiled : null;
    } catch (error) {
      if (['invalid_model_response', 'invalid_proposal', 'behavior_coverage_missing', 'invalid_contract', 'invalid_browser_scenario', DEPENDENCY_SCOPE_COVERAGE_ERROR].includes(error.code)) return null;
      throw error;
    }
  }

  async function saveCompiledVerificationReceipt(input, op, snapshot, latest, row, saved, { inspected, corrections }, status = 'compiled_failed_browser') {
    need((await op.planning()).key === snapshot.key, 409, 'stale_planning', '清单所属规划已变化。');
    const recovered = transaction(() => {
      op.admit();
      const freshLatest = latestModel(input), fresh = select(row.id);
      const unchanged = (current, old) => current?.id === old.id && current.status === old.status
        && current.snapshot === old.snapshot && current.receipt_hash === old.receipt_hash;
      need(!active(input.projectId) && !frozenPlanning(snapshot.context.binding)
        && unchanged(freshLatest, latest) && unchanged(fresh, row) && !fresh.proposal && !fresh.revision && !fresh.approval,
      409, 'stale_revision', '清单、回执或批准资格已变化。');
      if (rejectedManifest(inspected.manifestHash)) return null;
      const { compilationFailure, ...priorRecord } = saved;
      const history = [...JSON.parse(row.history), { status: 'failed', feedback: compilationFailure.message,
        errorCode: row.error, compilationFailure, receiptHash: row.receipt_hash, at: row.finished_at }, {
        revision: inspected.revision, manifestHash: inspected.manifestHash, status,
        feedback: '已从原模型回执重建并重新校验验收清单。', receiptHash: row.receipt_hash,
        recoveryCheckpointId: latest.id, at: new Date().toISOString() }];
      db.prepare("UPDATE proposals SET context_key=?,snapshot=?,status='draft',proposal=?,revision=?,manifest_hash=?,history=?,error=NULL WHERE id=?")
        .run(snapshot.key, JSON.stringify({ ...priorRecord, ...snapshot, assertionCorrections: corrections }), JSON.stringify(inspected.definition),
          inspected.revision, inspected.manifestHash, JSON.stringify(history), row.id);
      return select(row.id);
    });
    return recovered && { proposal: dto(recovered, true) };
  }

  const implementation = {
    async list(input, op) {
      let current = null; try { current = await op.planning(); } catch (e) { if (e.status !== 409) throw e; }
      const { settings, ready, contractRevision } = modelSelection();
      op.check(); const rows = db.prepare('SELECT * FROM proposals WHERE project_id=? AND run_id=? ORDER BY attempt').all(input.projectId, input.runId);
      const open = !barriers.has(input.projectId) && op.generation === (generations.get(input.projectId) ?? 0), busy = active(input.projectId);
      const manualCount = rows.filter(row => row.origin === 'manual').length, frozen = current && frozenPlanning(current.context.binding);
      const commonReason = !current ? '当前工程计划尚未确认或来源已失效。' : !open ? '项目检查点已变化。' : busy ? '该项目有提案或未知回执待协调。' : frozen ? '本规划已进入编码，验收定义已冻结；修改验收须形成新规划版本。' : null;
      const latest = rows.findLast(row => row.origin === 'model');
      let verifiedNextStage, interruptedRepair;
      if (!commonReason && ready && failedSupplementPair(current, latest)) {
        const next = await generationStage(current, latest);
        op.check();
        if (!active(input.projectId) && latestModel(input)?.id === latest.id && (next?.supplementAttempts || next?.stage === 'browser')) {
          verifiedNextStage = next.stage;
        }
      }
      if (open && ready && current && busy) {
        const interrupted = interruptedRepairSource(current, latest, settings.wireFormat);
        if (interrupted) {
          try {
            await readSavedPrivateReceipt(interrupted.prior);
            const generation = await proposalGeneration(current, interrupted.prior, settings.wireFormat);
            op.check();
            const fresh = latestModel(input);
            const source = interruptedRepairSource(current, fresh, settings.wireFormat);
            if (fresh?.id === latest.id && source?.prior.receipt_hash === interrupted.prior.receipt_hash && sameGeneration(generation, source.saved.generation)) {
              interruptedRepair = { proposalId: latest.id, repairOf: interrupted.prior.id };
            }
          } catch (error) { if (!['invalid_retry_receipt', 'stale_verification_stage', 'contract_changed'].includes(error.code)) throw error; }
        }
      }
      return { coverage: 'structural_only', capabilities: { canPropose: !!current && open && !busy && !frozen && ready, contractRevision,
        ...(interruptedRepair ? { interruptedRepair } : {}),
        budget: { timeoutMs: requestTimeoutMs }, model: settings.model, reason: commonReason ?? (!ready ? '测试模型尚未配置。' : null),
        canImportDefinition: !commonReason && manualCount < MAX_MANUAL_DEFINITIONS,
        manualBudget: { maxDefinitions: MAX_MANUAL_DEFINITIONS, remainingDefinitions: Math.max(0, MAX_MANUAL_DEFINITIONS - manualCount) },
        manualReason: commonReason ?? (manualCount >= MAX_MANUAL_DEFINITIONS ? '本运行人工定义数量已达上限。' : null) },
      proposals: rows.map(row => {
        const live = !!(open && !busy && proposalSnapshot(current, row));
        const archiveOnly = !live && !!(open && retainedWorkerSnapshot(current, row));
        return dto(row, live || archiveOnly, row.id === latest?.id ? verifiedNextStage : undefined, archiveOnly);
      }) };
    },
    async propose(input, op, { previousProposalId, supersedeProposalId }) {
      const snapshot = await op.planning(); op.admit();
      const { settings, modelPrice, ready, contractRevision } = modelSelection();
      noSecret(snapshot.context);
      need(!frozenPlanning(snapshot.context.binding), 409, 'definition_frozen', '本版本已进入编码，不能替换验收定义。');
      need(input.contractRevision === contractRevision, 409, 'contract_changed', '测试提案规则或模型配置已变化，请重新确认。'); need(ready, 409, 'not_configured', '测试模型尚未配置。');
      const latest = latestModel(input);
      const interrupted = supersedeProposalId && latest?.id === supersedeProposalId ? interruptedRepairSource(snapshot, latest, settings.wireFormat) : null;
      need(!supersedeProposalId || interrupted?.prior.id === previousProposalId, 409, 'stale_retry_source', '原修复请求或已核验的失败稿已变化，未发起新的请求。');
      const currentPrior = (proposalSnapshot(snapshot, latest) || failedSupplementPair(snapshot, latest)) && !latest.active && retryableStatuses.has(latest.status);
      const retryId = previousProposalId ?? (currentPrior && (JSON.parse(latest.snapshot).generation?.stage || repairable(latest)) ? latest.id : null);
      const prior = interrupted?.prior ?? (retryId ? retrySource(input, retryId, snapshot) : null);
      const generation = await proposalGeneration(snapshot, prior, settings.wireFormat);
      let retryPrior = prior;
      if (generation?.stage === 'browser' && !sameBrowserPhase(snapshot, generation, prior)) {
        retryPrior = db.prepare(`SELECT * FROM proposals WHERE project_id=? AND run_id=? AND origin='model'
          AND status='failed' AND active=0 AND receipt_state='saved' AND json_extract(snapshot,'$.generation.stage')='browser'
          AND json_extract(snapshot,'$.generation.httpSourceId')=? ORDER BY attempt DESC LIMIT 40`)
          .all(input.projectId, input.runId, generation.httpSourceId).find(row => sameBrowserPhase(snapshot, generation, row)) ?? prior;
      }
      const retry = retryPrior ? await prepareRetry(retryPrior, snapshot, generation) : null;
      const repairOf = retry?.feedback && repairable(retryPrior)
        && (generation?.restartFromSupplement || generation?.jointSourceId === retryPrior.id || generation?.stage === 'http' && !JSON.parse(retryPrior.snapshot).generation
          || generation?.stage === JSON.parse(retryPrior.snapshot).generation?.stage) ? retryPrior.id : null;
      if (repairOf && retry.behaviorRepair) generation.behaviorRepair = retry.behaviorRepair;
      if (repairOf && generation?.stage === 'browser' && !snapshot.context.behaviorRequirements) {
        const targets = interrupted?.saved.generation?.browserRepairTargets ?? (!interrupted && retry.browserRepair?.targets);
        const baseline = interrupted?.saved.generation?.browserRepairBaseline ?? (!interrupted
          && (retry.browserRepair?.baseline ?? await browserRepairBaseline(snapshot, generation, retryPrior)));
        if (baseline) generation.browserRepairBaseline = baseline;
        if (targets) {
          generation.browserRepairTargets = targets;
          retry.proposal = null;
        }
      }
      if (interrupted) {
        await readSavedPrivateReceipt(prior);
        need(repairOf === prior.id && sameGeneration(generation, interrupted.saved.generation),
          409, 'stale_retry_source', '原修复阶段、接口清单或回包规则已变化，未发起新的请求。');
        need((await op.planning()).key === snapshot.key, 409, 'stale_planning', '原修复的规格或工程计划已变化，未发起新的请求。');
      }
      if (retry) {
        const draftJson = repairOf && retry.proposal ? JSON.stringify(retry.proposal) : '';
        if (!draftJson || Buffer.byteLength(draftJson) > MAX_VERIFICATION_REPAIR_DRAFT_BYTES) retry.proposal = null;
        else if ([...secrets].some(key => guardStrictHttpContent(draftJson, key, MAX_VERIFICATION_REPAIR_DRAFT_BYTES).credentialResponse)) {
          retry.proposal = null;
          retry.feedback = '上一稿含有不可转发的凭据信息。请依据已确认计划，按当前阶段格式重新提交结构化清单。';
        }
        noSecret(retry);
      }
      const row = transaction(() => { op.admit();
        if (interrupted) {
          const fresh = latestModel(input);
          const source = interruptedRepairSource(snapshot, fresh, settings.wireFormat);
          need(fresh?.id === supersedeProposalId && source?.prior.id === prior.id
            && source.prior.receipt_hash === prior.receipt_hash && source.prior.receipt_bytes === prior.receipt_bytes,
          409, 'stale_retry_source', '原修复请求或已核验的失败稿已变化，未发起新的请求。');
          // Fence local admission only. The original provider request and its usage are still unknown.
          db.prepare('UPDATE proposals SET active=0 WHERE id=?').run(supersedeProposalId);
        } else if (prior) {
          const latest = retrySource(input, prior.id, snapshot);
          need(latest.status === prior.status && latest.revision === prior.revision && latest.receipt_hash === prior.receipt_hash,
            409, 'stale_retry_source', '参考清单已变化，请重新核对再返工。');
        }
        need(!active(input.projectId), 409, 'project_busy', '该项目有提案或未知回执待协调。');
        if (retryPrior && retryPrior !== prior) {
          const fresh = select(retryPrior.id);
          need(sameBrowserPhase(snapshot, generation, fresh) && fresh.receipt_hash === retryPrior.receipt_hash,
            409, 'stale_retry_source', '参考浏览器清单已变化，请重新核对再返工。');
        }
        const id = randomUUID(), recorded = { ...snapshot, requestTimeoutMs, ...(generation ? { generation } : {}), ...(retryPrior ? { retryFrom: retryPrior.id } : {}),
          ...(repairOf ? { repairOf } : {}), ...(supersedeProposalId ? { supersedesUnconfirmed: supersedeProposalId } : {}), ...(modelPrice ? { modelPrice } : {}) };
        db.prepare("INSERT INTO proposals(id,project_id,run_id,owner,attempt,context_key,snapshot,status,active,history,receipt_state,started_at) VALUES(?,?,?,?,?,?,?,'generating',1,'[]','not_received',?)")
          .run(id, input.projectId, input.runId, owner, nextAttempt(input), snapshot.key, JSON.stringify(recorded), new Date().toISOString());
        return select(id);
      });
      runModel(row, settings, retry); return { proposal: dto(row, true) };
    },
    // Follow the settled repair chain when a newer rewrite loses usable checks.
    async compileSavedBrowserFailure(input, op) {
      const snapshot = await op.planning(); op.admit();
      const latest = lookup(input), generation = JSON.parse(latest.snapshot).generation;
      if (!sameBrowserPhase(snapshot, generation, latest) || !repairable(latest) || latestModel(input)?.id !== latest.id
        || active(input.projectId) || frozenPlanning(snapshot.context.binding)) return null;
      const source = await httpSource(snapshot, generation, new Set(), true);
      if (source.missing.length || describeHttpTaskGaps(source.proposal.steps, snapshot.context)) return null;
      modelSelection();
      let row = latest;
      while (row && sameBrowserPhase(snapshot, generation, row) && repairable(row) && !row.proposal && !row.revision && !row.approval) {
        const saved = JSON.parse(row.snapshot), failure = saved.compilationFailure;
        if (['task_scope', 'browser_delete'].includes(failure?.kind)) {
          const compiled = await recompileBrowserReceipt(row, saved, source, snapshot);
          if (compiled && !rejectedManifest(compiled.inspected.manifestHash)) {
            return saveCompiledVerificationReceipt(input, op, snapshot, latest, row, saved, compiled);
          }
        }
        const parent = saved.retryFrom === saved.repairOf && ID.test(saved.repairOf ?? '') ? select(saved.repairOf) : null;
        row = parent?.project_id === row.project_id && parent.run_id === row.run_id && parent.attempt < row.attempt ? parent : null;
      }
      return null;
    },
    async compileSavedBehaviorReferences(input, op) {
      const snapshot = await op.planning(); op.admit();
      const row = lookup(input), saved = JSON.parse(row.snapshot), failure = saved.compilationFailure;
      if (row.error !== 'behavior_coverage_missing' || !repairable(row) || row.active || row.dispatched !== 1 || row.finish_reason !== 'stop'
        || row.proposal || row.revision || row.approval || latestModel(input)?.id !== row.id || !snapshot.context.behaviorRequirements
        || active(input.projectId) || frozenPlanning(snapshot.context.binding) || failure?.kind !== 'behavior_coverage'
        || row.context_key !== saved.key || contentRevision(saved.context) !== contentRevision(snapshot.context)) return null;
      const receipt = await readSavedPrivateReceipt(row);
      need(receipt.model === row.model && contentRevision(receipt.usage) === contentRevision({ inputTokens: row.input_tokens, outputTokens: row.output_tokens }),
        409, 'invalid_retry_receipt', '行为映射的原模型回执归属无效。');
      const generation = saved.generation;
      const raw = copyData(decodeReceipt(receipt.content, generation), verificationModelPolicy.responseBytes);
      noSecret(raw);
      let proposed;
      if (generation?.stage === 'browser') {
        const source = await httpSource(snapshot, generation);
        const browser = repairBrowserScenarioShape(raw, snapshot.context.engineeringContract) ?? raw;
        proposed = joinBrowserStage(browser, source, snapshot.context);
        validateGeneratedBrowser(proposed, snapshot.context);
      } else if (!generation) {
        const { task, engineeringContract, behaviorRequirements } = snapshot.context;
        proposed = draftWithBehaviorCoverage(discardModelTaskScopes(repairJointBrowserScenarioShape(raw, engineeringContract), task), behaviorRequirements);
      } else return null;
      const { behaviorCoverage, ...definition } = proposed;
      let compiled;
      try {
        const requirements = snapshot.context.requirements.map(({ id }) => id);
        const baseline = inspectVerificationProposal({ proposal: definition, requirements, binding: snapshot.context.binding, tasks: snapshot.context.task.tasks });
        const corrected = repairRedundantBehaviorReferences({ requirements: snapshot.context.behaviorRequirements,
          scenarios: verificationBehaviorScenarios(baseline), mappings: behaviorCoverage.mappings });
        const expanded = !corrected && compileSharedBrowserObservations({ ...definition, behaviorCoverage });
        if (!corrected && !expanded) return null;
        compiled = compileGeneratedDefinition(inspect(expanded?.proposal ?? { ...definition,
          behaviorCoverage: { ...behaviorCoverage, mappings: corrected.mappings } }, snapshot), snapshot, generation);
        compiled.corrections.push(...(expanded?.corrections ?? [{ kind: 'redundant_behavior_references', removed: corrected.removed }]));
      } catch (error) {
        if (error.status === 400 || ['invalid_model_response', 'invalid_proposal', 'invalid_contract', 'invalid_browser_scenario', 'behavior_coverage_missing'].includes(error.code)) return null;
        throw error;
      }
      return saveCompiledVerificationReceipt(input, op, snapshot, row, row, saved, compiled, 'compiled_behavior_references');
    },
    // Internal recovery only. Reconstruct the exact previous draft from its
    // authenticated receipt instead of letting a caller supply test content.
    async compileSavedDependencyDefinition(input, op) {
      const current = await op.planning(); op.admit();
      const row = lookup(input), saved = JSON.parse(row.snapshot), snapshot = proposalSnapshot(current, row);
      const definition = row.proposal ? JSON.parse(row.proposal) : null;
      const applied = lastScopeCompilation(row);
      need(snapshot && matchesVerificationPlanningContext(current, saved) && latestModel(input)?.id === row.id
        && !active(input.projectId) && !frozenPlanning(current.context.binding), 409, 'stale_revision', '同版联合清单或项目检查点已变化。');
      const replay = applied && applied.revision === input.revision && row.status === 'draft' && !row.approval;
      need(replay || row.revision === input.revision && mayCompileSavedDefinition(row, saved, definition)
        && !rejectedManifest(row.manifest_hash), 409, 'stale_revision', '原版联合清单已修订、冻结或不再适合编译。');
      const receipt = await readSavedPrivateReceipt(row);
      modelSelection();
      need(receipt.finishReason === 'stop' && receipt.model === row.model
        && contentRevision(receipt.usage) === contentRevision({ inputTokens: row.input_tokens, outputTokens: row.output_tokens })
        && ![...secrets].some(key => guardModelContent(receipt.content, key, verificationModelPolicy.responseBytes).credentialResponse),
      409, 'invalid_retry_receipt', '联合清单的模型回执未通过核对。');
      let raw;
      try { raw = copyData(decodeReceipt(receipt.content), verificationModelPolicy.responseBytes); }
      catch { fail(409, 'invalid_retry_receipt', '模型回执无法重建原联合清单。'); }
      const original = inspect(repairJointBrowserScenarioShape(raw, snapshot.context.engineeringContract), snapshot);
      const expected = replay ? applied : row;
      need(original.revision === expected.revision
        && original.manifestHash === (replay ? applied.manifestHash : row.manifest_hash)
        && contentRevision(original.definition) === contentRevision(replay ? applied.proposal : definition),
      409, 'invalid_retry_receipt', '联合清单与原模型回执或已保存定义不一致。');
      const { inspected, corrections } = compileGeneratedDefinition(original, snapshot);
      need((await op.planning()).key === current.key, 409, 'stale_planning', '联合清单所属规划已变化。');
      const compiled = transaction(() => {
        op.admit();
        const fresh = lookup(input), concurrent = lastScopeCompilation(fresh);
        need(!active(input.projectId) && !frozenPlanning(snapshot.context.binding) && latestModel(input)?.id === row.id
          && fresh.status === 'draft' && fresh.receipt_hash === row.receipt_hash && !rejectedManifest(inspected.manifestHash),
        409, 'stale_revision', '联合清单、回执或批准资格已变化。');
        if (concurrent?.revision === input.revision && fresh.revision === inspected.revision && fresh.manifest_hash === inspected.manifestHash
          && contentRevision(JSON.parse(fresh.proposal)) === contentRevision(inspected.definition)) return fresh;
        need(!replay && fresh.revision === row.revision && fresh.history === row.history && fresh.proposal === row.proposal,
          409, 'stale_revision', '并发操作已更新原版联合清单。');
        if (corrections.length) saved.assertionCorrections = corrections;
        const history = [{ revision: original.revision, manifestHash: original.manifestHash, proposal: original.definition,
          compiledRevision: inspected.revision, compiledManifestHash: inspected.manifestHash, receiptHash: row.receipt_hash,
          status: 'compiled_dependency_scope', feedback: '依据原模型回执及当前工程计划编译逐任务验收范围。', at: new Date().toISOString() }];
        db.prepare('UPDATE proposals SET proposal=?,revision=?,manifest_hash=?,snapshot=?,history=? WHERE id=?')
          .run(JSON.stringify(inspected.definition), inspected.revision, inspected.manifestHash, JSON.stringify(saved), JSON.stringify(history), row.id);
        return select(row.id);
      });
      return { proposal: dto(compiled, true) };
    },
    async importDefinition(input, op) {
      const snapshot = await op.planning(); op.admit();
      const { contractRevision } = modelSelection(); feedbackText(input.feedback); noSecret({ context: snapshot.context, proposal: input.proposal, feedback: input.feedback });
      need(input.contractRevision === contractRevision, 409, 'contract_changed', '测试提案规则或模型配置已变化，请重新确认。');
      const inspected = inspect(input.proposal, snapshot), now = new Date().toISOString();
      const row = transaction(() => {
        op.admit(); need(!active(input.projectId), 409, 'project_busy', '该项目有提案或未知回执待协调。');
        need(!frozenPlanning(snapshot.context.binding), 409, 'definition_frozen', '本版本已进入编码，不能替换验收定义。');
        need(originCount(input, 'manual') < MAX_MANUAL_DEFINITIONS, 409, 'manual_budget_exhausted', '本运行人工定义数量已达上限。');
        const id = randomUUID(), history = [{ revision: inspected.revision, manifestHash: inspected.manifestHash, proposal: inspected.definition, status: 'imported', feedback: input.feedback, at: now }];
        db.prepare("INSERT INTO proposals(id,project_id,run_id,owner,attempt,context_key,snapshot,status,active,proposal,revision,manifest_hash,history,input_tokens,output_tokens,receipt_state,dispatched,started_at,finished_at,origin) VALUES(?,?,?,?,?,?,?,'draft',0,?,?,?,?,0,0,'not_applicable',0,?,?,'manual')")
          .run(id, input.projectId, input.runId, owner, nextAttempt(input), snapshot.key, JSON.stringify(snapshot), JSON.stringify(inspected.definition), inspected.revision, inspected.manifestHash, JSON.stringify(history), now, now);
        return select(id);
      });
      return { proposal: dto(row, true) };
    },
    async renewPolicy(input, op) {
      const current = await op.planning(); op.admit();
      const { contractRevision } = modelSelection();
      need(input.contractRevision === contractRevision && typeof input.sourceCommit === 'string' && /^[a-f0-9]{40}$/u.test(input.sourceCommit)
        && HASH.test(input.sourceRecordHash) && HASH.test(input.sourceManifestHash),
        409, 'contract_changed', '候选或测试规则已变化，请重新核对。');
      identifier(input.sourceExecutionId); feedbackText(input.feedback);
      return transaction(() => {
        op.admit(); need(!active(input.projectId), 409, 'project_busy', '项目仍有验收或未知回执在途。');
        const origin = lookup(input), prior = renewalOrigin(current, origin, input.revision);
        need(origin.manifest_hash === input.sourceManifestHash, 409, 'policy_renewal_changed', '原执行清单与冻结批准不匹配。');
        const policyRenewal = { sourceProposalId: origin.id, sourceRevision: origin.revision, sourcePolicyHash: prior.binding.policyHash,
          sourceManifestHash: origin.manifest_hash, sourceExecutionId: input.sourceExecutionId, sourceCommit: input.sourceCommit, sourceRecordHash: input.sourceRecordHash };
        const snapshot = { ...current, policyRenewal }, checked = inspect(prior.definition, snapshot);
        need(checked.manifestHash !== origin.manifest_hash && contentRevision(checked.definition) === contentRevision(prior.definition),
          409, 'policy_renewal_unavailable', '只可续认内容完全相同且运行规则已变化的联合清单。');
        noSecret({ context: snapshot.context, proposal: checked.definition, feedback: input.feedback });
        const siblings = db.prepare('SELECT * FROM proposals WHERE project_id=? AND run_id=? AND context_key=?').all(input.projectId, input.runId, snapshot.key);
        const existing = siblings.find(sibling => sibling.revision === checked.revision && ['draft', 'approved'].includes(sibling.status)
          && contentRevision(JSON.parse(sibling.snapshot).policyRenewal) === contentRevision(policyRenewal));
        if (existing) return { proposal: dto(existing, true), created: false };
        need(!siblings.some(sibling => sibling.status === 'approved') && !rejectedManifest(checked.manifestHash),
          409, 'policy_renewal_unavailable', '该规则已存在续认或已审批记录。');
        need(originCount(input, 'manual') < MAX_MANUAL_DEFINITIONS, 409, 'manual_budget_exhausted', '本运行人工定义数量已达上限。');
        const id = randomUUID(), now = new Date().toISOString();
        const history = [{ revision: checked.revision, manifestHash: checked.manifestHash, proposal: checked.definition, status: 'policy_renewed', feedback: input.feedback, at: now }];
        db.prepare("INSERT INTO proposals(id,project_id,run_id,owner,attempt,context_key,snapshot,status,active,proposal,revision,manifest_hash,history,input_tokens,output_tokens,receipt_state,dispatched,started_at,finished_at,origin) VALUES(?,?,?,?,?,?,?,'draft',0,?,?,?,?,0,0,'not_applicable',0,?,?,'manual')")
          .run(id, input.projectId, input.runId, owner, nextAttempt(input), snapshot.key, JSON.stringify(snapshot), JSON.stringify(checked.definition), checked.revision, checked.manifestHash, JSON.stringify(history), now, now);
        return { proposal: dto(select(id), true), created: true };
      });
    },
    async revise(input, op) { return edit(input, op, 'revise'); },
    async approve(input, op) { return edit(input, op, 'approve'); },
    async reject(input, op) { return edit(input, op, 'reject'); },
    async cancel(input) { const row = lookup(input), state = states.get(row.id); need(state && row.status === 'generating', 409, 'not_running', '当前控制器没有可取消请求。');
      db.prepare("UPDATE proposals SET status='cancel_requested' WHERE id=?").run(row.id); state.controller.abort(); return { proposal: dto(select(row.id), false) }; },
  };
  async function edit(input, op, action) {
    const before = lookup(input), current = await op.planning(); op.admit();
    const row = lookup(input), snapshot = proposalSnapshot(current, row); need(row.revision && input.revision === row.revision && before.revision === row.revision && snapshot, 409, 'stale_revision', '提案或当前规划版本已变化。');
    if (snapshot.policyRenewal) {
      need(action !== 'revise' && !db.prepare('SELECT 1 FROM execution_freezes WHERE proposal_id=?').get(row.id),
        409, 'definition_frozen', '规则续认只能审核原清单内容，开始研发后只读。');
      assertRenewalEvidence(snapshot, row, snapshot.policyRenewal.sourceExecutionId, snapshot.policyRenewal.sourceCommit);
    } else need(!frozenPlanning(current.context.binding), 409, 'definition_frozen', '编码开始后验收定义只读，修改须新规划版本。');
    need(!active(input.projectId) && ['draft', 'rejected', 'approved'].includes(row.status), 409, 'project_busy', '提案尚不可审阅或有未知请求。');
    feedbackText(input.feedback); noSecret({ feedback: input.feedback, ...(action === 'revise' ? { proposal: input.proposal } : {}) });
    if (action === 'approve' && row.status === 'approved') {
      assertDependencyExecutionDefinition(snapshot, JSON.parse(row.proposal));
      return { proposal: dto(row, true) };
    }
    need(!isHttpGeneration(JSON.parse(row.snapshot).generation?.stage), 409, 'definition_incomplete',
      'HTTP 阶段清单须先生成独立浏览器阶段，再进行联合审阅。');
    const history = JSON.parse(row.history);
    need(history.length < 60, 409, 'revision_limit', '提案审阅历史已达上限。');
    const inspected = inspect(action === 'revise' ? input.proposal : JSON.parse(row.proposal), snapshot);
    if (action === 'approve') assertDependencyExecutionDefinition(snapshot, inspected.definition);
    if (action === 'revise') need(inspected.manifestHash !== row.manifest_hash && history.filter(h => h.status === 'revised').length < 20, 409, 'no_change', '必须实际修订提案内容。');
    if (action === 'approve') need(row.status === 'draft' && !rejectedManifest(row.manifest_hash), 409, 'revision_required', '拒绝后必须实际修订，不能批准相同定义。');
    const now = new Date().toISOString(); history.push({ revision: row.revision, manifestHash: row.manifest_hash, proposal: JSON.parse(row.proposal), status: action === 'revise' ? 'revised' : action, feedback: input.feedback, at: now });
    transaction(() => { op.admit(); need(select(row.id).revision === input.revision && select(row.id).status === row.status, 409, 'stale_revision', '并发审阅已更新提案。'); revoke(row);
      if (action === 'approve') {
        const handle = control.approve({ proposal: inspected.definition, requirements: snapshot.context.requirements.map(r => r.id), binding: snapshot.context.binding, tasks: snapshot.context.task.tasks, feedback: input.feedback }); handles.set(row.id, handle);
        if (snapshot.policyRenewal) need(!hasApprovedSibling(row), 409, 'policy_renewal_unavailable', '当前规则已有独立批准。');
        else db.prepare("UPDATE proposals SET status='superseded' WHERE project_id=? AND run_id=? AND status='approved' AND id!=?").run(input.projectId, input.runId, row.id);
        const approval = { id: handle.id, revision: row.revision, approvedAt: now, feedback: input.feedback, phase: 'definition_only', coverage: 'structural_only' };
        db.prepare("UPDATE proposals SET status='approved',approval=?,history=? WHERE id=?").run(JSON.stringify(approval), JSON.stringify(history), row.id);
      } else {
        if (action === 'reject') db.prepare('INSERT OR IGNORE INTO rejections VALUES(?,?)').run(row.context_key, row.manifest_hash);
        db.prepare('UPDATE proposals SET status=?,proposal=?,revision=?,manifest_hash=?,rejected_hash=?,approval=NULL,history=? WHERE id=?').run(action === 'revise' ? 'draft' : 'rejected', JSON.stringify(inspected.definition), inspected.revision, inspected.manifestHash, action === 'reject' ? row.manifest_hash : row.rejected_hash, JSON.stringify(history), row.id);
      }
    });
    return { proposal: dto(select(row.id), true) };
  }
  const shapes = { list: ['projectId', 'runId'], propose: ['projectId', 'runId', 'contractRevision'], compileSavedDependencyDefinition: ['projectId', 'runId', 'proposalId', 'revision'],
    compileSavedBrowserFailure: ['projectId', 'runId', 'proposalId'],
    compileSavedBehaviorReferences: ['projectId', 'runId', 'proposalId'],
    importDefinition: ['projectId', 'runId', 'contractRevision', 'proposal', 'feedback'], revise: ['projectId', 'runId', 'proposalId', 'revision', 'proposal', 'feedback'],
    renewPolicy: ['projectId', 'runId', 'proposalId', 'revision', 'contractRevision', 'sourceExecutionId', 'sourceCommit', 'sourceRecordHash', 'sourceManifestHash', 'feedback'],
    approve: ['projectId', 'runId', 'proposalId', 'revision', 'feedback'], reject: ['projectId', 'runId', 'proposalId', 'revision', 'feedback'], cancel: ['projectId', 'runId', 'proposalId'] };
  const api = Object.fromEntries(Object.keys(shapes).map(name => [name, async (raw, internalOptions) => {
    const input = copyData(fields(raw, shapes[name])); identifier(input.projectId); identifier(input.runId); if (input.proposalId !== undefined) identifier(input.proposalId);
    const options = internalOptions === undefined ? {} : fields(internalOptions, [], name === 'propose' ? ['previousProposalId', 'supersedeProposalId'] : []);
    const previousProposalId = Object.hasOwn(options, 'previousProposalId') ? identifier(options.previousProposalId) : undefined;
    const supersedeProposalId = Object.hasOwn(options, 'supersedeProposalId') ? identifier(options.supersedeProposalId) : undefined;
    need(!supersedeProposalId || previousProposalId, 400, 'invalid_input', '继续修复须绑定原中断请求和失败稿。');
    const controller = new AbortController(), generation = generations.get(input.projectId) ?? 0, deadline = Date.now() + operationTimeoutMs;
    available(); if (!['list', 'cancel'].includes(name)) admission(input.projectId, generation);
    let complete; const done = new Promise(resolve => { complete = resolve; });
    const op = { name, projectId: input.projectId, controller, generation, done, check() { available(); need(!controller.signal.aborted && Date.now() < deadline, 503, 'operation_stopped', '提案操作已停止。'); },
      admit() { this.check(); admission(input.projectId, generation); }, async planning() { this.check(); const snapshot = await readPlanning(input.projectId, input.runId, controller.signal); this.check(); return snapshot; } };
    operations.add(op); const timer = setTimeout(() => controller.abort(), operationTimeoutMs);
    try { return await implementation[name](input, op, { previousProposalId, supersedeProposalId }); }
    catch (e) { if (failures.has(e)) throw e; if (controller.signal.aborted) fail(503, 'operation_stopped', '提案操作已停止。'); fail(500, 'service_failed', '提案服务未获得完整结论，请保留历史并重试读取。'); }
    finally { clearTimeout(timer); operations.delete(op); complete(); }
  }]));
  api.withProjectCheckpoint = async (projectId, work) => {
    available(); identifier(projectId); need(typeof work === 'function', 400, 'invalid_input', '检查点需要可信内部回调。');
    need(!barriers.has(projectId), 409, 'project_checkpoint', '项目已有检查点。'); let complete; const done = new Promise(r => { complete = r; }); barriers.set(projectId, done);
    try { need(!active(projectId) && ![...operations].some(op => op.projectId === projectId && op.name !== 'list'), 409, 'project_busy', '项目仍有提案、审阅或未知回执在途。'); generations.set(projectId, (generations.get(projectId) ?? 0) + 1); return await work(); }
    finally { barriers.delete(projectId); complete(); }
  };
  // Internal capability, deliberately absent from HTTP routes. A serialized
  // approval or candidate-provided report cannot create a compiled manifest.
  api.assertFrozenExecution = raw => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision']));
    for (const key of ['projectId', 'runId', 'proposalId']) identifier(input[key]);
    available(); need(typeof ownOptions.getPlanningSync === 'function', 409, 'execution_unavailable', '缺少当前规划同步门禁。');
    const row = lookup(input), current = planningData(ownOptions.getPlanningSync(input.projectId, input.runId), input.projectId, input.runId);
    const snapshot = proposalSnapshot(current, row) ?? retainedWorkerSnapshot(current, row);
    const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(row.id);
    need(row.status === 'approved' && row.revision === input.revision && !!snapshot && frozen?.revision === row.revision && frozen.context_key === snapshot.key
      && frozen.manifest_hash === row.manifest_hash, 409, 'stale_revision', '冻结验收或当前规划已变化。');
    return structuredClone(snapshot.binding);
  };
  api.assertPolicyRenewal = raw => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision', 'sourceProposalId', 'sourceRevision', 'sourceExecutionId', 'sourceCommit', 'sourceRecordHash', 'sourceManifestHash']));
    for (const key of ['projectId', 'runId', 'proposalId', 'sourceProposalId', 'sourceExecutionId']) identifier(input[key]);
    available(); need(typeof ownOptions.getPlanningSync === 'function', 409, 'execution_unavailable', '缺少当前规划同步门禁。');
    const row = lookup(input), current = planningData(ownOptions.getPlanningSync(input.projectId, input.runId), input.projectId, input.runId);
    const snapshot = proposalSnapshot(current, row);
    need(snapshot && row.status === 'approved' && row.revision === input.revision && JSON.parse(row.approval)?.revision === row.revision,
      409, 'approval_required', '须先确认当前规则续认清单。');
    const proof = assertRenewalEvidence(snapshot, row, input.sourceExecutionId, input.sourceCommit);
    need(proof.sourceProposalId === input.sourceProposalId && proof.sourceRevision === input.sourceRevision
      && proof.sourceRecordHash === input.sourceRecordHash && proof.sourceManifestHash === input.sourceManifestHash,
      409, 'policy_renewal_changed', '续认清单的原批准身份已变化。');
    return true;
  };
  api.assertApprovedDefinition = raw => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision']));
    for (const key of ['projectId', 'runId', 'proposalId']) identifier(input[key]);
    available(); need(typeof ownOptions.getPlanningSync === 'function', 409, 'execution_unavailable', '缺少当前规划同步门禁。');
    const row = lookup(input), snapshot = proposalSnapshot(planningData(ownOptions.getPlanningSync(input.projectId, input.runId), input.projectId, input.runId), row);
    need(HASH.test(input.revision) && row.status === 'approved' && row.revision === input.revision && !!snapshot && !!row.approval
      && JSON.parse(row.approval).revision === row.revision, 409, 'approval_required', '须先认可当前规划的同版本联合验收定义。');
    need(!snapshot.policyRenewal, 409, 'policy_renewal_repair_required', '规则续认只授权保留原候选的修复。');
    const checked = inspect(JSON.parse(row.proposal), snapshot);
    assertDependencyExecutionDefinition(snapshot, checked.definition);
    need(checked.manifestHash === row.manifest_hash && checked.revision === row.revision, 409, 'stale_revision', '当前验收定义或规则已变化。');
    return structuredClone(snapshot.binding);
  };
  // An explicit persistent job owns this approval independently of an API
  // callback. API shutdown never aborts or rewrites these durable rows.
  api.workerExecution = (raw, options) => {
    const { historical = false } = options === undefined ? {} : fields(options, [], ['historical']);
    need(typeof historical === 'boolean', 400, 'invalid_input', '持久作业读取方式无效。');
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision', 'jobId', 'executionId']));
    for (const key of ['projectId', 'runId', 'proposalId', 'jobId', 'executionId']) identifier(input[key]);
    available(); need(typeof ownOptions.getPlanningSync === 'function', 409, 'execution_unavailable', '缺少持久作业的当前规划门禁。');
    const readCurrent = () => {
      const value = ownOptions.getPlanningSync(input.projectId, input.runId);
      need(!value?.then, 500, 'invalid_config', '持久作业门禁必须同步核对当前规划。');
      return planningData(value, input.projectId, input.runId);
    };
    const currentSnapshot = (current, row) => (historical ? retainedWorkerSnapshot(current, row) : null) ?? proposalSnapshot(current, row);
    const row = lookup(input), snapshot = currentSnapshot(readCurrent(), row), existing = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
    need(HASH.test(input.revision) && row.status === 'approved' && row.revision === input.revision && !!snapshot && !!row.approval,
      409, 'approval_required', '持久作业必须使用当前确认的同版本联合验收定义。');
    const approvalHash = digest(row.approval), inspected = inspect(JSON.parse(row.proposal), snapshot);
    assertDependencyExecutionDefinition(snapshot, inspected.definition);
    need(inspected.revision === row.revision && (snapshot.retainedManifest || inspected.manifestHash === row.manifest_hash),
      409, 'stale_revision', '持久作业定义或执行规则已变化。');
    const completedFreeze = (live, durable) => {
      const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(live.id);
      return durable?.phase === 'completed' && live.active === 0 && frozen?.context_key === snapshot.key
        && frozen.revision === live.revision && frozen.manifest_hash === live.manifest_hash;
    };
    if (historical) need(completedFreeze(row, existing), 409, 'worker_authorization_changed', '历史验收需要已有且完成的持久作业和冻结记录。');
    if (existing) need(existing.execution_id === input.executionId && existing.proposal_id === row.id && existing.context_key === snapshot.key
      && existing.revision === row.revision && existing.manifest_hash === row.manifest_hash && existing.approval_hash === approvalHash && ['active', 'completed'].includes(existing.phase),
    409, 'worker_authorization_changed', '原持久作业的审批身份已变化，不能重新派发。');
    else {
      admission(input.projectId); need(!active(input.projectId) && ![...operations].some(op => op.projectId === input.projectId && op.name !== 'list'), 409, 'project_busy', '项目已有审批或执行活动。');
      transaction(() => {
        need(!active(input.projectId), 409, 'project_busy', '项目已有持久作业。');
        db.prepare('INSERT OR IGNORE INTO execution_freezes VALUES(?,?,?,?,?)').run(row.id, row.context_key, row.revision, row.manifest_hash, new Date().toISOString());
        db.prepare("INSERT INTO worker_executions VALUES(?,?,?,?,?,?,?,'active',?)").run(input.jobId, input.executionId, row.id, snapshot.key, row.revision, row.manifest_hash, approvalHash, new Date().toISOString());
        db.prepare('UPDATE proposals SET active=1,owner=? WHERE id=?').run(`worker:${input.jobId}`, row.id);
      });
    }
    const compileInput = { proposal: inspected.definition, requirements: snapshot.context.requirements.map(item => item.id), binding: snapshot.context.binding, tasks: snapshot.context.task.tasks };
    let manifest;
    if (snapshot.retainedManifest) {
      try { manifest = restoreFrozenWorkerManifest(compileInput, snapshot.retainedManifest); }
      catch { fail(409, 'stale_revision', '封存 Worker 清单与重新核对的检查不一致。'); }
    } else {
      const grantControl = historical ? createVerificationControl() : control;
      const approval = (!historical && handles.get(row.id)) || grantControl.approve({ ...compileInput, feedback: JSON.parse(row.approval).feedback });
      if (!historical) handles.set(row.id, approval);
      manifest = compileManifest({ ...compileInput, approval }); grantControl.beginCoding(approval);
    }
    const assertCurrent = () => {
      available(); const live = lookup(input), durable = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
      need(durable && durable.execution_id === input.executionId && ['active', 'completed'].includes(durable.phase) && live.status === 'approved'
        && (!historical || completedFreeze(live, durable) && durable.proposal_id === live.id && durable.context_key === snapshot.key
          && durable.revision === live.revision && durable.manifest_hash === live.manifest_hash && durable.approval_hash === approvalHash)
        && live.revision === input.revision && live.manifest_hash === manifest.manifestHash && currentSnapshot(readCurrent(), live)?.key === snapshot.key && digest(live.approval ?? '') === approvalHash,
      409, 'worker_authorization_changed', '原持久作业的当前规划或批准已失效。');
      return true;
    };
    assertCurrent(); const grant = Object.freeze({ manifest, task: { ...snapshot.context.task, requirements: structuredClone(snapshot.context.requirements), engineeringContract: snapshot.context.engineeringContract },
      binding: structuredClone(snapshot.binding), assertCurrent, proposalId: row.id, revision: row.revision, jobId: input.jobId, executionId: input.executionId });
    if (!historical) workerGrants.set(grant, input);
    return grant;
  };
  api.completeWorkerExecution = async (grant, args) => {
    const input = workerGrants.get(grant); need(input, 409, 'worker_authorization_required', '缺少本服务持久作业能力。'); grant.assertCurrent();
    const { assertVerifiedWorkerResult } = await import('./planned-worker-seals.mjs');
    const body = assertVerifiedWorkerResult(args?.permit, { ...args, manifest: grant.manifest, jobId: input.jobId });
    grant.assertCurrent(); need(body.executionId === input.executionId, 409, 'worker_authorization_changed', 'Worker终态不属于本次持久作业。');
    transaction(() => {
      grant.assertCurrent(); db.prepare("UPDATE worker_executions SET phase='completed' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(input.proposalId, `worker:${input.jobId}`);
    });
  };
  api.stopWorkerExecution = async (grant, args) => {
    const input = workerGrants.get(grant); need(input, 409, 'worker_authorization_required', '缺少本服务持久作业能力。'); grant.assertCurrent();
    const { assertVerifiedWorkerOutcome } = await import('./planned-worker-seals.mjs');
    const body = assertVerifiedWorkerOutcome(args?.permit, { ...args, manifest: grant.manifest, jobId: input.jobId });
    grant.assertCurrent(); need(body.executionId === input.executionId, 409, 'worker_authorization_changed', '停止证明不属于本次持久作业。');
    transaction(() => {
      grant.assertCurrent(); db.prepare("UPDATE worker_executions SET phase='completed' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(input.proposalId, `worker:${input.jobId}`);
    });
  };
  api.cancelRetiredWorkerExecution = async (raw, args) => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision', 'jobId', 'executionId']));
    for (const key of ['projectId', 'runId', 'proposalId', 'jobId', 'executionId']) identifier(input[key]);
    available(); const { assertVerifiedRetiredWorkerCancellation } = await import('./planned-worker-seals.mjs');
    const { body } = assertVerifiedRetiredWorkerCancellation(args?.permit, { store: args?.store, jobId: input.jobId });
    need(['projectId', 'runId', 'proposalId', 'revision', 'jobId', 'executionId'].every(key => input[key] === body[key]), 409, 'worker_authorization_changed', '退休费用许可不属于原持久作业。');
    transaction(() => {
      available(); const row = lookup(input), durable = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
      need(durable && ['active', 'cancelled'].includes(durable.phase) && durable.execution_id === input.executionId && durable.proposal_id === input.proposalId
        && durable.revision === input.revision && durable.manifest_hash === body.manifestHash, 409, 'worker_authorization_changed', '原作业身份或历史费用归属已变化。');
      db.prepare("UPDATE worker_executions SET phase='cancelled' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, `worker:${input.jobId}`);
    });
  };
  api.completeInterruptedWorkerExecution = async (grant, { store }) => {
    const input = workerGrants.get(grant);
    need(input, 409, 'worker_authorization_required', '缺少本服务持久作业能力。');
    const { assertPlannedWorkerStore } = await import('./planned-worker-store.mjs');
    assertPlannedWorkerStore(store);
    const proof = store.interruptedOutcome(input.jobId)?.body;
    need(proof?.executionId === input.executionId && proof.manifestHash === grant.manifest.manifestHash, 409, 'worker_authorization_changed', '本机中断核对记录与冻结清单不符。');
    transaction(() => {
      grant.assertCurrent();
      const row = lookup(input), durable = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
      const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(input.proposalId);
      need(durable.proposal_id === row.id && durable.revision === input.revision && durable.manifest_hash === proof.manifestHash
        && durable.context_key === row.context_key && durable.approval_hash === digest(row.approval) && frozen?.context_key === row.context_key
        && frozen.revision === row.revision && frozen.manifest_hash === proof.manifestHash
        && (durable.phase === 'completed' && row.active === 0 || durable.phase === 'active' && row.active === 1 && row.owner === `worker:${input.jobId}`),
      409, 'worker_authorization_changed', '本机中断核对缺少原冻结与活动归属。');
      db.prepare("UPDATE worker_executions SET phase='completed' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, `worker:${input.jobId}`);
    });
  };
  api.cancelUnclaimedWorkerExecution = async (raw, { store } = {}) => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision', 'jobId', 'executionId']));
    for (const key of ['projectId', 'runId', 'proposalId', 'jobId', 'executionId']) identifier(input[key]);
    available(); const { assertPlannedWorkerStore } = await import('./planned-worker-store.mjs');
    assertPlannedWorkerStore(store);
    const proof = store.unclaimedRevocation(input.jobId)?.body, job = store.get(input.jobId), authorization = job?.authorization?.body;
    const message = '缺少本次 Worker 未认领证明，原验收占用继续保留。';
    need(proof?.purpose === 'taskflow/unclaimed-worker-revocation/v1' && proof.version === 1 && proof.generation === 1
      && proof.jobId === input.jobId && proof.executionId === input.executionId && proof.grantHash === job?.grant_hash
      && proof.settlement?.actualCalls === 0 && authorization?.rootIdentity === store.identity
      && ['jobId', 'executionId', 'proposalId', 'revision'].every(key => input[key] === authorization[key])
      && ['projectId', 'runId'].every(key => input[key] === authorization.binding?.[key]),
    409, 'worker_authorization_changed', message);
    return transaction(() => {
      available();
      const row = lookup(input), durable = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
      const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(input.proposalId);
      const snapshot = JSON.parse(row.snapshot);
      need(durable && frozen && row.status === 'approved' && row.approval && row.revision === input.revision
        && durable.execution_id === input.executionId && durable.proposal_id === row.id && durable.revision === row.revision
        && durable.approval_hash === digest(row.approval) && durable.context_key === row.context_key && frozen.context_key === row.context_key
        && authorization.contextHash === snapshot.binding.contextHash && authorization.engineeringHash === snapshot.binding.engineeringHash
        && ['projectId', 'runId', 'specRevision', 'planRevision', 'sourceRevision', 'sourceGeneration'].every(key => authorization.binding?.[key] === snapshot.binding[key])
        && authorization.definition?.manifestHash === row.manifest_hash && durable.manifest_hash === row.manifest_hash
        && frozen.manifest_hash === row.manifest_hash && frozen.revision === row.revision,
      409, 'worker_authorization_changed', message);
      if (durable.phase === 'cancelled') return false;
      need(durable.phase === 'active' && row.active === 1 && row.owner === `worker:${input.jobId}`, 409, 'worker_authorization_changed', message);
      db.prepare("UPDATE worker_executions SET phase='cancelled' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, `worker:${input.jobId}`);
      return true;
    });
  };
  api.cancelReservedWorkerExecution = async (raw, { store, assertReserved } = {}) => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision', 'jobId', 'executionId']));
    for (const key of ['projectId', 'runId', 'proposalId', 'jobId', 'executionId']) identifier(input[key]);
    available();
    const { assertPlannedWorkerStore } = await import('./planned-worker-store.mjs');
    assertPlannedWorkerStore(store);
    return transaction(() => {
      available();
      const message = 'Worker 派发尚未证明未开始，原验收占用继续保留。';
      // Only the trusted launcher can fence the outbox before dispatch. An
      // empty Worker store alone cannot prove that a reservation is safe.
      need(typeof assertReserved === 'function' && assertReserved() === true && store.get(input.jobId) === null,
        409, 'worker_authorization_changed', message);
      const row = lookup(input), durable = db.prepare('SELECT * FROM worker_executions WHERE job_id=?').get(input.jobId);
      const frozen = db.prepare('SELECT * FROM execution_freezes WHERE proposal_id=?').get(row.id);
      need(durable && frozen && row.status === 'approved' && row.approval && row.revision === input.revision
        && durable.execution_id === input.executionId && durable.proposal_id === row.id && durable.revision === row.revision
        && durable.context_key === row.context_key && frozen.context_key === row.context_key && frozen.revision === row.revision
        && durable.manifest_hash === row.manifest_hash && frozen.manifest_hash === row.manifest_hash && durable.approval_hash === digest(row.approval),
      409, 'worker_authorization_changed', message);
      if (durable.phase === 'cancelled') return false;
      need(durable.phase === 'active' && row.active === 1 && row.owner === `worker:${input.jobId}`,
        409, 'worker_authorization_changed', message);
      db.prepare("UPDATE worker_executions SET phase='cancelled' WHERE job_id=?").run(input.jobId);
      db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, `worker:${input.jobId}`);
      return true;
    });
  };
  api.withApprovedExecution = async (raw, work) => {
    const input = copyData(fields(raw, ['projectId', 'runId', 'proposalId', 'revision']));
    for (const key of ['projectId', 'runId', 'proposalId']) identifier(input[key]);
    need(typeof work === 'function' && typeof ownOptions.getPlanningSync === 'function', 409, 'execution_unavailable', '缺少可信同步规划与执行入口。');
    const generation = generations.get(input.projectId) ?? 0;
    admission(input.projectId, generation);
    need(!active(input.projectId) && ![...operations].some(op => op.projectId === input.projectId && op.name !== 'list'), 409, 'project_busy', '项目有提案或审阅在途。');
    const readCurrent = () => {
      const value = ownOptions.getPlanningSync(input.projectId, input.runId);
      need(!value || typeof value.then !== 'function', 500, 'invalid_config', '执行规划门禁不能返回Promise。');
      return planningData(value, input.projectId, input.runId);
    };
    const row = lookup(input), snapshot = proposalSnapshot(readCurrent(), row);
    need(HASH.test(input.revision) && row.revision === input.revision && row.status === 'approved' && !!snapshot, 409, 'approval_required', '必须使用当前规划认可的同版本测试定义。');
    const inspected = inspect(JSON.parse(row.proposal), snapshot);
    assertDependencyExecutionDefinition(snapshot, inspected.definition);
    need(inspected.manifestHash === row.manifest_hash && inspected.revision === row.revision, 409, 'stale_revision', '保存的验收定义或规则已变化。');
    const compileInput = { proposal: inspected.definition, requirements: snapshot.context.requirements.map(item => item.id), binding: snapshot.context.binding, tasks: snapshot.context.task.tasks };
    const approval = handles.get(row.id) ?? control.approve({ ...compileInput, feedback: JSON.parse(row.approval).feedback });
    handles.set(row.id, approval);
    const manifest = compileManifest({ ...compileInput, approval });
    need(manifest.browser, 409, 'browser_required', '研发执行前须认可联合HTTP与浏览器测试定义。');
    const controller = new AbortController(), state = { alive: true, controller, done: null };
    const assertCurrent = () => {
      available(); need(state.alive && !controller.signal.aborted, 409, 'execution_stopped', '执行许可已停止。'); admission(input.projectId, generation);
      const live = lookup(input);
      need(live.status === 'approved' && live.active === 1 && live.revision === input.revision && proposalSnapshot(readCurrent(), live)?.key === snapshot.key, 409, 'stale_revision', '当前规划或验收许可已变化。');
      return true;
    };
    transaction(() => {
      admission(input.projectId, generation); need(!active(input.projectId), 409, 'project_busy', '同项目已有在途执行。');
      db.prepare('INSERT OR IGNORE INTO execution_freezes VALUES(?,?,?,?,?)').run(row.id, row.context_key, row.revision, row.manifest_hash, new Date().toISOString());
      db.prepare('UPDATE proposals SET active=1,owner=? WHERE id=?').run(owner, row.id);
    });
    try { control.beginCoding(approval); }
    catch (error) { db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, owner); throw error; }
    executions.set(row.id, state);
    state.done = (async () => {
      let completed = false;
      try {
        assertCurrent();
        const result = await work({ manifest, task: { ...snapshot.context.task, requirements: structuredClone(snapshot.context.requirements), engineeringContract: snapshot.context.engineeringContract }, binding: structuredClone(snapshot.binding),
          signal: controller.signal, assertCurrent, proposalId: row.id, revision: row.revision });
        completed = result?.terminationConfirmed === true && result.status !== 'reconciliation_required';
        if (completed && result.status === 'accepted') assertCurrent();
        return result;
      } finally {
        state.alive = false;
        if (owns()) {
          if (completed) db.prepare('UPDATE proposals SET active=0 WHERE id=? AND owner=?').run(row.id, owner);
          else { revoke(row); db.prepare("UPDATE proposals SET status='reconciliation_required',active=1,error='execution_unconfirmed' WHERE id=? AND owner=?").run(row.id, owner); }
        }
        executions.delete(row.id);
      }
    })();
    return state.done;
  };
  api.shutdown = () => shutdownPromise ??= (async () => {
    if (closed) return; closing = true; for (const op of operations) op.controller.abort(); for (const state of states.values()) state.controller.abort(); for (const state of executions.values()) state.controller.abort();
    await boundedSettle([...executions.values()].map(state => state.done));
    for (const [id, state] of executions) { state.alive = false; db.prepare("UPDATE proposals SET status='reconciliation_required',active=1,error='execution_unconfirmed' WHERE id=? AND owner=?").run(id, owner); }
    await Promise.allSettled([...states.values()].map(s => s.done)); await Promise.allSettled([...operations].map(op => op.done)); await Promise.allSettled([...barriers.values()]);
    if (owns()) db.prepare('UPDATE owner SET token=NULL,pid=NULL WHERE token=?').run(owner); db.close(); closed = true;
  })();
  return Object.freeze(api);
}
