import { digestText } from '../context.mjs';
import { requireDesign } from './outline.mjs';

const fileHashes = files => Object.fromEntries(files.map(row => [row.path, digestText(row.content)]));

export function rememberSliceBaseline(ctx, coding, entries) {
  ctx.sliceBaseline = {
    sourceHash: coding.sourceHash, commit: coding.candidateCommit, files: fileHashes(coding.files),
    entries: entries.map(({ taskId, sourceHash, checkEvidence }) => ({
      taskId, sourceHash, checkEvidence: { independent: checkEvidence.independent },
    })),
  };
}

// An authorized, scoped repair creates a NEW candidate. Never relabel a prior
// approval with its hash. Only the scripts and original evidence may be reused.
export function bindSliceRepair(ctx, coding) {
  if (!ctx.sliceBaseline || !ctx.reworkFeedback || coding.sliceTests?.length) return;
  const { affectedFiles, affectedTaskIds } = ctx.reworkFeedback;
  const current = fileHashes(coding.files);
  const previous = fileHashes(ctx.previousFiles);
  const changed = Object.keys(current).filter(file => previous[file] !== current[file]);
  requireDesign(changed.length && Object.keys(previous).every(file => current[file])
    && changed.every(file => /^(src|public)\//u.test(file) && affectedFiles.includes(file)),
  'repair is empty or changed files outside verified implementation targets');
  const allowed = [...new Set([...(ctx.sliceRevision?.allowed ?? []), ...affectedFiles])];
  coding.sliceRevision = {
    origin: ctx.sliceBaseline, allowed, changed, affectedTaskIds, parent: ctx.previousCommit,
    candidateCommit: coding.candidateCommit, sourceHash: coding.sourceHash,
  };
  coding.sliceTests = ctx.sliceTests;
}

export function revisionEvidence(coding) {
  const { origin, allowed, candidateCommit, sourceHash } = coding.sliceRevision;
  const current = fileHashes(coding.files);
  requireDesign(sourceHash === coding.sourceHash && candidateCommit === coding.candidateCommit
    && origin.sourceHash === coding.sliceTests.at(-1).sourceHash && origin.commit !== candidateCommit,
  'slice repair evidence is stale');
  const paths = [...new Set([...Object.keys(origin.files), ...Object.keys(current)])];
  for (const file of paths) {
    if (origin.files[file] === current[file]) continue;
    requireDesign(allowed.includes(file) && /^(src|public)\//u.test(file) && current[file] && origin.files[file],
      'changed test or unauthorized repair ' + file);
  }
  return origin.entries;
}
