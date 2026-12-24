import unity from '../experience/adapters/unity.mjs';
import { createEvidenceManifest } from '../experience/evidence-manifest.mjs';
import { readGitSnapshot } from '../../runtime/git-snapshot.mjs';
import { inspectUnityExperienceSignals } from './unity-diagnostics.mjs';

const priority = ['failed','needs_attention','unverified','structural_pass'];
const domains = {
  whitebox_primitives_only: /visual|art|environment|视觉|美术/iu,
  raw_debug_hud_without_interactive_ui: /ui|hud|ux|interaction|onboarding|control|界面|引导|交互/iu,
  direct_ui_invoke_bypass: /input|ui|hud|ux|interaction|control|输入|交互/iu,
};

function suite(log,name) {
  const line = log.split(/\r?\n/u).find(s=>s.startsWith('[unity-tests] '+name+' '));
  const counts = line?.match(/total=(\d+) passed=(\d+) failed=(\d+) skipped=(\d+)/u);
  if (!counts) return null;
  return Number(counts[1])>0 && counts[1]===counts[2] && counts[3]==='0' && counts[4]==='0';
}

function hostCheck(host) {
  if (host?.ok === false || host?.failedCount > 0) return false;
  if (!host?.executed || host.passedCount !== host.executed) return null;
  return host.ok;
}

function checks(commit,test,mcp) {
  const bound = commit && test?.commitSha === commit;
  const log = bound ? String(test.stdout || '') : '';
  const host = commit && mcp?.candidateCommit === commit ? mcp : null;
  return {
    repo:bound ? test.ok : null, editMode:suite(log,'EditMode'), playMode:suite(log,'PlayMode'),
    mcp:hostCheck(host),
  };
}

function criterion(c,signals,checksStatus,unverifiedItems) {
  const {id,domain,outcome} = c;
  const missing = (c.verification || []).filter(v=>/render|capture|screenshot|human|manual|playtest|截图|人工|试玩/iu.test(v));
  const evidence = signals.filter(s=>domains[s.code]?.test(domain)).map(s=>s.code);
  let status = checksStatus;
  if (missing.length) {
    unverifiedItems.push({id,verification:missing});
    if (status === 'structural_pass') status = 'unverified';
  }
  if (status === 'unverified' && !missing.length) unverifiedItems.push({id,verification:['structural_checks']});
  if (status !== 'failed' && evidence.length) status = 'needs_attention';
  return {id,domain,outcome,status,evidence:['checks',...evidence]};
}

function provenance(input,results) {
  const {candidateCommit,rawEvidence=[]}=input;
  const windowsPlayer=boundPlayer(input);
  const sources={repo:'static_check',editMode:'unity_editmode_test',playMode:'unity_playmode_test',mcp:'programmatic'};
  const rows=Object.entries(results).filter(([,ok])=>typeof ok==='boolean')
    .map(([id,ok])=>({id,captureSource:sources[id],ok}));
  if (windowsPlayer?.commit===candidateCommit && windowsPlayer?.frameSha256) rows.push(windowsPlayer);
  const entries=unity.normalizeEvidence([...rows,...[rawEvidence].flat()],{candidateCommit});
  const buildHash=windowsPlayer?.commit===candidateCommit ? windowsPlayer?.exeSha256 : input.buildHash;
  const evidenceManifest=createEvidenceManifest({...input,adapterId:'unity',buildHash,entries});
  const evidenceLevel=evidenceManifest.summary.highestLevel;
  const captureSource=entries.find(e=>e.evidenceLevel===evidenceLevel && e.verdict!=='invalidated')?.captureSource || null;
  return {evidenceManifest,evidenceLevel,captureSource};
}

