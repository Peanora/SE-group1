import { unitySeedOptions, seedUnityLibrary, saveUnityLibrarySeed } from './unity-library-cache.mjs';
import { localUnityId } from './unity-bootstrap.mjs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { access, lstat, realpath, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { minimalEnv } from './managed-process.mjs';
import { includeSource, readGitSnapshot } from './git-snapshot.mjs';
import { readProjectManifest } from './project-manifest.mjs';
import {
  resolveEffectiveExternalAssets,
  syncExternalAssetJunctions,
  unlinkNestedJunctions,
} from './external-asset-pool.mjs';

const exec = promisify(execFile);
const statusTools = new Set(['editor.status','console.status','script.recompile_status']);
export function editorEnvironment() {
  const env = minimalEnv();
  for (const key of ['USERPROFILE','APPDATA','USERNAME','USERDOMAIN','ProgramFiles','ProgramFiles(x86)','ProgramData','CommonProgramFiles','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','HOMEDRIVE','HOMEPATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Only the configured local Unity CLI and read-only status probes may be
// rebound. Never repoint a remote host, an arbitrary command or another project.
export function supportsUnitySession(server, verifiers, repo) {
  if (!['unity-mcp',localUnityId].includes(server?.id) || server.enabled === false || server.transport !== 'stdio') return false;
  if (!path.isAbsolute(server.command || '') || !/^unity(?:\.exe)?$/iu.test(path.basename(server.command))) return false;
  if (!verifiers?.length || verifiers[0].tool !== 'editor.status' ||
      !verifiers.every(v=>v.serverId===server.id && statusTools.has(v.tool))) return false;
  return compatibleArgs(server,repo);
}

function compatibleArgs(server,repo) {
  const args = (server.args || []).filter(arg=>arg!=='--no-banner');
  if (args[0] !== 'mcp') return false;
  if (args.length === 1) return true;
  return args.length === 3 && args[1] === '--project-path' && path.isAbsolute(args[2]) && !path.relative(repo,args[2]);
}

function defaultUnityEditorPath(version) {
  if (process.platform === 'darwin') {
    return path.join('/Applications/Unity/Hub/Editor', version, 'Unity.app', 'Contents', 'MacOS', 'Unity');
  }
  if (process.platform === 'linux') {
    return path.join(os.homedir(), 'Unity', 'Hub', 'Editor', version, 'Editor', 'Unity');
  }
  return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor', version, 'Editor', 'Unity.exe');
}

export async function editorForProject(root) {
  const file = await readFile(path.join(root,'ProjectSettings','ProjectVersion.txt'),'utf8');
  const version = /^m_EditorVersion:\s*([\d.]+[abfp]\d+)\s*$/mu.exec(file)?.[1];
  if (!version) throw Error('无法确认 Unity 版本。');
  const exe = process.env.UNITY_EDITOR_PATH || defaultUnityEditorPath(version);
  if (!path.isAbsolute(exe)) throw Error('Unity 编辑器路径必须为绝对路径。');
  await access(exe);
  return {exe,version};
}

function cli(server, workspace, command, signal) {
  return exec(server.command,['command','--project-path',workspace,'--timeout','5','--json',command],
    {windowsHide:true,signal,timeout:10000,env:editorEnvironment()})
    .then(({stdout})=>JSON.parse(stdout).data?.result);
}

async function awaitReady(session) {
  const { child, server, workspace, signal, version } = session;
  const deadline = Date.now()+600_000;
  let last = '';
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode) throw Error('候选 Unity 提前退出。');
    const status = await cli(server,workspace,'editor.status',signal).catch(err=>{last=err.message;return null;});
    if (status?.status==='ready' && !status.compiling && !status.domainReloadInProgress) {
      if (status.unityVersion !== version || !status.projectPath || path.relative(workspace,status.projectPath)) {
        throw Error('Unity 工程路径或版本与候选不符。');
      }
      return;
    }
    await sleep(2000,undefined,{signal});
  }
  throw Error('候选 Unity 启动超时。'+last.slice(0,250));
}

async function stopSession(session) {
  const {child,server,workspace} = session;
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  const closed = once(child,'exit');
  if (session.ready) await cli(server,workspace,'editor.quit').catch(()=>{});
  if (session.ready) await Promise.race([closed,sleep(20000,undefined,{ref:false})]);
  if (child.exitCode === null && !child.signalCode) child.kill();
  await closed;
}

export async function materialize(repoPath,commit,workspace,signal) {
  const files = await readGitSnapshot({repoPath,commit,signal,include:file=>
    /^(?:Assets|Packages|ProjectSettings)\//u.test(file) && includeSource(file)});
  if (!files.has('Packages/manifest.json') || !files.has('ProjectSettings/ProjectVersion.txt')) throw Error('Unity 候选快照不完整。');
  for (const [file,bytes] of files) {
    signal.throwIfAborted();
    const dest = path.join(workspace,file);
    await mkdir(path.dirname(dest),{recursive:true});
    await writeFile(dest,bytes,{flag:'wx'});
  }
  return files;
}

const yamlHeader=Buffer.from('%YAML');
const assetExtension=/\.(?:mat|prefab|unity|asset|controller|overrideController|anim|mask|playable|physicMaterial|physicsMaterial2D|renderTexture|lighting|mixer|terrainlayer|guiskin|flare|fontsettings|cubemap|signal|spriteatlasv2?)$/iu;
const packageLockFile='Packages/packages-lock.json';
const packageManifestFile='Packages/manifest.json';

export function isUnityYamlAsset(file) {
  return file.startsWith('Assets/') && assetExtension.test(file);
}

function validPackageLockJson(imported) {
  if(!isUtf8(imported) || imported.includes(0)) return false;
  try {
    const parsed=JSON.parse(imported.toString('utf8'));
    return Boolean(parsed && typeof parsed==='object' && !Array.isArray(parsed)
      && parsed.dependencies && typeof parsed.dependencies==='object' && !Array.isArray(parsed.dependencies));
  } catch {
    return false;
  }
}

async function assertValidImportedRewrite(workspace,file,files,imported,isLock) {
  if(isLock) {
    const manifestBytes=files.get(packageManifestFile);
    if(!manifestBytes || !manifestBytes.equals(await readFile(path.join(workspace,packageManifestFile)))) {
      throw Error('Unity 验收期间文件已变化，证据无效。'+packageManifestFile);
    }
    if(!validPackageLockJson(imported)) throw Error('Unity 导入包锁格式无效 '+file);
    return;
  }
  if(!imported.subarray(0,5).equals(yamlHeader) || !isUtf8(imported) || imported.includes(0)) {
    throw Error('Unity 导入资源格式无效 '+file);
  }
}

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

export async function reconcileImportedAssets(workspace,files) {
  const checkedFiles=new Map(files);
  const normalizedAssets=[];
  for(const [file,bytes] of files) {
    const isYaml=isUnityYamlAsset(file) && bytes.subarray(0,5).equals(yamlHeader);
    const isLock=file===packageLockFile;
    if(!isYaml && !isLock) continue;
    const target=path.join(workspace,file);
    if(!(await lstat(target)).isFile() || path.relative(target,await realpath(target))) {
      throw Error('Unity 资源路径已变化 '+file);
    }
    const imported=await readFile(target);
    if(bytes.equals(imported)) continue;
    await assertValidImportedRewrite(workspace,file,files,imported,isLock);
    normalizedAssets.push({file,before:digest(bytes),after:digest(imported)});
    checkedFiles.set(file,imported);
  }
  return {checkedFiles,normalizedAssets};
}

export async function verifySnapshot(workspace,files) {
  for (const [file,bytes] of files) {
    if (!bytes.equals(await readFile(path.join(workspace,file)))) throw Error('Unity 验收期间文件已变化，证据无效。'+file);
  }
}

export function pipelineHandshakeFailed(result) {
  const first = result?.results?.[0];
  return !result?.ok && first?.tool === 'editor.status' && !first.ok &&
    /Invalid response format from Pipeline server/iu.test(first.summary);
}

async function verifySession(session,files,verify,log) {
  const {server,workspace,signal} = session;
  const bound = {...server,args:['mcp','--project-path',workspace,'--no-banner']};
  await verifySnapshot(workspace,files);
  const first = await verify(workspace,bound);
  if (!pipelineHandshakeFailed(first)) return first;
  log?.('Unity Pipeline 首次握手回执无效，重新核对编辑器与候选后复验全部状态。');
  await sleep(3000,undefined,{signal});
  await awaitReady(session);
  await verifySnapshot(workspace,files);
  return {...await verify(workspace,bound),initialHandshake:first.results[0].summary};
}

export async function mountCandidateExternalAssets(repoPath, workspace) {
  const manifest = await readProjectManifest(repoPath).catch(() => null);
  const mounts = await resolveEffectiveExternalAssets({ manifest });
  if (!mounts.length) return null;
  const links = await syncExternalAssetJunctions(repoPath, workspace, mounts);
  await links.remount();
  return links;
}

export async function cleanupCandidateWorkspace(workspace, links) {
  await links?.cleanup?.().catch(() => {});
  await unlinkNestedJunctions(workspace).catch(() => {});
  await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
}

function candidateWorkspaceRoot() {
  const tmp = os.tmpdir();
  return process.platform === 'win32' && tmp.length > 76 && path.isAbsolute(process.env.LOCALAPPDATA || '')
    ? process.env.LOCALAPPDATA : tmp;
}

// The editor can rewrite tracked project and IDE settings on import or quit.
// Run it in a fresh, commit-bound checkout, separately from the Git worktree.
export async function withUnityCandidate({server,repoPath,commit,signal,verify,log,cacheRoot=undefined}) {
  const workspace = await mkdtemp(path.join(candidateWorkspaceRoot(), 'tf-u-'));
  const session = {server,workspace,signal};
  let seed,clean=false;
  let links = null;
  try {
    if (process.platform==='win32' && workspace.length>89) throw Error('Unity 验收路径过长。');
    const files = await materialize(repoPath,commit,workspace,signal);
    links = await mountCandidateExternalAssets(repoPath, workspace);
    const {exe,version} = await editorForProject(workspace);
    session.version = version;
    seed = await unitySeedOptions(workspace,repoPath,cacheRoot);
    const libraryCacheHit=seed ? await seedUnityLibrary(seed).catch(()=>false) : false;
    signal.throwIfAborted();
    log?.('正在隔离启动 Unity '+version+'，绑定提交 '+commit.slice(0,10));
    const child = spawn(exe,['-batchmode','-nographics','-projectPath',workspace,'-logFile',path.join(workspace,'editor.log')],
      {cwd:os.tmpdir(),stdio:'ignore',windowsHide:true,env:editorEnvironment()});
    session.child = child;
    await once(child,'spawn');
    await awaitReady(session);
    session.ready = true;
    const {checkedFiles,normalizedAssets}=await reconcileImportedAssets(workspace,files);
    const result = await verifySession(session,checkedFiles,verify,log);
    signal.throwIfAborted();
    await verifySnapshot(workspace,checkedFiles);
    clean = result.ok === true;
    return {...result,libraryCacheHit,...(normalizedAssets.length ? {normalizedAssets} : {}),candidateCommit:commit,editorVersion:version,verifiedFiles:files.size};
  } catch (error) {
    log?.('Unity 验收中断。退出码 '+session.child?.exitCode+'，阶段 '+(session.ready?'检查':'启动'));
    throw error;
  } finally {
    await stopSession(session);
    if (clean && seed) await saveUnityLibrarySeed(seed).catch(()=>false);
    await cleanupCandidateWorkspace(workspace, links);
  }
}
