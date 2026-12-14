import path from 'node:path';
import { missingDomIdHints } from './probe-diagnostics.mjs';

const RECOVERABLE_STALL_RE = /^Coding agent stalled: (?:identical self-check failure|code edits did not resolve|probe_browser failed)/iu;
const FILE_PATH_REF_RE = /\b((?:src|public|tests)\/[A-Za-z0-9_./-]+\.(?:mjs|js|html?))\b/gu;
const RELATIVE_IMPORT_RE = /\b(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"](\.[^'"]+)['"]/gu;
const CONTRACT_SEEDS = ['src/auth.mjs', 'src/db.mjs', 'src/app.mjs', 'public/index.html', 'public/api.js'];

export function isRecoverableCodingStall(errorText) {
  return RECOVERABLE_STALL_RE.test(String(errorText || '').trim());
}

export function extractRelativeImports(filePath, content) {
  const dir = path.posix.dirname(filePath);
  const out = [];
  for (const match of String(content || '').matchAll(RELATIVE_IMPORT_RE)) {
    const raw = match[1];
    if (!/\.(?:mjs|cjs|js)$/iu.test(raw)) continue;
    const resolved = path.posix.normalize(path.posix.join(dir, raw));
    if (!resolved.startsWith('..')) out.push(resolved);
  }
  return [...new Set(out)];
}

function addRefsFromText(seeds, text) {
  for (const m of String(text || '').matchAll(FILE_PATH_REF_RE)) seeds.add(m[1]);
}

function collectSeedPaths({ writePaths, failureReport, probeError }) {
  const seeds = new Set((writePaths ?? []).map(String));
  const report = failureReport || {};
  const testFailures = report.tests?.failures ?? [];
  const syntaxErrors = report.syntax?.errors ?? [];
  for (const item of [...testFailures, ...syntaxErrors]) {
    if (item?.file) seeds.add(String(item.file));
    addRefsFromText(seeds, item?.stack);
  }
  addRefsFromText(seeds, report.error);
  addRefsFromText(seeds, report.smoke?.error);
  addRefsFromText(seeds, probeError);
  return seeds;
}

export function collectRescueFocusFiles(files, { writePaths = [], failureReport = null, probeError = null } = {}) {
  const byPath = new Map((files ?? []).map(f => [f.path, f]));
  const seeds = collectSeedPaths({ writePaths, failureReport, probeError });
  const deps = new Set();
  for (const seed of seeds) {
    const file = byPath.get(seed);
    if (!file) continue;
    for (const imp of extractRelativeImports(seed, file.content)) {
      if (byPath.has(imp) && !seeds.has(imp)) deps.add(imp);
    }
  }
  const ordered = [];
  const seen = new Set();
  const push = p => {
    if (!seen.has(p) && byPath.has(p)) {
      seen.add(p);
      ordered.push(byPath.get(p));
    }
  };
  for (const p of deps) push(p);
  for (const p of CONTRACT_SEEDS) push(p);
  for (const p of seeds) push(p);
  return ordered.filter(f => !/\.css$/iu.test(f.path) || seeds.has(f.path));
}

function formatNumberedSource(content) {
  return String(content || '')
    .split('\n')
    .map((line, idx) => `${idx + 1}: ${line}`)
    .join('\n');
}

function appendSyntaxAndTestFailures(lines, failureReport) {
  const syntaxErrors = failureReport?.syntax?.errors ?? [];
  if (syntaxErrors.length) {
    lines.push('Syntax/import errors:', ...syntaxErrors.slice(0, 6).map(item => `- ${item.file}: ${item.error}`));
  }
  const testFailures = failureReport?.tests?.failures ?? [];
  if (testFailures.length) {
    lines.push(
      'Failing unit tests:',
      ...testFailures.slice(0, 6).map(item => `- [${item.file || 'test'}] ${item.name} (${item.location || 'no location'}): ${String(item.message || '').trim()}`),
    );
  }
  const diagnostics = failureReport?.tests?.diagnostics ?? [];
  if (diagnostics.length) {
    lines.push('Test stdout/stderr diagnostics:', ...diagnostics.slice(0, 10).map(d => `  ${d}`));
  }
}

function formatFailureSummary({ error, failureReport, probeError, files }) {
  const lines = [`Stall reason: ${String(error || 'unknown').slice(0, 600)}`];
  if (probeError) lines.push(`Latest probe_browser error: ${String(probeError).slice(0, 800)}`);
  const domHints = missingDomIdHints(files);
  if (domHints.length) lines.push(`Unmatched DOM getElementById targets: ${domHints.join('; ')}`);
  appendSyntaxAndTestFailures(lines, failureReport);
  if (failureReport?.smoke?.error) lines.push(`Runtime smoke error: ${failureReport.smoke.error}`);
  return lines.join('\n');
}

export function buildRescueUserPrompt({
  task = null,
  error = '',
  failureReport = null,
  probeError = null,
  files = [],
  maxRescueTurns = 10,
  requireFullSelfCheck = false,
} = {}) {
  const focusFiles = collectRescueFocusFiles(files, {
    writePaths: task?.writePaths ?? [],
    failureReport,
    probeError,
  });
  const sections = [
    `## FRESH-CONTEXT STALL RESCUE (${task ? `${task.id}: ${task.title}` : 'integration'})`,
    `The previous coding session stalled. You have a clean context and up to ${maxRescueTurns} turns to find the true cross-file root cause and fix it cleanly.`,
    '',
    '## Exact Failure Diagnostics',
    formatFailureSummary({ error, failureReport, probeError, files }),
    '',
    '## Instructions (READ CAREFULLY)',
    '- Compare callers against the exact exported implementations and return shapes below (for example: destructuring `{ sid }` vs `sid`, `{ user }` vs `user`, SQLite `[Object: null prototype]` rows with `assert.deepEqual`, cookie headers, or mismatched DOM `id` vs `data-testid`).',
    '- You ARE permitted to fix root-cause bugs in earlier workspace files if a prior test or helper is broken (never weaken valid business assertions).',
    '- Apply minimal exact `edit_file` fixes using the numbered lines below, then run `run_self_check`'
      + (requireFullSelfCheck ? ' and `probe_browser` on the fixed flow,' : '')
      + ' and call `finish`.',
    '',
    '## Full Source of Failing Files & Direct Imported Dependencies',
  ];
  let remaining = 26 * 1024;
  for (const file of focusFiles) {
    const numbered = formatNumberedSource(file.content);
    const bytes = Buffer.byteLength(numbered, 'utf8');
    if (bytes > remaining) continue;
    sections.push(`--- FILE: ${file.path} ---\n${numbered}`);
    remaining -= bytes;
  }
  return sections.join('\n');
}
