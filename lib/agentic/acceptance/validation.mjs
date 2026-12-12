import { createHash } from 'node:crypto';
import { nativeSpec, protectNativeAssertions } from './playwright-policy.mjs';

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

export const ACCEPTANCE_POLICY_VERSION = 'agentic-acceptance-playwright-v3';
export const ACCEPTANCE_POLICY_HASH = createHash('sha256').update(ACCEPTANCE_POLICY_VERSION).digest('hex');

function browserValidation(code, errors) {
  try {
    const { tests } = nativeSpec(code);
    const assertCount = [...tests.values()].reduce((sum, checks) => sum + checks.length, 0);
    return { ok: !errors.length, errors, testCount: tests.size, assertCount };
  } catch (err) {
    return { ok: false, errors: [...errors, err.message], testCount: 0, assertCount: 0 };
  }
}

export function validateAcceptanceScript(code, kind = 'http') {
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
  if (kind === 'browser') return browserValidation(code, errors);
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
  const testCount = (code.match(/\btest\s*\(/gu) || []).length;
  const assertCount = (code.match(/\bassert\s*\./gu) || []).length;
  if (testCount < 1) errors.push(`${kind}.test.mjs must declare at least 1 test(...) case.`);
  if (assertCount < 1) errors.push(`${kind}.test.mjs must include real assert.* checks.`);
  return { ok: errors.length === 0, errors, testCount, assertCount };
}

export function assertNoScriptRelaxation(previousScript, nextScript, kind) {
  const prev = validateAcceptanceScript(previousScript, kind);
  const next = validateAcceptanceScript(nextScript, kind);
  if (!next.ok) {
    throw new Error(`Revised ${kind}.test.mjs failed validation: ${next.errors.join(' ')}`);
  }
  if (kind === 'browser') {
    protectNativeAssertions(previousScript, nextScript);
    return next;
  }
  if (prev.ok && prev.testCount >= 3 && next.testCount < Math.ceil(prev.testCount * 0.5)) {
    throw new Error(`Revised ${kind}.test.mjs dropped too many test cases (${prev.testCount} -> ${next.testCount}); test relaxation is forbidden.`);
  }
  if (prev.ok && prev.assertCount >= 4 && next.assertCount < Math.max(2, Math.floor(prev.assertCount * 0.3))) {
    throw new Error(`Revised ${kind}.test.mjs sharply reduced assertions (${prev.assertCount} -> ${next.assertCount}); test relaxation is forbidden.`);
  }
  return next;
}
