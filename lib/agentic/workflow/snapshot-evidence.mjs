import { hash } from '../../runtime/verify-stage-sync.mjs';
import { catalogPath, externalEvidence, referencedEvidencePaths } from './referenced-evidence.mjs';

const critical = /^(?:Packages\/manifest\.json|scripts\/run-unity-tests\.mjs)$|\.asmdef$/iu;

function settings(text) {
  const lines = text.split('\n');
  return lines.flatMap((line,i)=>/^\s*(?:activeInputHandler|productName|companyName|defaultScreenWidth|defaultScreenHeight|m_ActiveColorSpace|colorSpace|bundleVersion|applicationIdentifier):/iu.test(line)
    ? [line.trim(),lines[i-1]?.slice(-100),lines[i+1]?.slice(0,100)] : []).join('\n').slice(0,3000);
}

function scene(text,detail) {
  const objects = [], roots = new Set(), components = new Set();
  const ids=new Set(detail.match(/-?\d+/gu));
  let selected = '';
  for (const block of text.split(/(?=^--- !u!)/mu)) {
    const id = block.match(/^--- !u!\d+ &(-?\d+)/u)?.[1];
    if (!id) continue;
    const kind = block.match(/^\w+(?=:)/mu)?.[0];
    const name = block.match(/^\s*m_Name: *(.{0,160})/mu)?.[1];
    const owner = block.match(/m_GameObject: \{fileID: (-?\d+)/u)?.[1];
    if (kind==='GameObject') objects.push([id,name]);
    if (/m_Father: \{fileID: 0\}/u.test(block)) roots.add(owner);
    if (kind!=='GameObject') components.add([kind,id,owner,block.match(/m_Script: (.*)/u)?.[1]].join(' '));
    if ((name && detail.includes(name)) || ids.has(id)) selected=block;
  }
  const rootNames=objects.filter(([id])=>roots.has(id)).map(([,name])=>name);
  const important=[...components].filter(row=>/Camera|Light|Canvas|MonoBehaviour|Volume|EventSystem/u.test(row));
  return {summary:{GameObjects:objects.length,rootNames:rootNames.slice(0,100),fileIDs:objects.slice(0,100),
    components:[...new Set([...important,...components])].slice(0,100)},selected};
}

export function snapshotExcerpt(path,bytes,{round=0,detail='',limit=8000}={}) {
  const text=bytes.toString('utf8');
  const large=bytes.length>limit;
  const data=large && path.endsWith('.unity') ? scene(text,detail) : {};
  const fields=path==='ProjectSettings/ProjectSettings.asset' ? settings(text) : '';
  const size=Math.max(1,limit-Buffer.byteLength(fields));
  const offset=large ? Math.min(round*size,Math.max(0,bytes.length-size)) : 0;
  const content=large ? [fields,data.selected?.slice(0,3000),bytes.toString('utf8',offset,offset+size)].filter(Boolean).join('\n') : text;
  const evidence={path,content,truncated:large,offset,summary:data.summary};
  return {...evidence,evidenceHash:hash(JSON.stringify([content,data.summary]))};
}

export function catalogReferences(ctx) {
  const mounts=ctx.state.evidenceMounts;
  if (!mounts?.length) return [];
  const tokens=String(ctx.requirements).replaceAll('\\','/').match(/(?:[A-Za-z]:)?[\w@.-]*(?:\/[\p{L}\p{N}@_.-]+)+\.\w+/gu) || [];
  return tokens.filter(p=>catalogPath(p,mounts));
}

function findingDetail(state) {
  return state.designReview?.blockingFindings?.map(f=>f.detail).join(' ') || '';
}

function excerptLimit(path,requested,count) {
  if (critical.test(path)) return 24576;
  return requested.includes(path) ? 8000 : Math.min(8000,Math.floor(30000/count));
}

export async function collectSnapshot(ctx,load) {
  const {targetRepoPath:repoPath,sourceCommit:commit}=ctx.graph;
  const {evidenceMounts,verificationPaths=[],snapshotRounds={}}=ctx.state;
  const requested=ctx.requestedSources || [];
  const catalog=catalogReferences(ctx);
  const paths=[...new Set([...requested,...catalog,...referencedEvidencePaths({extra:verificationPaths})])].slice(0,16);
  if (!paths.length) return '';
  const git=referencedEvidencePaths({extra:paths}).filter(p=>!catalogPath(p,evidenceMounts));
  const snapshot=git.length ? await load({repoPath,commit,signal:ctx.ac.signal,include:p=>git.includes(p),maxFiles:16}) : new Map();
  const files=[];
  for (const path of paths) {
    const {bytes,...origin}=git.includes(path) ? {bytes:snapshot.get(path)} : await externalEvidence(path,evidenceMounts);
    if (!bytes) continue;
    if (bytes.includes(0)) {
      if (origin.sha256) files.push({path,...origin,binary:true,size:bytes.length,evidenceHash:origin.sha256});
      continue;
    }
    const limit=excerptLimit(path,requested,paths.length);
    const detail=findingDetail(ctx.state);
    files.push({...snapshotExcerpt(path,bytes,{round:snapshotRounds[path],detail,limit}),...origin});
  }
  const missing=[...requested,...catalog].filter(p=>!files.some(f=>f.path===p));
  if (missing.length) throw Error(missing.join(', '));
  return JSON.stringify({commit,files,evidenceHash:hash(JSON.stringify(files.map(f=>f.evidenceHash)))});
}
