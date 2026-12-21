import path from 'node:path';
import os from 'node:os';
import { lstat, open, readdir, realpath } from 'node:fs/promises';

// Never follow an output path supplied by the candidate. NUnit and editor logs
// are diagnostic hints only, never proof of a successful test or a release.
function cacheRoot() {
  if (process.env.TASKFLOW_UNITY_CACHE_DIR) return path.resolve(process.env.TASKFLOW_UNITY_CACHE_DIR);
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),'TaskflowUnityVerify')
    : path.join(os.homedir(), '.cache','taskflow-unity-verify');
}

// Flag evidence gaps for independent review without changing acceptance criteria.
export function unityReviewRisks(files) {
  const risks = [];
  for (const file of files) {
    if (!/^Assets\/.+\.cs$/iu.test(file.path)) continue;
    const code = String(file.content || '');
    const warn = hint=>risks.push(file.path+' · '+hint);
    if (/\bShader\.Find\s*\(/u.test(code)) warn('核对独立构建是否保留动态查找的着色器及回退资源。');
    if (/\.onClick\.Invoke\(/u.test(code) && !/QueueStateEvent|ExecuteEvents|PointerEventData/u.test(code)) {
      warn('直接调用按钮回调无法证明桌面输入链有效，请查找指针与键盘实测。');
    }
    for (const method of code.split(/(?=public\s+(?:void|IEnumerator)\s+\w+\s*\()/u)) {
      if (!/Assert\.\w+\([^\n]*(?:\.Stable\b|Rms\b)/iu.test(method)) continue;
      if (/Assert\.(?:Less|That|IsTrue|AreEqual)\w*\([^\n]*(?:Distance|Magnitude|Deviation|Position|Drift|IsFinite)/iu.test(method)) continue;
      warn((/public\s+\w+\s+(\w+)/u.exec(method)?.[1] || '稳定性')+
        ' 需查证绝对偏差。相对改善仍可能伴随大幅漂移，核对两组位置、有限性、首次接触与松绳反例。');
    }
  }
  return risks.slice(0,10).join('\n');
}

export function failureFrames(xml) {
  const messages = [];
  for (const block of xml.split('<test-case ').slice(1)) {
    const tag = block.split('>',1)[0];
    if (!/\bresult="Failed"/u.test(tag)) continue;
    const name = /\bfullname="([^"]+)"/u.exec(tag)?.[1] || 'NUnit';
    const detail = block.split('</test-case>',1)[0].split('<failure>',2)[1]?.split('</failure>',1)[0];
    if (!detail) continue;
    const clean = detail.replace(/<!\[CDATA\[|\]\]>|\r/gu,'').trim();
    const message = clean.split('</message>',1)[0].replace('<message>','').trim();
    const frames = clean.replace(/<\/?stack-trace>/gu,'').replaceAll('\\','/').split('\n').filter(line=>line.includes('Assets/'))
      .map(line=>line.slice(line.lastIndexOf('Assets/'),line.lastIndexOf('Assets/')+200)).slice(0,5);
    messages.push([name.slice(0,160),message.split('\n').slice(0,3).join(' ').slice(0,320),...frames].join('\n'));
    if (messages.length >= 12) break;
  }
  return messages.join('\n').slice(0,4000);
}

async function readReport(file, start, signal) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.mtimeMs < start - 1000) return '';
  const handle = await open(file,'r');
  try {
    const stat = await handle.stat();
    if (stat.ino !== info.ino || stat.dev !== info.dev || !stat.isFile()) return '';
    signal?.throwIfAborted();
    if (file.endsWith('.xml')) return stat.size <= 2_000_000 ? failureFrames(await handle.readFile('utf8')) : '';
    const data = Buffer.alloc(Math.min(64000,stat.size));
    await handle.read(data,0,data.length,stat.size-data.length);
    return data.toString().split('\n').filter(line=>/abort_threads: Failed aborting|error CS\d+|UnityLockfile|DirectoryNotFoundException|Shader .*not found/iu.test(line))
      .slice(-5).map(line=>line.slice(0,300)).join('\n');
  } finally {
    await handle.close();
  }
}

async function matchingLogs(root, folder, pid, startedAt) {
  const dir = path.join(root,folder,'Logs','taskflow-verify');
  if (await realpath(dir).catch(()=>null) !== dir) return [];
  const names = await readdir(dir);
  return names.filter(name=>{
    const match = /^(?:unity-(?:editmode|playmode)|(?:editmode|playmode)-results)-(\d+)-(\d+)\.(?:log|xml)$/iu.exec(name);
    return match && Number(match[2]) === pid && Number(match[1]) >= startedAt && Number(match[1]) <= Date.now();
  }).map(name=>path.join(dir,name));
}

export async function unityDiagnostics(pid, startedAt, root = cacheRoot(), signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  const folders = (await readdir(root,{withFileTypes:true}).catch(()=>[]))
    .filter(entry=>entry.isDirectory() && /^[\w-]{1,32}-[a-f0-9]{8}$/iu.test(entry.name));
  const results = [];
  for (const folder of folders.slice(0,128)) {
    signal?.throwIfAborted();
    const logs = await matchingLogs(root,folder.name,pid,startedAt).catch(()=>[]);
    for (const file of logs.slice(0,4)) results.push(await readReport(file,startedAt,signal).catch(()=> ''));
    if (logs.length) break;
  }
  return results.filter(Boolean).join('\n').slice(0,4800);
}
