import {
  CONTEXT_BUDGETS,
  estimateTokens,
  splitLargeFileEntry,
} from '../context-budget.mjs';

const TEST_SCRIPT_PATHS = new Set(['http.test.mjs', 'browser.test.mjs']);
const SMALL_PATCH_MAX_TOKENS = 1800;

function isTestScriptPath(filePath) {
  return TEST_SCRIPT_PATHS.has(filePath);
}

function mapFileForPayload(file) {
  return {
    path: file.path,
    content: file.content,
    ...(Number.isInteger(file.startLine) ? { startLine: file.startLine, endLine: file.endLine } : {}),
    ...(Number.isInteger(file.startOffset) ? { startOffset: file.startOffset, endOffset: file.endOffset } : {}),
    ...(Number.isInteger(file.lineLength) ? { lineLength: file.lineLength } : {}),
    ...(file.partial ? { partial: true } : {}),
  };
}

function describeUnitRange(unit) {
  return {
    path: unit.path,
    kind: unit.kind || 'source',
    ...(Number.isInteger(unit.startLine) ? { startLine: unit.startLine, endLine: unit.endLine } : {}),
    ...(Number.isInteger(unit.startOffset) ? { startOffset: unit.startOffset, endOffset: unit.endOffset } : {}),
    ...(unit.patchChunk ? { patchChunk: unit.patchChunk } : {}),
  };
}

export function formatRangeLabel(range) {
  const linePart = Number.isInteger(range.startLine)
    ? `:L${range.startLine}${range.endLine && range.endLine !== range.startLine ? `-${range.endLine}` : ''}`
    : '';
  const offsetPart = Number.isInteger(range.startOffset)
    ? `@${range.startOffset}..${range.endOffset}`
    : '';
  const kindPart = range.kind === 'diff_patch' ? ' (diff)' : '';
  return `${range.path}${linePart}${offsetPart}${kindPart}`;
}

function resolveScriptText(explicitCode, existingMap, scriptPath) {
  if (typeof explicitCode === 'string' && explicitCode.length > 0) return explicitCode;
  return existingMap.get(scriptPath) || '';
}

function collectFullCorpus({ candidateFiles = [], httpTestCode = '', browserTestCode = '' }) {
  const sourceUnits = [];
  const existingScripts = new Map();
  for (const file of Array.isArray(candidateFiles) ? candidateFiles : []) {
    if (!file || typeof file.path !== 'string') continue;
    const content = String(file.content ?? '');
    if (isTestScriptPath(file.path)) existingScripts.set(file.path, content);
    else sourceUnits.push({ ...file, content, kind: 'source' });
  }
  const resolvedHttp = resolveScriptText(httpTestCode, existingScripts, 'http.test.mjs');
  const resolvedBrowser = resolveScriptText(browserTestCode, existingScripts, 'browser.test.mjs');
  const scriptUnits = [];
  if (resolvedHttp.length > 0) scriptUnits.push({ path: 'http.test.mjs', content: resolvedHttp, kind: 'test_script' });
  if (resolvedBrowser.length > 0) scriptUnits.push({ path: 'browser.test.mjs', content: resolvedBrowser, kind: 'test_script' });
  return {
    incremental: false,
    sourceUnits,
    scriptUnits,
    resolvedScripts: { httpTestCode: resolvedHttp, browserTestCode: resolvedBrowser },
    units: [...sourceUnits, ...scriptUnits],
    smallChangesByPath: new Map(),
    allChangedPaths: [],
  };
}

function buildDiffPatchUnit(change) {
  return {
    path: change.path,
    kind: 'diff_patch',
    changeMeta: {
      path: change.path,
      startLine: change.startLine,
      endLine: change.endLine,
      deleted: Boolean(change.deleted),
    },
    content: String(change.patch ?? ''),
  };
}

function classifyIncrementalChanges(scopeChanges, filePaths, smallPatchCap = SMALL_PATCH_MAX_TOKENS) {
  const smallChangesByPath = new Map();
  const patchUnits = [];
  const allChangedPaths = [];
  for (const change of scopeChanges) {
    if (!change || typeof change.path !== 'string') continue;
    allChangedPaths.push(change.path);
    const patchTokens = estimateTokens(JSON.stringify(change));
    if (patchTokens <= smallPatchCap && filePaths.has(change.path) && !smallChangesByPath.has(change.path)) {
      smallChangesByPath.set(change.path, change);
      continue;
    }
    patchUnits.push(buildDiffPatchUnit(change));
  }
  return { smallChangesByPath, patchUnits, allChangedPaths: [...new Set(allChangedPaths)] };
}

