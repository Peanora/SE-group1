import {analyzeRevisionImpact} from '../experience/impact-analysis.mjs';
import {includeSource} from '../../runtime/git-snapshot.mjs';
import {lstatSync} from 'node:fs';
import path from 'node:path';
import {sanitizeRepositoryPath} from '../planning.mjs';
import {normalizeCapability} from './delegation.mjs';
import {isProtectedOrSensitivePath} from './scope-amendment.mjs';
import {isUnityProfile} from './unity-write-scope.mjs';

const key=s=>s.replaceAll('\\','/').normalize('NFC').toLowerCase();
const secret=/(?:^|\/)(?:\.ssh|\.aws|\.azure|\.gnupg|\.git-credentials|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519|[^/]+\.(?:pem|key|pfx|p12|jks)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)(?:\/|$)/iu;
const overlaps=(a,b)=>a===b || a.startsWith(b+'/') || b.startsWith(a+'/');
function isUnityRepo(state){
  if(isUnityProfile(state?.repositoryProfile)) return true;
  if(/unity/iu.test(state?.brownfield?.inspection?.techStack || '')) return true;
  return (state?.brownfield?.inspection?.existingPaths || []).some(p=>key(p)==='projectsettings/projectversion.txt');
}
function forbidden({state,run}){
  const mounts=state.onboarding?.manifest?.externalAssets || [];
  const unityRestricted=isUnityRepo(state)?['Assets/ExternalAssets','ProjectSettings','Packages']:[];
  return ['Content/ExternalAssets',...unityRestricted,...mounts.map(m=>m.mount),...state.frozenTestPaths||[],...run.frozenTestPaths||[],
    ...state.independentTestPaths||[],...run.independentTestPaths||[],...state.contractFreeze?.files?.filter?.(p=>typeof p==='string')||[]].filter(Boolean).map(key);
}
function checkFile(root,file){
  if(!root) throw Error('缺少候选工作树');
  let current=root;
  for(const part of file.split('/')){
    current=path.join(current,part);
    const info=lstatSync(current,{throwIfNoEntry:false});
    if(info?.isSymbolicLink()) throw Error('禁止链接路径');
    if(current===path.join(root,file) && info && !info.isFile()) throw Error('禁止目录授权');
  }
}
function scope(ctx,paths,seen){
  if(!Array.isArray(paths)||!paths.length||paths.length>8) throw Error('增量卡需要 1–8 个文件');
  const banned=forbidden(ctx);
  return paths.map(raw=>{
    const file=sanitizeRepositoryPath(raw);
    if(!file || file!==raw || !includeSource(file) || secret.test(file) || /[[\]{}]/u.test(file) || !/[^/]+\.[^/]+$/u.test(file)) throw Error('非法增量文件');
    const normalized=key(file);
    if(isProtectedOrSensitivePath(file).blocked || [...seen,...banned].some(p=>overlaps(normalized,p))) throw Error('增量路径重复或受保护');
    checkFile(ctx.state.brownfield.worktreePath,file);
    seen.add(normalized);
    return file;
  });
}
function label(value){
  if(typeof value!=='string'||!value.trim()) throw Error('增量任务描述无效');
  return value.trim().slice(0,2400);
}
function roster(state){
  return [...state.taskPlan?.tasks||[],...state.directorCards||[],...state.team?.tasks||[]];
}
export function validateFollowUpTasks(ctx,rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>8) throw Error('每批需要 1–8 张增量卡');
  const {state}=ctx, team=roster(state), seen=new Set();
  const owners=new Set([...team.map(t=>t.owner),...state.directorSpecialists||[]]);
  const prefix='W'+((state.followUpWaves?.length||0)+1);
  return rows.map((r,i)=>{
    const id=prefix+'-T'+(i+1),owner=label(r.owner);
    if(Object.hasOwn(r,'id')||team.some(t=>t.id===id)||!owners.has(owner)) throw Error('任务编号或负责人无效');
    const writePaths=scope(ctx,r.writePaths,seen);
    if(team.some(t=>t.fixedOwner && t.owner!==owner && t.writePaths.some(p=>writePaths.some(f=>overlaps(key(p),key(f)))))) throw Error('禁止变更固定负责人');
    if(!Array.isArray(r.acceptance)||!r.acceptance.length||r.acceptance.length>12) throw Error('每卡需要 1–12 条验收条件');
    return {id,owner,exactWrites:true,fixedOwner:false,title:label(r.title),description:label(r.description),acceptance:r.acceptance.map(label),
      capability:normalizeCapability(r.capability),writePaths,suggestedFiles:[...writePaths],dependsOn:[]};
  });
}
export const activeFollowUpWave=state=>state.followUpWaves?.find(w=>['queued','running'].includes(w.status));
export const followUpWritePaths=state=>(state.followUpWaves||[]).flatMap(w=>w.tasks.flatMap(t=>t.writePaths));
export function canAddTasks(ctx,limits=ctx.directedLimits){
  const {state,run,graph}=ctx;
  if(run?.dispatchPolicy!=='supervisor-v1'||graph.failFast||run.enableAutoRework===false||activeFollowUpWave(state)) return false;
  return hasCapacity(state,run,limits);
}
function waveImpact(state,input) {
  const {impactAnalysis,decisions=state.decisions,revisedDecisionIds,revisedTaskIds,revisedSurfaceIds,revisedExperienceIds}=input;
  if (![impactAnalysis,revisedDecisionIds,revisedTaskIds,revisedSurfaceIds,revisedExperienceIds].some(Boolean)) return;
  const manifest=input.manifest || input.evidenceManifest || state.evidenceManifest || state.experienceEvidence?.evidenceManifest;
  const impact=impactAnalysis || analyzeRevisionImpact({decisions,revisedDecisionIds,revisedTaskIds,revisedSurfaceIds,
    revisedExperienceIds,manifest,tasks:roster(state)});
  if (impact.updatedManifest && manifest) {
    if (state.evidenceManifest===manifest) state.evidenceManifest=impact.updatedManifest;
    if (state.experienceEvidence?.evidenceManifest===manifest) {
      state.experienceEvidence={...state.experienceEvidence,evidenceManifest:impact.updatedManifest};
    }
  }
  const {affectedTaskIds,invalidatedEvidenceIds,invalidatedScenarioIds,impactedDecisionIds}=impact;
  return {affectedTaskIds,invalidatedEvidenceIds,invalidatedScenarioIds,impactedDecisionIds};
}

