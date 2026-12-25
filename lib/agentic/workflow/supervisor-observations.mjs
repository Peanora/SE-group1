import { isCurrentWindowsPlayer } from './windows-delivery.mjs';

// Never return paths to host installations, raw logs, or arbitrary adapter objects.
const clean = (s,n=180) => typeof s === 'string' ? s.slice(0,4096)
  .replace(/(?:bearer\s+|(?:token|secret|password|api[-_]?key|authorization|cookie)["']?\s*[:=]\s*|sk-|gh[pousr]_)[^\r\n]*/giu,'[redacted]')
  .replace(/https?:\/\/\S+|[A-Z]:[\\/]\S+|-----BEGIN[\s\S]*/giu,'[redacted]').slice(0,n) : '';
const list = a => Array.isArray(a) ? a.slice(0,8) : [];
const ids = a => list(a).map(x=>clean(x?.id || x?.tool || x?.serverId || x,60)).filter(Boolean);
const metrics = (row,keys) => Object.fromEntries(keys.filter(k=>Number.isFinite(row[k]) || typeof row[k]==='boolean').map(k=>[k,row[k]]));

export function supervisorCapabilities({state}) {
  const p=state.repositoryProfile || {}, m=state.onboarding?.manifest || {}, a=state.externalAssetCatalog || {};
  return {engine:clean(p.engine),productKind:clean(p.productKind),frameworks:ids(p.frameworks),
    mcpTools:ids(m.mcpTools),mcpVerifiers:ids(m.mcpVerifiers),
    assets:assetSummary(a),toolchains:{node:true,unityConfigured:!!state.unityBootstrap,unrealConfigured:!!state.unrealBootstrap}};
}
function assetSummary(a){
  return {count:Number(a.totalAssets ?? a.totalCount ?? a.count) || 0,
    categories:ids(Object.keys(a.categories||{}).filter(k=>a.categories[k]?.length).sort((x,y)=>a.categories[y].length-a.categories[x].length))};
}
function bucket(row,sha,head,project){
  const status=!row?'missing':!sha?'unbound':sha===head?'current':'stale';
  return {status,candidateCommit:clean(sha,64)||null,collectedAt:clean(row?.collectedAt || row?.executedAt,40)||null,
    summary:row ? project(row) : null};
}
function logTail(x){
  const raw=x.stderr || x.stdout;
  if(typeof raw!=='string'||/-----BEGIN .*PRIVATE KEY/iu.test(raw)) return '';
  const tail=raw.slice(-4096);
  return clean(raw.length>4096?tail.split('\n').slice(1).join('\n'):tail,4096).slice(-320);
}
function visual(v){
  return {...metrics(v,['screenshotCount','blankCount']),blockingIssues:list(v.blockingIssues).map(x=>clean(x,80)),
    screenshots:list(v.screenshots).map(x=>metrics(x,['meanLuma','lumaStdDev','clippedWhiteRatio','hyperSatRatio','isBlankOrUniform']))};
}
function review(r){
  return {verdict:clean(r.verdict,20),summary:clean(r.summary,300),blockers:list(r.blockingCodeDefects).map(x=>clean(x.title,80))};
}
function runtimeProofSummary(rp){
  return {status:clean(rp.status,20),ok:rp.ok===true,
    verifiedFlowIds:list(rp.verifiedFlowIds).map(id=>clean(id,40)),
    missingFlowIds:list(rp.missingFlowIds).map(id=>clean(id,40)),
    blockers:list(rp.blockers).map(b=>clean(b,100))};
}
function windowsPlayerSummary(wp){
  return {version:clean(wp.version,40),smoke:clean(wp.smoke,40),
    exeSha256:clean(wp.exeSha256,64),archiveSha256:clean(wp.archiveSha256,64),frameSha256:clean(wp.frameSha256,64)};
}
function windowsPlayerBucket(state, head) {
  const w = state.windowsPlayer;
  const status = !w ? 'missing' : !w.commit ? 'unbound' : isCurrentWindowsPlayer(state, head) ? 'current' : 'stale';
  return {
    status,
    candidateCommit: clean(w?.commit, 64) || null,
    collectedAt: clean(w?.collectedAt || w?.executedAt, 40) || null,
    summary: w ? windowsPlayerSummary(w) : null,
  };
}
export function supervisorArtifacts({state},revision){
  const head=revision?.commit || state.brownfield?.headCommitSha;
  const {mcpVerification:m,visualQa:v,browserProof:b,review:r}=state;
  const t=state.brownfield?.testResult;
  const rp=state.brownfield?.runtimeProof;
  return {
    test:bucket(t,t?.commitSha,head,x=>({...metrics(x,['ok','exitCode','timedOut']),tail:logTail(x)})),
    mcp:bucket(m,m?.candidateCommit,head,x=>({ok:x.ok===true,results:list(x.results).map(y=>({id:clean(y.id,60),ok:y.ok===true,summary:clean(y.summary,100)}))})),
    visual:bucket(v,v?.candidateCommit,head,visual),
    browser:bucket(b,b?.commit,head,x=>metrics(x,['ok','realBrowserExecuted'])),
    runtimeProof:bucket(rp,rp?.binding?.commitSha,head,runtimeProofSummary),
    windowsPlayer:windowsPlayerBucket(state,head),
    review:bucket(r,r?.candidateCommit,head,review)
  };
}
