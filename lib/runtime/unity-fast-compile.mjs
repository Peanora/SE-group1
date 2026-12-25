import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { unitySeedOptions } from './unity-library-cache.mjs';

const execFileAsync = promisify(execFile);

const UNITY_HUB_ROOTS = process.platform === 'win32'
  ? ['C:\\Program Files\\Unity\\Hub\\Editor', 'D:\\Program Files\\Unity\\Hub\\Editor', 'E:\\Program Files\\Unity\\Hub\\Editor']
  : ['/Applications/Unity/Hub/Editor', '/opt/unity/Editor'];

const DEFAULT_DEFINES = [
  'UNITY_6000_6_OR_NEWER',
  'UNITY_6000_0_OR_NEWER',
  'UNITY_EDITOR',
  'UNITY_EDITOR_WIN',
  'UNITY_STANDALONE_WIN',
  'ENABLE_INPUT_SYSTEM',
  'UNITY_INCLUDE_TESTS',
];

function readUnityEditorVersion(projectPath) {
  try {
    const raw = readFileSync(path.join(projectPath, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8');
    return /^m_EditorVersion:\s*(\S+)/mu.exec(raw)?.[1] || null;
  } catch {
    return null;
  }
}

export function resolveUnityDataDir(projectPath, env = process.env) {
  const fromEnv = String(env.UNITY_EDITOR_PATH || env.TASKFLOW_UNITY_EDITOR_PATH || '').trim();
  if (fromEnv) {
    const candidate = fromEnv.toLowerCase().endsWith('.exe')
      ? path.join(path.dirname(fromEnv), 'Data')
      : path.join(fromEnv, 'Data');
    if (existsSync(candidate)) return candidate;
  }
  const version = readUnityEditorVersion(projectPath);
  if (!version) return null;
  for (const hubRoot of UNITY_HUB_ROOTS) {
    const dataDir = path.join(hubRoot, version, 'Editor', 'Data');
    if (existsSync(dataDir)) return dataDir;
  }
  return null;
}

export function resolveRoslynCscDll(unityDataDir) {
  const sdkRoot = path.join(unityDataDir, 'DotNetSdk', 'sdk');
  if (!existsSync(sdkRoot)) return null;
  const versions = readdirSync(sdkRoot, { withFileTypes: true })
    .filter(ent => ent.isDirectory())
    .map(ent => ent.name)
    .sort()
    .reverse();
  for (const ver of versions) {
    const dll = path.join(sdkRoot, ver, 'Roslyn', 'bincore', 'csc.dll');
    if (existsSync(dll)) return dll;
  }
  return null;
}

function collectDlls(dir, out = new Map(), filter = null) {
  if (!dir || !existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectDlls(full, out, filter);
    } else if (/\.dll$/iu.test(ent.name) && (!filter || filter(full, ent.name))) {
      const key = ent.name.toLowerCase();
      if (!out.has(key)) out.set(key, full);
    }
  }
  return out;
}

function findBeeDagDir(libraryRoot) {
  const artifactsDir = path.join(libraryRoot, 'Bee', 'artifacts');
  if (!existsSync(artifactsDir)) return null;
  for (const ent of readdirSync(artifactsDir, { withFileTypes: true })) {
    if (ent.isDirectory() && /\.dag$/iu.test(ent.name)) {
      const full = path.join(artifactsDir, ent.name);
      if (existsSync(path.join(full, 'Unity.InputSystem.dll')) || existsSync(path.join(full, 'UnityEngine.UI.dll'))) {
        return full;
      }
    }
  }
  return null;
}

async function resolveCachedLibraryRoot(projectPath, repoPath, cacheRoot) {
  const localLib = path.join(projectPath, 'Library');
  if (findBeeDagDir(localLib) || existsSync(path.join(localLib, 'ScriptAssemblies'))) return localLib;
  const seed = await unitySeedOptions(projectPath, repoPath || projectPath, cacheRoot);
  if (!seed) return null;
  const baseSeed = path.join(seed.cacheRoot, seed.seedKey);
  try {
    const id = (await readFile(`${baseSeed}.current`, 'utf8')).trim();
    const genDir = `${baseSeed}.${id}`;
    if (existsSync(genDir)) return genDir;
  } catch { /* fall back to direct seed */ }
  return existsSync(baseSeed) ? baseSeed : null;
}

function findFiles(dir, pattern, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) findFiles(full, pattern, out);
    else if (pattern.test(ent.name)) out.push(full);
  }
  return out;
}

