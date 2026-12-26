import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, utimes, writeFile} from 'node:fs/promises';

const hash = data => createHash('sha256').update(data).digest('hex');
// Exclude Library/Bee: Bee/Tundra DAGs embed absolute temp-workspace paths that crash cross-directory compilation.
const allowed = new Set(['Artifacts','ArtifactDB','SourceAssetDB','ShaderCache','PackageCache','BuildPlayerData']);
const transient = /^(?:UnityLockfile|EditorInstance\.json|Temp|TempCache|Logs|obj|.*\.(?:lock|tmp|log))$/iu;

export function computeUnityLibrarySeedKey({unityVersion, externalAssetsHash, packagesLockHash}) {
  return hash(JSON.stringify([unityVersion,externalAssetsHash,packagesLockHash]));
}

export async function unitySeedOptions(projectPath,repoPath,cacheRoot=process.env.TASKFLOW_UNITY_CACHE_ROOT) {
  if (!cacheRoot || !path.isAbsolute(cacheRoot)) return null;
  try {
    const version = await readFile(path.join(projectPath,'ProjectSettings/ProjectVersion.txt'),'utf8');
    const unityVersion = /^m_EditorVersion:\s*(\S+)/mu.exec(version)?.[1];
    if (!unityVersion) return null;
    const lock = await readFile(path.join(projectPath,'Packages/packages-lock.json'));
    const config = await readFile(path.join(projectPath,'.taskflow/project.json'),'utf8').catch(()=> '');
    const externalAssetsHash = hash(JSON.stringify([config,process.env.TASKFLOW_EXTERNAL_ASSETS_HASH]));
    const seedKey = computeUnityLibrarySeedKey({unityVersion,externalAssetsHash,packagesLockHash:hash(lock)});
    return {projectPath,cacheRoot:path.join(cacheRoot,hash(path.resolve(repoPath))),seedKey};
  } catch { return null; }
}

async function entries(dir) {
  try {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe Unity cache directory');
    return await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function copyClean(source,target,names) {
  for (const name of names) {
    if (transient.test(name)) continue;
    const from = path.join(source,name);
    const to = path.join(target,name);
    const stat = await lstat(from);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await mkdir(to);
      await copyClean(from,to,await readdir(from));
    } else if (stat.isFile()) {
      await copyFile(from,to);
      await utimes(to,stat.atime,stat.mtime);
    }
  }
}

async function currentSeed(seed) {
  try {
    const id = await readFile(seed+'.current','utf8');
    if (!/^[a-f0-9-]{36}$/u.test(id)) throw Error('Invalid Unity cache pointer');
    return seed+'.'+id;
  } catch (error) {
    if (error.code === 'ENOENT') return seed;
    throw error;
  }
}

async function publish(tmp,target,save) {
  if (!save) {
    const existing = await entries(target);
    if (existing?.length) return false;
    if (existing) await rmdir(target);
    await rename(tmp,target);
    return true;
  }
  // Publish a complete generation with one atomic file replacement on Windows.
  const prior = await currentSeed(target);
  const id = randomUUID();
  const generation = target+'.'+id;
  const pointer = generation+'.current';
  await rename(tmp,generation);
  try {
    await writeFile(pointer,id,{flag:'wx'});
    await rename(pointer,target+'.current');
  } catch (error) {
    await rm(generation,{recursive:true,force:true});
    await rm(pointer,{force:true});
    throw error;
  }
  if (prior !== target) await rm(prior,{recursive:true,force:true});
  return true;
}

async function transfer({projectPath,cacheRoot,seedKey,dryRun=false},save) {
  if (!/^[a-z0-9_-]+$/iu.test(seedKey)) throw Error('Invalid Unity seed key');
  const library = path.join(projectPath,'Library');
  const seed = path.join(cacheRoot,seedKey);
  const [source,target] = save ? [library,seed] : [await currentSeed(seed),library];
  const relative = path.relative(source,target);
  if (!relative || (!relative.startsWith('..'+path.sep) && !path.isAbsolute(relative))) {
    throw Error('Unity seed and Library must be separate');
  }
  if (!save && (await entries(target))?.length) return false;
  const names = ((await entries(source)) || []).filter(name=>allowed.has(name));
  if (!names.length || dryRun) return Boolean(names.length);
  await mkdir(path.dirname(target),{recursive:true});
  const tmp = await mkdtemp(target+'.staging-');
  try {
    await copyClean(source,tmp,names);
    return await publish(tmp,target,save);
  } finally {
    await rm(tmp,{recursive:true,force:true});
  }
}

export const seedUnityLibrary = options => transfer(options,false);
export const saveUnityLibrarySeed = options => transfer(options,true);

export async function beginUnityCache(projectPath,repoPath,cacheRoot) {
  const seed = await unitySeedOptions(projectPath,repoPath,cacheRoot);
  const seeded = seed ? await seedUnityLibrary(seed).catch(()=>false) : false;
  const telemetry = {seeded,saved:false,cacheKey:seed?.seedKey ?? null};
  return {
    telemetry,
    async finish(ok,log) {
      if (ok && seed) telemetry.saved = await saveUnityLibrarySeed(seed).catch(()=>false);
      if (cacheRoot || process.env.TASKFLOW_UNITY_CACHE_ROOT) log?.('unity_library_cache '+JSON.stringify(telemetry));
    },
  };
}

export async function withUnityCache(projectPath,repoPath,verify,log) {
  const cache = await beginUnityCache(projectPath,repoPath);
  const result = await verify(projectPath);
  await cache.finish(result.ok,log);
  return {...result,libraryCacheHit:cache.telemetry.seeded,unityCache:cache.telemetry};
}
