import { createHash } from 'node:crypto';
import { droppedChecks, testInventory } from '../test-inventory.mjs';
import { browserModule } from './playwright-source.mjs';

const MAX_SCRIPT_BYTES = 128 * 1024;
const ALLOWED_IMPORTS = new Set(['node:test', 'node:assert', 'node:assert/strict', './harness.mjs']);
const FORBIDDEN_PATTERNS = [
  { pattern: /\bchild_process\b/u, reason: 'child_process is forbidden in independent test scripts.' },
  { pattern: /\bnode:fs\b|\bfs\/promises\b/u, reason: 'Direct filesystem access is forbidden in independent test scripts.' },
  { pattern: /\bprocess\.env\b/u, reason: 'Accessing process.env is forbidden in independent test scripts.' },
  { pattern: /\bEXECUTION_SANDBOX_EXE\b/u, reason: 'Referencing sandbox executable is forbidden.' },
  { pattern: /\beval\s*\(|\bnew\s+Function\b/u, reason: 'Dynamic code evaluation is forbidden.' },
  { pattern: /\brequire\s*\(/u, reason: 'CommonJS require() is forbidden in ESM test scripts.' },
  { pattern: /\.\s*(?:skip|todo|fixme|only)\s*\(|\bexpect\s*\.\s*soft\b/u, reason: 'Skipping, focusing or softening independent tests is forbidden.' },
  { pattern: /\btest\s*\.\s*skip\b|\bdescribe\s*\.\s*skip\b|\bskip\s*:\s*true\b|\btodo\s*:\s*true\b/u, reason: 'Skipping or marking tests todo is forbidden.' },
];

export const PREVIOUS_POLICY_HASH = createHash('sha256').update('agentic-acceptance-playwright-v6').digest('hex');
export const ACCEPTANCE_POLICY_VERSION = 'agentic-acceptance-playwright-v7';
export const ACCEPTANCE_POLICY_HASH = createHash('sha256').update(ACCEPTANCE_POLICY_VERSION).digest('hex');

export function validateAcceptanceScript(code, kind = 'http') {
  if (kind !== 'browser') return validateHttpScript(code, kind);
  try {
    browserModule(code);
    return { ok: true, errors: [] };
  } catch (error) {
    return { ok: false, errors: [error.message] };
  }
}

function validateHttpScript(code, kind) {
  const errors = [];
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, errors: [`${kind}.test.mjs must be a non-empty string.`], testCount: 0, assertCount: 0 };
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_BYTES) {
    errors.push(`${kind}.test.mjs exceeds 128 KiB limit.`);
  }
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.test(code)) errors.push(reason);
  }
  const importRegex = /\bimport\s+(?:[^'"]+from\s+)?['"]([^'"]+)['"]/gu;
  for (const match of code.matchAll(importRegex)) {
    const spec = match[1];
    if (!ALLOWED_IMPORTS.has(spec)) {
      errors.push(`Disallowed import "${spec}". Only node:test, node:assert/strict, and ./harness.mjs are allowed.`);
    }
  }
  if (/\bimport\s*\(/u.test(code)) {
    errors.push('Dynamic import() is forbidden in independent test scripts.');
  }
  let inventory;
  try { inventory = testInventory(code); }
  catch (error) {
    return { ok: false, errors: [...errors, 'Invalid test module: ' + error.message], testCount: 0, assertCount: 0 };
  }
  const { testCount, assertCount } = inventory;
  if (testCount < 1) errors.push(`${kind}.test.mjs must declare at least 1 test(...) case.`);
  if (assertCount < 1) errors.push(`${kind}.test.mjs must include real assert.* checks.`);
  return { ok: errors.length === 0, errors, ...inventory };
}

export function assertNoHttpRelaxation(previousScript, nextScript) {
  const prev = validateAcceptanceScript(previousScript, 'http');
  const next = validateAcceptanceScript(nextScript, 'http');
  if (!next.ok) throw new Error('Revised http.test.mjs failed validation: ' + next.errors.join(' '));
  const reason = prev.ok && droppedChecks(prev, next);
  if (reason) throw new Error('Revised http.test.mjs ' + reason + '. Test relaxation is forbidden.');
  return next;
}
