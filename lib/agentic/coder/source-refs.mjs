import { randomUUID } from 'node:crypto';
import { hashTaskFiles } from './task-ledger.mjs';
import { isWithinWriteScope } from './write-scope.mjs';

export function isActiveWritePath(ctx, file) {
  if (ctx.activeSlice) return ctx.allowedWritePaths.includes(file);
  return !ctx.allowedWritePaths || isWithinWriteScope(file, ctx.allowedWritePaths);
}

/** Issue one bounded citation for each non-empty block of source lines. */
export function issueSourceRefs(ctx, file, startLine = 1, endLine = Infinity) {
  ctx.sourceRefs ??= new Map();
  const lines = file.content.split(/\r?\n/u);
  const contentHash = hashTaskFiles([file])[file.path];
  const refs = [];
  for (let start = startLine; start <= Math.min(endLine, lines.length); start += 100) {
    const end = Math.min(start + 99, endLine, lines.length);
    if (!lines.slice(start - 1, end).some(line => line.trim())) continue;
    const sourceRef = randomUUID();
    ctx.sourceRefs.set(sourceRef, { path: file.path, contentHash, startLine: start, endLine: end });
    refs.push({ sourceRef, startLine: start, endLine: end });
  }
  return refs;
}

export function sourceRefOutput(refs) {
  if (!refs.length) return {};
  return refs.length === 1 ? { sourceRef: refs[0].sourceRef } : { sourceRefs: refs };
}

function resolveSourceRef(ctx, check, files) {
  const { evidence } = check;
  const itemRef = check.sourceRef;
  const evidenceRef = evidence?.sourceRef;
  const sourceRef = itemRef ?? evidenceRef;
  const binding = typeof sourceRef === 'string' && ctx.sourceRefs?.get(sourceRef);
  const matching = files.filter(file => file.path === binding?.path);
  const file = matching[0];
  if (itemRef !== undefined && evidenceRef !== undefined && itemRef !== evidenceRef) return { reason: 'ambiguous_source_ref' };
  if (!binding) return { reason: 'unknown_source_ref' };
  if (!isActiveWritePath(ctx, binding.path)) return { reason: 'out_of_scope_source_ref' };
  if (matching.length > 1) return { reason: 'ambiguous_source_ref' };
  if (!file || hashTaskFiles([file])[file.path] !== binding.contentHash) return { reason: 'stale_source_ref', file };
  const { path, startLine, endLine } = binding;
  const quote = file.content.split(/\r?\n/u).slice(startLine - 1, endLine).join('\n');
  const canonical = { path, startLine, endLine, quote };
  if (Object.keys(canonical).some(key => evidence?.[key] !== undefined
    && (key === 'quote' ? evidence[key]?.replace?.(/\r\n/gu, '\n') : evidence[key]) !== canonical[key])) {
    return { reason: 'ambiguous_source_ref', file };
  }
  return { canonical };
}

export function resolveChecklistSourceRefs(ctx, raw, files) {
  if (!Array.isArray(raw?.checks)) return { payload: raw };
  const checks = [];
  for (const check of raw.checks) {
    if (!check || (!Object.hasOwn(check, 'sourceRef') && !Object.hasOwn(check.evidence ?? {}, 'sourceRef'))) {
      checks.push(check);
      continue;
    }
    const result = resolveSourceRef(ctx, check, files);
    if (result.reason) {
      const file = result.file ?? files.find(candidate => isActiveWritePath(ctx, candidate.path) && candidate.content.trim());
      const refs = file ? issueSourceRefs(ctx, file) : [];
      return {
        error: { ok: false, reason: result.reason, id: check.id },
        hint: refs.length ? { path: file.path, sourceRef: refs[0].sourceRef } : null,
      };
    }
    const canonicalCheck = { ...check, evidence: result.canonical };
    delete canonicalCheck.sourceRef;
    checks.push(canonicalCheck);
  }
  return { payload: { ...raw, checks } };
}