function walkOwnedCsFiles(rootDir, asmDirs, out = []) {
  for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      if (!asmDirs.has(full.toLowerCase())) walkOwnedCsFiles(full, asmDirs, out);
    } else if (/\.cs$/iu.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

export function discoverUnityAssemblies(projectPath) {
  const roots = [path.join(projectPath, 'Assets', 'Scripts'), path.join(projectPath, 'Assets', 'Tests')];
  const asmdefFiles = roots.flatMap(dir => findFiles(dir, /\.asmdef$/iu));
  const asmDirs = new Set(asmdefFiles.map(file => path.dirname(file).toLowerCase()));
  const assemblies = [];
  for (const file of asmdefFiles) {
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!parsed?.name) continue;
    const dir = path.dirname(file);
    const csFiles = walkOwnedCsFiles(dir, asmDirs);
    assemblies.push({
      name: String(parsed.name),
      dir,
      refs: Array.isArray(parsed.references) ? parsed.references.map(String) : [],
      csFiles,
    });
  }
  return assemblies;
}

export function layerUnityAssemblies(assemblies) {
  const byName = new Map(assemblies.map(a => [a.name, a]));
  const remaining = new Map(assemblies.map(a => [a.name, new Set(a.refs.filter(r => byName.has(r)))]));
  const layers = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([name]) => byName.get(name));
    if (!ready.length) {
      layers.push([...remaining.keys()].map(name => byName.get(name)));
      break;
    }
    layers.push(ready);
    const readyNames = new Set(ready.map(a => a.name));
    for (const name of readyNames) remaining.delete(name);
    for (const deps of remaining.values()) {
      for (const name of readyNames) deps.delete(name);
    }
  }
  return layers;
}

function selectTargetAssemblies(worktreePath, assemblies, changedFiles) {
  if (!Array.isArray(changedFiles) || !changedFiles.length) return assemblies;
  const changedDirs = [...new Set(
    changedFiles
      .filter(f => /\.(?:cs|asmdef)$/iu.test(String(f || '')))
      .map(f => path.dirname(String(f).replace(/\\/gu, '/')).toLowerCase()),
  )];
  if (!changedDirs.length) return [];
  const byName = new Map(assemblies.map(a => [a.name, a]));
  const selected = new Set();
  for (const asm of assemblies) {
    const asmRel = path.relative(worktreePath, asm.dir).replace(/\\/gu, '/').toLowerCase();
    if (changedDirs.some(cd => cd === asmRel || cd.startsWith(`${asmRel}/`))) selected.add(asm.name);
  }
  if (!selected.size) return assemblies;
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const asm of assemblies) {
      if (selected.has(asm.name)) {
        for (const dep of asm.refs) {
          if (byName.has(dep) && !selected.has(dep)) { selected.add(dep); expanded = true; }
        }
      } else if (asm.refs.some(dep => selected.has(dep))) {
        selected.add(asm.name);
        expanded = true;
      }
    }
  }
  return assemblies.filter(a => selected.has(a.name));
}

function collectBaseReferences(unityDataDir, libraryRoot) {
  const refs = new Map();
  collectDlls(path.join(unityDataDir, 'NetStandard', 'ref', '2.1.0'), refs);
  collectDlls(path.join(unityDataDir, 'NetStandard', 'compat', '2.1.0', 'shims', 'netstandard'), refs);
  collectDlls(path.join(unityDataDir, 'NetStandard', 'compat', '2.1.0', 'shims', 'netfx'), refs);
  collectDlls(path.join(unityDataDir, 'NetStandard', 'Extensions', '2.0.0'), refs);
  collectDlls(path.join(unityDataDir, 'Managed', 'UnityEngine'), refs);
  const beeDir = findBeeDagDir(libraryRoot);
  if (beeDir) collectDlls(beeDir, refs, (_f, n) => !/\.ref\.dll$/iu.test(n));
  collectDlls(path.join(libraryRoot, 'ScriptAssemblies'), refs);
  collectDlls(
    path.join(unityDataDir, 'Resources', 'PackageManager', 'BuiltInPackages'),
    refs,
    (_f, n) => /nunit\.framework\.dll$/iu.test(n),
  );
  return { refs, hasPackageAssemblies: Boolean(beeDir || existsSync(path.join(libraryRoot, 'ScriptAssemblies'))) };
}

