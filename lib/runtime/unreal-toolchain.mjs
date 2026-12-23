import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { detectLocalUnreal } from './unreal-adapter.mjs';

const numeric = value => typeof value === 'string' && /^\d+(?:\.\d+)*$/u.test(value);

export function compareNumericVersion(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

export function isVersionInRange(ver, range) {
  const [min, max = min] = range.split('-').map(s => s.trim());
  return numeric(ver) && compareNumericVersion(ver, min) >= 0 && compareNumericVersion(ver, max) <= 0;
}

export function parseWindowsSdkConfig(jsonText) {
  const raw = JSON.parse(jsonText.replace(/^\uFEFF/u, ''));
  const result = {
    PreferredVisualCppVersions: raw.PreferredVisualCppVersions ?? [],
    BannedVisualCppVersions: raw.BannedVisualCppVersions ?? [],
    MinimumVisualCppVersion: raw.MinimumVisualCppVersion ?? null,
    MinimumWindowsSdkVersion: raw.MinimumWindowsSdkVersion ?? raw.MinVersion ?? null,
  };
  for (const ranges of [result.PreferredVisualCppVersions, result.BannedVisualCppVersions]) {
    if (!Array.isArray(ranges) || !ranges.every(r => typeof r === 'string' && r.split('-').every(numeric))) {
      throw Error('Windows_SDK.json 版本区间无效');
    }
  }
  return result;
}

export function evaluateMsvcCompatibility(msvcVersion, sdkConfig) {
  const banned = sdkConfig.BannedVisualCppVersions.some(range => isVersionInRange(msvcVersion, range));
  const min = sdkConfig.MinimumVisualCppVersion;
  const compatible = numeric(msvcVersion) && !banned && (!min || compareNumericVersion(msvcVersion, min) >= 0);
  const preferred = compatible && sdkConfig.PreferredVisualCppVersions.some(range => isVersionInRange(msvcVersion, range));
  const reason = compatible ? null : 'MSVC ' + (msvcVersion || '缺失') + (banned ? ' 被 UE 禁用 (banned)' : ' 未满足最低版本 ' + min)
    + '，请在 Visual Studio Installer 安装 MSVC 14.44 (>= 14.44.35211)';
  return { compatible, preferred, banned, reason };
}

function list(dir, probe) {
  try { return probe.readdirSync(dir).map(entry => entry.name ?? entry); } catch { return []; }
}

function findVs(env, runner) {
  const exe = path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  try {
    return String(runner(exe, ['-latest', '-products', '*', '-version', '[17.0,)', '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8'],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 })).trim() || null;
  } catch { return null; }
}

function sdkRoot(env) {
  return env.WindowsSdkDir || path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10');
}

