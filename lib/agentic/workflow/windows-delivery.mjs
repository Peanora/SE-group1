import { isUnityProfile } from './unity-write-scope.mjs';
import path from 'node:path';
import { windowsFault, buildWindowsPlayer, verifyPlayerReceipt, wantsWindowsPlayer } from '../../runtime/unity-windows.mjs';

function windowsIntent(requirements) {
  if (wantsWindowsPlayer(requirements)) return true;
  if (/(?:无需|不要|不用|禁止|不需要|不要求|不必|do not|without).{0,30}(?:Windows|exe|独立程序)/iu.test(requirements)) return false;
  return /(?:Windows|Win64).{0,40}(?:standalone|\.exe|可运行|独立包)|(?:可运行|runnable).{0,24}\.exe/iu.test(requirements);
}

function repositoryBuild(manifest) {
  return manifest?.deliveryStrategy==='unity_repository_build' || manifest?.runtimeProof?.deliveryStrategy==='unity_repository_build';
}

function managedUnity(profile,bootstrap,proof) {
  return isUnityProfile(profile) || bootstrap || /^unity/iu.test(proof?.runtime);
}

/**
 * @param {{repositoryProfile?:any,manifest?:any,requirements?:string,unityBootstrap?:boolean,platform?:string}} options
 * @returns {'unity_platform_windows'|'unity_editor_only'|'unity_repository_build'|'non_unity'} */
export function resolveUnityDeliveryStrategy({repositoryProfile,manifest,requirements='',unityBootstrap,platform=process.platform}) {
  const proof = manifest?.runtimeProof;
  if (!managedUnity(repositoryProfile,unityBootstrap,proof)) return 'non_unity';
  if (repositoryBuild(manifest)) return 'unity_repository_build';
  if (windowsIntent(requirements)) return platform==='win32' || unityBootstrap ? 'unity_platform_windows' : 'unity_repository_build';
  return /standalone|windows|player/iu.test(proof?.target) ? 'unity_repository_build' : 'unity_editor_only';
}

export function deliveryStrategyFor(ctx) {
  const {state} = ctx;
  return state.deliveryStrategy ??= state.brownfield?.deliveryStrategy ?? resolveUnityDeliveryStrategy({
    repositoryProfile:state.repositoryProfile,manifest:state.onboarding?.manifest || ctx.run?.projectManifest,
    requirements:ctx.requirements,unityBootstrap:state.unityBootstrap,platform:ctx.platform,
  });
}

export function requested(ctx) {
  return deliveryStrategyFor(ctx)==='unity_platform_windows';
}

function reviewNodeEnabled(ctx) {
  const nodes = ctx?.graph?.nodes || ctx?.run?.workflowGraph?.nodes;
  if (!Array.isArray(nodes)) return false;
  const row = nodes.find(node => node?.id === 'review');
  return row ? row.enabled !== false : false;
}

export function shouldDeferWindowsDelivery(ctx) {
  return requested(ctx) && reviewNodeEnabled(ctx);
}

function matchesWindowsReceipt(bf, wp) {
  if (!bf || !bf.requiresWindowsProof) return true;
  const receipt = bf.windowsReceipt;
  return Boolean(receipt && receipt.commitSha === wp.commit && receipt.executionId === wp.executionId);
}

export function isCurrentWindowsPlayer(state, head = null, { requireReceipt = false } = {}) {
  const wp = state && state.windowsPlayer;
  const bf = state && state.brownfield;
  const targetHead = head || (bf && bf.headCommitSha);
  const execId = bf && bf.testResult ? bf.testResult.executionId : undefined;
  if (!wp || !targetHead || wp.commit !== targetHead || wp.executionId !== execId) return false;
  return requireReceipt ? matchesWindowsReceipt(bf, wp) : true;
}

function parent(ctx) {
  return path.join(ctx.store.directory,'unity-deliveries');
}

export function deliveryAppendix(ctx,summary) {
  if (!requested(ctx)) return '';
  const proof=ctx.state.windowsPlayer;
  summary.windowsPlayer=proof;
  return '\n## Windows x64\n\n运行包 `'+path.join(proof.dir,'Windows.zip')+'`\n\nSHA256 `'+proof.archiveSha256+'`\n\n已验证程序启动和窗口渲染。完整交互需另行验收。\n';
}

export async function verifyDelivery(ctx) {
  if (!requested(ctx)) return '';
  const { windowsPlayer:proof, brownfield }=ctx.state;
  if (proof && proof.commit!==brownfield.headCommitSha) throw Object.assign(Error('Windows 提交不匹配'),{code:'candidate_commit_mismatch',faultOwner:'evidence'});
  if (proof && proof.executionId!==brownfield.testResult?.executionId) throw windowsFault(Error('Windows executionId mismatch'),'receipt_binding_mismatch');
  await verifyPlayerReceipt(parent(ctx),brownfield.headCommitSha,proof);
  if (brownfield.requiresWindowsProof) {
    brownfield.windowsReceipt = {commitSha:proof.commit,buildOk:true,bootOk:true,
      windowShotPath:path.join(proof.dir,'first-frame.png'),pid:proof.pid,
      launchId:path.basename(proof.dir),executionId:proof.executionId};
  }
  const changes=(proof.settingsChanges || []).map(change=>change.file);
  return 'Windows x64 同版构建与启动已验证，提交 '+proof.commit+
    '，Unity '+proof.version+'，EXE SHA256 '+proof.exeSha256+'，ZIP SHA256 '+proof.archiveSha256+
    '，应用窗口非空画面 SHA256 '+proof.frameSha256+'。仅证明启动和渲染，未验证独立程序完整交互。'+
    (changes.length?'构建副本中发生变化的设置文件为 '+changes.join('、')+'。':'');
}

export async function prepareDelivery(ctx,build=buildWindowsPlayer,{nodeId='api_test'}={}) {
  if (!requested(ctx)) return '';
  delete ctx.state.windowsFault;
  try { return await prepareWindows(ctx,build,nodeId); }
  catch(error) {
    const fault=windowsFault(error);
    ctx.state.windowsFault={code:fault.code,faultOwner:fault.faultOwner,message:fault.message};
    throw fault;
  }
}

async function prepareWindows(ctx,build,nodeId='api_test') {
  const {state,ac,tracer}=ctx;
  const {headCommitSha:commit,worktreePath:repoPath}=state.brownfield;
  await ctx.unityHotRunner?.dispose();
  const executionId = state.brownfield.testResult?.executionId;
  let summary;
  if(state.windowsPlayer?.commit===commit && state.windowsPlayer.executionId===executionId) {
    summary=await verifyDelivery(ctx).catch(()=>'');
  }
  if(!summary) {
    state.windowsPlayer=null;
    const proof=await build({repoPath,commit,executionId,parent:parent(ctx),signal:ac.signal,
      onProgress:msg=>tracer.log(nodeId,'info','windows_player',msg)});
    state.windowsPlayer=proof;
    summary=await verifyDelivery(ctx);
  }
  tracer.registerArtifact({nodeId,stageId:'export',name:'windows-player.json',
    kind:'json',title:'Windows 运行包与启动证据',content:JSON.stringify(state.windowsPlayer,null,2)});
  return summary+' 运行包位于 '+path.join(state.windowsPlayer.dir,'Windows.zip');
}