export function queueFollowUpWave(ctx,decision,trigger,options={}){
  const {state}=ctx;
  if(!canAddTasks(ctx)) throw Error('增量派工不可用');
  const tasks=validateFollowUpTasks(ctx,decision.followUpTasks);
  const waves=state.followUpWaves ||= [];
  const wave={id:'W'+(waves.length+1),baseCommit:state.brownfield.headCommitSha,trigger,
    failureKey:decision.failureKey || null,reason:label(decision.reason),tasks,status:'queued'};
  if(!wave.baseCommit) throw Error('缺少增量基线');
  const impact=waveImpact(state,{...decision,...options});
  if (impact) wave.impact=impact;
  waves.push(wave);
  return wave;
}
export function completeFollowUpWave(state,result){
  const wave=activeFollowUpWave(state);
  if(!wave) return;
  if(!result.headCommitSha || result.headCommitSha===wave.baseCommit) throw Error('增量任务未产生新提交');
  wave.resultCommit=result.headCommitSha;
  wave.status='completed';
}

function repeatedFailureLoop(waves = []) {
  const [previous, last] = waves.filter(wave => wave.status === 'completed').slice(-2);
  return last?.failureKey != null && last.failureKey === previous.failureKey;
}

function waveLimits(run, limits) {
  const budget=Math.min(limits?.budgets?.postCoding ?? 8,run.maxAutoReworkRounds ?? 8);
  const maxWaves = Number.isInteger(run?.maxFollowUpWaves) && run.maxFollowUpWaves > 0
    ? run.maxFollowUpWaves : Math.max(8, budget);
  return { budget, maxWaves };
}

function hasCapacity(state,run,limits){
  const { budget, maxWaves } = waveLimits(run, limits);
  return !!state.brownfield?.worktreePath && (state.followUpWaves?.length||0)<maxWaves &&
    (state.directorRounds?.postCoding||0)<budget && !repeatedFailureLoop(state.followUpWaves) && !state.teamAssignment && !state.brownfieldLayerProgress;
}