function probeClVersion(clPath) {
  const res = spawnSync(clPath, [], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  const m = /(?<![\d.])19\.(\d+\.\d+(?:\.\d+)?)(?![\d.])/u.exec(out);
  return m ? '14.' + m[1] : null;
}

function resolveInstalledCompilerVersions(tools, installedDirs, compiler, { vswhereRunner, compilerVersionProbe, fsProbe }) {
  const probe = compilerVersionProbe ?? (vswhereRunner === execFileSync && fsProbe === fs ? probeClVersion : null);
  return installedDirs.map(family => {
    const cl = compiler(family);
    const actual = probe ? probe(cl, family) : null;
    return { family, version: numeric(actual) ? actual : family, compilerPath: cl };
  }).sort((a, b) => compareNumericVersion(b.version, a.version));
}

function listInstalledCompilers(tools, { vswhereRunner, compilerVersionProbe, fsProbe }) {
  const compiler = ver => path.join(tools, ver, 'bin', 'Hostx64', 'x64', 'cl.exe');
  const installedDirs = list(tools, fsProbe).filter(ver => numeric(ver) && fsProbe.existsSync(compiler(ver)));
  return resolveInstalledCompilerVersions(tools, installedDirs, compiler, { vswhereRunner, compilerVersionProbe, fsProbe });
}

function resolveVcvars(vsPath, fsProbe) {
  if (!vsPath) return null;
  const vars = path.join(vsPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  return fsProbe.existsSync(vars) ? vars : null;
}

function newestSdkVersion(env, fsProbe) {
  const dirs = list(path.join(sdkRoot(env), 'Include'), fsProbe).filter(numeric).sort(compareNumericVersion);
  return dirs.at(-1) ?? null;
}

function newestNetFxSdk(env, fsProbe) {
  const root = path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', 'NETFXSDK');
  const dirs = list(root, fsProbe).filter(numeric).sort(compareNumericVersion);
  return dirs.at(-1) ?? null;
}

export function detectLocalCppToolchain(options = {}) {
  const env = options.env ?? process.env;
  const vswhereRunner = options.vswhereRunner ?? execFileSync;
  const fsProbe = options.fsProbe ?? fs;
  const vsPath = findVs(env, vswhereRunner);
  const entries = vsPath
    ? listInstalledCompilers(path.join(vsPath, 'VC', 'Tools', 'MSVC'), { vswhereRunner, compilerVersionProbe: options.compilerVersionProbe, fsProbe })
    : [];
  const top = entries[0] ?? { compilerPath: null, version: null, family: null };
  const sdkVersion = newestSdkVersion(env, fsProbe);
  const netFxSdkVersion = newestNetFxSdk(env, fsProbe);
  const vcvarsPath = resolveVcvars(vsPath, fsProbe);
  return { available: Boolean(top.version && sdkVersion && vcvarsPath), vsPath,
    compilerPath: top.compilerPath, compilerVersion: top.version, compilerFamily: top.family,
    installedVersions: entries.map(e => e.version), sdkVersion, netFxSdkVersion, vcvarsPath };
}

function read(file, parse = JSON.parse) {
  try { return parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function projectAssociation(root) {
  const file = root && list(root, fs).find(name => /\.uproject$/iu.test(name));
  return file && read(path.join(root, file))?.EngineAssociation;
}

function selectBestMsvcVersion(cpp, config) {
  const list = Array.isArray(cpp.installedVersions) && cpp.installedVersions.length
    ? cpp.installedVersions : [cpp.compilerVersion].filter(Boolean);
  return list.find(v => evaluateMsvcCompatibility(v, config).preferred)
    || list.find(v => evaluateMsvcCompatibility(v, config).compatible)
    || cpp.compilerVersion;
}

function compatibilityBlockers(cpp, config) {
  const blockers = [];
  if (!cpp.available) blockers.push('需要 VS 2022+ C++ 工具和 Windows SDK');
  if (!config) return [...blockers, '缺少或无效的 Windows_SDK.json'];
  const selected = selectBestMsvcVersion(cpp, config);
  const verdict = evaluateMsvcCompatibility(selected, config);
  if (!verdict.compatible) blockers.push(verdict.reason);
  const min = config.MinimumWindowsSdkVersion;
  if (!cpp.sdkVersion || (min && compareNumericVersion(cpp.sdkVersion, min) < 0)) {
    blockers.push('请安装 Windows SDK ' + (min || '10') + ' 或更高版本');
  }
  if (cpp.netFxSdkVersion !== undefined && (!cpp.netFxSdkVersion || compareNumericVersion(cpp.netFxSdkVersion, '4.6') < 0)) {
    blockers.push('请安装 .NET Framework 4.8 SDK（Microsoft.Net.Component.4.8.SDK，UE SwarmInterface 必需）');
  }
  return blockers;
}

/** @param {{projectRoot?: string, engineAssociation?: string, env?: NodeJS.ProcessEnv, deps?: Record<string, any>}} [options] */
export function detectUnrealToolchain({ projectRoot, engineAssociation, env = process.env, deps = {} } = {}) {
  const association = engineAssociation || projectAssociation(projectRoot);
  const ue = (deps.detectLocalUnreal || detectLocalUnreal)(env, { engineAssociation: association });
  const standaloneCpp = (deps.detectLocalCppToolchain || detectLocalCppToolchain)({ ...deps, env });
  return describeBuild(ue, association, standaloneCpp);
}

function checkEngine({ ue, engineRoot, association, version, engineVersion, buildBat }, blockers) {
  if (!ue?.found || !engineRoot) blockers.push('未找到 UE ' + (association || '5'));
  if (version?.MajorVersion !== 5 || !numeric(engineVersion)) blockers.push('缺少或无效的 UE5 Build.version');
  if (association && engineVersion !== association && !engineVersion?.startsWith(association + '.')) blockers.push('EngineAssociation 不匹配');
  if (!buildBat || !fs.existsSync(buildBat)) blockers.push('缺少 Build.bat');
}

function describeBuild(ue, association, standaloneCpp) {
  const engineRoot = ue?.engineRoot || null;
  const file = rel => engineRoot && path.join(engineRoot, 'Engine', rel);
  const buildBat = file('Build/BatchFiles/Build.bat');
  const version = read(file('Build/Build.version'));
  const config = read(file('Config/Windows/Windows_SDK.json'), parseWindowsSdkConfig);
  const blockers = compatibilityBlockers(standaloneCpp, config);
  const toolchainCompatible = !blockers.length;
  const engineVersion = version && [version.MajorVersion, version.MinorVersion, version.PatchVersion ?? 0].join('.');
  checkEngine({ ue, engineRoot, association, version, engineVersion, buildBat }, blockers);
  return { standaloneCpp, unrealBuild: { available: !blockers.length, engineRoot, engineVersion,
    engineChangelist: version?.Changelist ?? null, buildBat, toolchainCompatible, verified: false, blockers } };
}