function collectIncrementalCorpus({ reviewScope, maxMessageTokens = CONTEXT_BUDGETS.review_shard }) {
  const scopeFiles = Array.isArray(reviewScope?.files) ? reviewScope.files : [];
  const scopeChanges = Array.isArray(reviewScope?.changes) ? reviewScope.changes : [];
  const filePaths = new Set();
  const fileUnits = [];
  for (const file of scopeFiles) {
    if (!file || typeof file.path !== 'string') continue;
    filePaths.add(file.path);
    fileUnits.push({
      ...file,
      content: String(file.content ?? ''),
      kind: isTestScriptPath(file.path) ? 'test_script' : 'source',
    });
  }
  const smallPatchCap = Math.min(SMALL_PATCH_MAX_TOKENS, Math.max(256, Math.floor(maxMessageTokens * 0.15)));
  const { smallChangesByPath, patchUnits, allChangedPaths } = classifyIncrementalChanges(scopeChanges, filePaths, smallPatchCap);
  return {
    incremental: true,
    sourceUnits: fileUnits.filter(u => u.kind !== 'test_script'),
    scriptUnits: fileUnits.filter(u => u.kind === 'test_script'),
    resolvedScripts: null,
    units: [...fileUnits, ...patchUnits],
    smallChangesByPath,
    allChangedPaths,
  };
}

/**
 * Collect the complete lossless review corpus (source files, independent test scripts,
 * and incremental diffs) without clipping or duplicating unchanged inputs.
 */
export function collectReviewCorpus(options = {}) {
  if (options.reviewScope?.mode === 'incremental') {
    return collectIncrementalCorpus(options);
  }
  return collectFullCorpus(options);
}

export function measureUnitPayloadTokens(unit) {
  const serialized = unit.kind === 'diff_patch'
    ? JSON.stringify({ ...unit.changeMeta, patch: unit.content })
    : JSON.stringify(mapFileForPayload(unit));
  return estimateTokens(serialized) + 24;
}

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

function safeSurrogateCut(text, pos, minPos) {
  if (pos < text.length && pos > minPos && isHighSurrogate(text.charCodeAt(pos - 1))) {
    return pos - 1;
  }
  return pos;
}

function buildOffsetSubChunk(unit, lineNo, absStart, absEnd, sliceText) {
  const content = `${lineNo}[${absStart}..${absEnd}]: ${sliceText}`;
  const chunk = {
    path: unit.path,
    kind: unit.kind,
    startLine: lineNo,
    endLine: lineNo,
    startOffset: absStart,
    endOffset: absEnd,
    lineLength: unit.lineLength,
    partial: true,
    content,
    ...(unit.changeMeta ? { changeMeta: unit.changeMeta } : {}),
  };
  return { ...chunk, estimatedTokens: measureUnitPayloadTokens(chunk) };
}

function resplitOffsetUnit(unit, unitCap) {
  const lineNo = unit.startLine;
  const prefix = `${lineNo}[${unit.startOffset}..${unit.endOffset}]: `;
  const rawSlice = unit.content.startsWith(prefix) ? unit.content.slice(prefix.length) : unit.content;
  if (rawSlice.length <= 1) return [{ ...unit, estimatedTokens: measureUnitPayloadTokens(unit) }];
  const targetTokens = Math.max(256, Math.floor(unitCap * 0.9));
  const currentTokens = Math.max(1, measureUnitPayloadTokens(unit));
  const approxChars = Math.max(64, Math.floor(rawSlice.length * (targetTokens / currentTokens) * 0.9));
  const chunks = [];
  let cursor = 0;

  while (cursor < rawSlice.length) {
    let end = Math.min(rawSlice.length, cursor + approxChars);
    end = Math.max(cursor + 1, safeSurrogateCut(rawSlice, end, cursor + 1));
    let chunk = buildOffsetSubChunk(unit, lineNo, unit.startOffset + cursor, unit.startOffset + end, rawSlice.slice(cursor, end));
    while (chunk.estimatedTokens > unitCap && end > cursor + 1) {
      const shrink = Math.max(1, Math.floor((end - cursor) * 0.15));
      end = Math.max(cursor + 1, safeSurrogateCut(rawSlice, end - shrink, cursor + 1));
      chunk = buildOffsetSubChunk(unit, lineNo, unit.startOffset + cursor, unit.startOffset + end, rawSlice.slice(cursor, end));
    }
    chunks.push(chunk);
    if (end >= rawSlice.length) break;
    const overlap = Math.min(128, Math.floor((end - cursor) / 8));
    let nextCursor = Math.max(cursor + 1, end - overlap);
    if (nextCursor < rawSlice.length && nextCursor > cursor + 1 && isHighSurrogate(rawSlice.charCodeAt(nextCursor - 1))) {
      nextCursor += 1;
    }
    cursor = nextCursor;
  }

  return chunks;
}