export function buildUnityExperienceEvidence(input) {
  const {candidateCommit,experienceContract,testResult,mcpVerification,files=[],snapshotAvailable=true}=input;
  const signals = inspectUnityExperienceSignals(files,experienceContract);
  const results = checks(candidateCommit,testResult,mcpVerification);
  const values = Object.values(results);
  const status = values.includes(false) ? 'failed' : snapshotAvailable && values.every(v=>v===true) ? 'structural_pass' : 'unverified';
  const unverifiedItems = [];
  const criteria = (experienceContract?.criteria || []).map(c=>criterion(c,signals,status,unverifiedItems));
  const overallStatus = priority.find(p=>criteria.some(c=>c.status===p)) || (signals.length && status !== 'failed' ? 'needs_attention' : status);
  return {candidateCommit,stack:'unity',overallStatus,checks:results,snapshotAvailable,criteria,signals,unverifiedItems,
    ...provenance(input,results)};
}

export function currentExperience(state) {
  const commit = state.brownfield?.headCommitSha;
  return commit && state.experienceEvidence?.candidateCommit === commit ? state.experienceEvidence : null;
}

export async function recordUnityExperience(ctx) {
  const {state,tracer} = ctx;
  if (state.repositoryProfile?.engine !== 'unity') return;
  const {headCommitSha:candidateCommit,worktreePath,testResult} = state.brownfield;
  const signal = ctx.ac.signal;
  const files = [];
  let snapshotAvailable = false;
  try {
    const snapshot = await readGitSnapshot({repoPath:worktreePath,commit:candidateCommit,signal,
      include:p=>/^Assets\/.*\.cs$/iu.test(p) && !/^Assets\/(?:Editor|Plugins|Samples)\//iu.test(p)});
    for (const [path,bytes] of snapshot) files.push({path,content:bytes.toString('utf8')});
    snapshotAvailable = files.length > 0;
  } catch (error) {
    signal.throwIfAborted();
    tracer.log('api_test','warn','experience_snapshot','无法检查 Unity 表现源码 '+error.message);
  }
  const windowsPlayer=verifiedPlayer(state,testResult);
  state.experienceEvidence = buildUnityExperienceEvidence({candidateCommit,files,snapshotAvailable,windowsPlayer,executionId:testResult?.executionId,
    testResult:state.brownfield.ok === false && testResult?.ok ? null : testResult,
    mcpVerification:state.mcpVerification,experienceContract:state.spec?.experienceContract});
  state.evidenceManifest=state.experienceEvidence.evidenceManifest;
  registerEvidence(tracer,'api_test',state.experienceEvidence);
}

function registerEvidence(tracer,nodeId,content) {
  tracer.registerArtifact({nodeId,stageId:nodeId,kind:'json',name:nodeId+'-unity-experience.json',title:'Unity 体验证据',content});
}

export function releaseExperience(state,tracer) {
  if (state.repositoryProfile?.engine !== 'unity') return '';
  const data = currentExperience(state);
  if (!data) return ' Unity 体验未验证，缺少同版证据。';
  registerEvidence(tracer,'release',data);
  const groups = priority.map(status=>[status,data.criteria.filter(c=>c.status===status).map(c=>c.id)]);
  const items = groups.filter(([,ids])=>ids.length).map(([status,ids])=>status+' '+ids.join(',')).join('，');
  const missing = data.unverifiedItems.map(i=>i.id+' '+i.verification.join('/')).join('，');
  const details = [data.overallStatus,items,missing && '待核验 '+missing].filter(Boolean).join('，');
  return ' Unity 结构与体验检查 '+details+'。Windows 首帧仅证明启动渲染，真人试玩需单独验证。';
}

function verifiedPlayer(state,result) {
  if (!state.brownfield.ok || !result?.executionId || state.windowsFault) return null;
  return state.windowsPlayer?.executionId===result.executionId ? state.windowsPlayer : null;
}

function boundPlayer(input) {
  const execution=input.executionId || input.testResult?.executionId;
  if (execution && input.windowsPlayer?.executionId!==execution) return null;
  return input.windowsPlayer;
}
