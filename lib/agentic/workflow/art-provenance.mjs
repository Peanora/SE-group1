import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {normalizeWriteRule} from './unity-write-scope.mjs';

function digest(root,file) {
  const target=path.resolve(root,file);
  if (!normalizeWriteRule(file) || path.relative(realpathSync(root),realpathSync(target))!==file.split('/').join(path.sep))
    throw Error('Unsafe staged asset '+file);
  return createHash('sha256').update(readFileSync(target)).digest('hex');
}

export function artProvenance(root,files,stagedCommit) {
  return files.map(file=>({path:file,sha256:digest(root,file),stagedCommit,producer:'art_pipeline'}));
}

export function matchesArtFile(assets,root,file) {
  const row=assets?.provenance?.find(entry=>entry.path===file && entry.producer==='art_pipeline');
  if (!row?.stagedCommit || !root) return false;
  try { return digest(root,file)===row.sha256; } catch { return false; }
}