export function splitSingleCorpusUnit(unit, unitCap) {
  const est = measureUnitPayloadTokens(unit);
  if (est <= unitCap) {
    return [{ ...unit, estimatedTokens: est }];
  }
  if (Number.isInteger(unit.startOffset) && Number.isInteger(unit.endOffset) && Number.isInteger(unit.startLine)) {
    return resplitOffsetUnit(unit, unitCap);
  }
  const rawChunks = splitLargeFileEntry(unit, Math.max(256, Math.floor(unitCap * 0.9)), { jsonAware: true });
  if (unit.kind !== 'diff_patch') {
    return rawChunks.map(chunk => ({ ...chunk, kind: unit.kind }));
  }
  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => ({
    ...chunk,
    kind: 'diff_patch',
    changeMeta: unit.changeMeta,
    patchChunk: {
      index: idx + 1,
      total,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      ...(Number.isInteger(chunk.startOffset) ? { startOffset: chunk.startOffset, endOffset: chunk.endOffset } : {}),
    },
  }));
}

export function hasPartialOrMultiChunkScript(units) {
  const seen = new Set();
  for (const unit of units) {
    if (unit.kind !== 'test_script') continue;
    if (unit.partial || Number.isInteger(unit.startOffset) || seen.has(unit.path)) return true;
    seen.add(unit.path);
  }
  return false;
}

export function buildShardPayloadParts(units, { shardIndex, totalShards, corpus, emittedSmallPaths, useInlineScripts = false }) {
  const candidateFiles = [];
  const testScripts = [];
  const changes = [];
  const coveredPaths = new Set();
  const coveredRanges = [];

  for (const unit of units) {
    coveredPaths.add(unit.path);
    coveredRanges.push(describeUnitRange(unit));
    if (unit.kind === 'diff_patch') {
      changes.push({
        ...unit.changeMeta,
        patch: unit.content,
        ...(unit.patchChunk ? { patchChunk: unit.patchChunk } : {}),
      });
    } else if (unit.kind === 'test_script') {
      if (!useInlineScripts) testScripts.push(mapFileForPayload(unit));
    } else {
      candidateFiles.push(mapFileForPayload(unit));
    }
    if (corpus.smallChangesByPath.has(unit.path) && !emittedSmallPaths.has(unit.path)) {
      changes.push(corpus.smallChangesByPath.get(unit.path));
      emittedSmallPaths.add(unit.path);
    }
  }

  return {
    shardIndex,
    totalShards,
    candidateFiles,
    testScripts,
    inlineScripts: useInlineScripts ? corpus.resolvedScripts : null,
    changes,
    coveredPaths: [...coveredPaths],
    coveredRanges,
    units,
  };
}

export function normalizePatchChunkMetadata(buckets) {
  const byPath = new Map();
  for (const bucket of buckets) {
    for (const unit of bucket.units) {
      if (unit.kind !== 'diff_patch') continue;
      if (!byPath.has(unit.path)) byPath.set(unit.path, []);
      byPath.get(unit.path).push(unit);
    }
  }
  for (const list of byPath.values()) {
    if (list.length <= 1 && !list[0]?.patchChunk) continue;
    const total = list.length;
    for (let i = 0; i < total; i += 1) {
      const unit = list[i];
      unit.patchChunk = {
        index: i + 1,
        total,
        ...(Number.isInteger(unit.startLine) ? { startLine: unit.startLine, endLine: unit.endLine } : {}),
        ...(Number.isInteger(unit.startOffset) ? { startOffset: unit.startOffset, endOffset: unit.endOffset } : {}),
      };
    }
  }
}
