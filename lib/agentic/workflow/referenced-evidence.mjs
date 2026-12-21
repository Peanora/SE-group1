import { includeSource } from '../../runtime/git-snapshot.mjs';

function safeSource(file) {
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