function normalizeDiagnosticLines(rawOutput, worktreePath) {
  const normRoot = path.resolve(worktreePath).replace(/\\/gu, '/');
  return String(rawOutput || '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => /:\s*error\s+CS\d+:/iu.test(line))
    .map(line => line.replace(/\\/gu, '/').replace(`${normRoot}/`, ''));
}

async function compileOneAssembly({ asm, outDir, dotnetBin, cscDll, baseRefs, builtRefs, worktreePath, signal, execImpl }) {
  const outDll = path.join(outDir, `${asm.name}.dll`);
  const rspPath = path.join(outDir, `${asm.name}.rsp`);
  const lines = [
    '-target:library',
    '-nologo',
    '-nowarn:0169,0414,0649,1701,1702,0618',
    '-langversion:9.0',
    `-out:"${outDll}"`,
    ...DEFAULT_DEFINES.map(def => `-define:${def}`),
    ...[...baseRefs.values()].map(ref => `-r:"${ref}"`),
    ...[...builtRefs.values()].map(ref => `-r:"${ref}"`),
    ...asm.csFiles.map(file => `"${file}"`),
  ];
  await writeFile(rspPath, lines.join('\n'), 'utf8');
  try {
    await execImpl(dotnetBin, [cscDll, `@${rspPath}`], {
      encoding: 'utf8',
      windowsHide: true,
      signal,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { name: asm.name, ok: true, outDll, errors: [] };
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    const errors = normalizeDiagnosticLines(combined, worktreePath);
    return { name: asm.name, ok: false, outDll: null, errors, raw: combined.slice(0, 1200) };
  }
}

async function hasDotnetRuntime(dotnetBin, execImpl) {
  try {
    await execImpl(dotnetBin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function resolveCompileEnvironment({ worktreePath, repoPath, cacheRoot, env, execImpl }) {
  const unityDataDir = resolveUnityDataDir(worktreePath, env);
  if (!unityDataDir) return { skipReason: 'unity_editor_not_found' };
  const cscDll = resolveRoslynCscDll(unityDataDir);
  if (!cscDll) return { skipReason: 'roslyn_csc_not_found' };
  const dotnetBin = String(env.DOTNET_BIN || 'dotnet').trim();
  if (!await hasDotnetRuntime(dotnetBin, execImpl)) return { skipReason: 'dotnet_not_found' };
  const libraryRoot = await resolveCachedLibraryRoot(worktreePath, repoPath, cacheRoot);
  if (!libraryRoot) return { skipReason: 'unity_library_cache_not_ready' };
  const { refs, hasPackageAssemblies } = collectBaseReferences(unityDataDir, libraryRoot);
  if (!hasPackageAssemblies || !refs.has('unityengine.coremodule.dll')) return { skipReason: 'package_assemblies_incomplete' };
  return { dotnetBin, cscDll, refs };
}

async function compileAssemblyLayers({ targets, baseRefs, resolved, worktreePath, signal, execImpl }) {
  const outDir = await mkdtemp(path.join(tmpdir(), 'tf-unity-csc-'));
  const builtRefs = new Map();
  const errors = [];
  const failedAssemblies = [];
  try {
    for (const layer of layerUnityAssemblies(targets)) {
      signal?.throwIfAborted();
      const results = await Promise.all(
        layer.map(asm => compileOneAssembly({
          asm, outDir, dotnetBin: resolved.dotnetBin, cscDll: resolved.cscDll,
          baseRefs, builtRefs, worktreePath, signal, execImpl,
        })),
      );
      for (const res of results) {
        if (res.ok && res.outDll) builtRefs.set(res.name, res.outDll);
        else {
          failedAssemblies.push(res.name);
          errors.push(...res.errors);
        }
      }
      if (failedAssemblies.length > 0) break;
    }
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
  return { failedAssemblies, errors: [...new Set(errors)] };
}

/**
 * Fast offline C# compile pre-check for Unity .asmdef projects using Unity's bundled Roslyn csc.dll
 * and warmed Library/Bee package assemblies. Fail-open (returns skipped: true) whenever host refs
 * are unavailable so non-Unity or cold CI environments are never falsely blocked.
 * @param {any} [options]
 */
export async function fastCheckUnityCSharp({
  worktreePath = '',
  repoPath = null,
  changedFiles = null,
  cacheRoot = process.env.TASKFLOW_UNITY_CACHE_ROOT,
  env = process.env,
  signal = undefined,
  execImpl = execFileAsync,
} = {}) {
  const startedAt = Date.now();
  if (!worktreePath || !existsSync(path.join(worktreePath, 'ProjectSettings', 'ProjectVersion.txt'))) {
    return { ok: true, skipped: true, reason: 'not_unity_project', durationMs: 0, errors: [] };
  }
  const targets = selectTargetAssemblies(worktreePath, discoverUnityAssemblies(worktreePath), changedFiles)
    .filter(a => a.csFiles.length > 0);
  if (!targets.length) return { ok: true, skipped: true, reason: 'no_csharp_assemblies', durationMs: 0, errors: [] };

  const resolved = await resolveCompileEnvironment({ worktreePath, repoPath, cacheRoot, env, execImpl });
  if (resolved.skipReason) {
    return { ok: true, skipped: true, reason: resolved.skipReason, durationMs: Date.now() - startedAt, errors: [] };
  }

  const baseRefs = new Map(resolved.refs);
  for (const asm of targets) baseRefs.delete(`${asm.name.toLowerCase()}.dll`);
  const { failedAssemblies, errors } = await compileAssemblyLayers({ targets, baseRefs, resolved, worktreePath, signal, execImpl });
  return {
    ok: failedAssemblies.length === 0,
    skipped: false,
    durationMs: Date.now() - startedAt,
    checkedAssemblies: targets.length,
    failedAssemblies,
    errors,
    errorsText: errors.length ? `${errors.slice(0, 40).join('\n')}\nScripts have compiler errors.` : '',
  };
}
