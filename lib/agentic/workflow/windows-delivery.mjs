import path from 'node:path';
import { buildWindowsPlayer, verifyPlayerReceipt, wantsWindowsPlayer } from '../../runtime/unity-windows.mjs';

export function requested(ctx) {
  return ctx.state.unityBootstrap === true && wantsWindowsPlayer(ctx.requirements);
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

export async function prepareDelivery(ctx,build=buildWindowsPlayer) {
  if (!requested(ctx)) return '';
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
      onProgress:msg=>tracer.log('api_test','info','windows_player',msg)});
    state.windowsPlayer=proof;
    summary=await verifyDelivery(ctx);
  }
  tracer.registerArtifact({nodeId:'api_test',stageId:'export',name:'windows-player.json',
    kind:'json',title:'Windows 运行包与启动证据',content:JSON.stringify(state.windowsPlayer,null,2)});
  return summary+' 运行包位于 '+path.join(state.windowsPlayer.dir,'Windows.zip');
}
