import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { hash, info, safeFile } from '../../runtime/verify-stage-sync.mjs';
import { includeSource } from '../../runtime/git-snapshot.mjs';

function safeSource(file) {
  if (/(?:^|\/)(?:secrets?(?:\..*)?|\.git-credentials)(?:\/|$)/iu.test(file)) return false;
  try { return includeSource(file); } catch { return false; }
}

export function referencedEvidencePaths({ requirements, existingPaths, memory, extra = [] }) {
  const available = existingPaths && new Set(existingPaths);
  const references = (String(requirements ?? '').match(/(?<![\w./:\\-])(?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[\w-]+(?![\w/-])/gu) || [])
    .map(file => file.replace(/^\.\//u, ''))
    .filter(file => !available || available.has(file));
  return [...new Set([...extra, ...references, ...(memory?.sources || []).map(row => row?.file)])]
    .filter(safeSource);
}

export function verificationEvidencePaths(repo, manifest) {
  const files = repo?.existingPaths || [];
  const tests = files.filter(p => /^Assets\/(?:.*\/)?Tests\/.*\.asmdef$/iu.test(p)).sort().slice(0,4);
  const entries = ['scripts/run-unity-tests.mjs','Packages/manifest.json','ProjectSettings/ProjectVersion.txt','package.json',...tests];
  const commands = JSON.stringify([repo?.testCommands,manifest?.commands,manifest?.scripts,manifest?.testCommands,manifest?.test,manifest?.build,manifest?.start]).replaceAll('\\\\','/');
  return referencedEvidencePaths({existingPaths:files, requirements:commands, extra:entries.filter(p=>files.includes(p))});
}

export function missingSource(finding) {
  const text = [finding.title,finding.detail].join(' ');
  if (finding.code !== 'snapshot_required' &&
      !/(?:缺少|缺失|未提供|不可见|missing|unavailable).{0,30}(?:只读|源码|快照|snapshot|source)|(?:只读|源码|快照|snapshot|source).{0,30}(?:缺失|缺少|未提供|不可见|missing|unavailable)/iu.test(text)) return null;
  const target = String(finding.path || finding.target || '').replaceAll('\\','/').replace(/^\.\//u,'');
  if (target.includes('/') || /\.\w+$/u.test(target)) return target;
  const match = text.match(/[\p{L}\p{N}_@.-]+(?:\/[\p{L}\p{N}_@.-]+)+\.\w+/u)?.[0];
  return match || (finding.code==='snapshot_required' ? '' : null);
}

export function catalogPath(file,mounts=[]) {
  if (!file || file.split('/').some(part=>part==='..')) return null;
  for (const {source,mount,readOnly} of mounts) {
    if (!readOnly || !path.isAbsolute(source)) continue;
    const rel = path.isAbsolute(file) ? path.relative(source,file).replaceAll('\\','/') :
      file.startsWith(mount+'/') ? file.slice(mount.length+1) : '';
    if (rel && safeSource(rel) && !rel.split('/').some(p=>p.startsWith('.'))) return {source,rel};
  }
  return null;
}

export async function externalEvidence(file,mounts) {
  const entry = catalogPath(file,mounts);
  if (!entry) throw Error('Unauthorized catalog path');
  const src = await safeFile(entry.source,entry.rel);
  const stat = await info(src);
  if (!stat?.isFile() || stat.nlink!==1 || stat.size>1024*1024) throw Error('Invalid catalog file '+file);
  const bytes = await readFile(src);
  return {bytes,source:'external_catalog',sha256:hash(bytes)};
}
