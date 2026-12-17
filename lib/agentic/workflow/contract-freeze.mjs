import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { execControlledCommand } from '../../runtime/project-adapter.mjs';

const sha256 = text => createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

async function hashContractFiles(workspace, contractFiles) {
  const entries = [];
  const blockers = [];
  const sorted = [...new Set((contractFiles || []).map(f => String(f || '').trim()).filter(Boolean))].sort();
  for (const relPath of sorted) {
    const absPath = path.resolve(workspace, relPath);
    if (!existsSync(absPath)) {
      blockers.push(`公共契约文件缺失：${relPath}`);
      continue;
    }
    const content = await readFile(absPath, 'utf8');
    if (!content.trim()) {
      blockers.push(`公共契约文件为空：${relPath}`);
      continue;
    }
    entries.push({ path: relPath, sha256: sha256(content), bytes: Buffer.byteLength(content, 'utf8') });
  }
  const contractHash = entries.length ? sha256(JSON.stringify(entries)) : null;
  return { entries, contractHash, blockers };
}

async function runContractChecks(workspace, checkCommands, options) {
  const checks = [];
  const blockers = [];
  for (const command of checkCommands || []) {
    const res = await execControlledCommand(workspace, command, options);
    checks.push({ command, ok: res.ok, exitCode: res.exitCode, stderr: res.stderr.slice(0, 400) });
    if (!res.ok) blockers.push(`契约编译/校验失败（${command}）：${res.stderr || `exit ${res.exitCode}`}`);
  }
  return { checks, blockers };
}

/**
 * Freeze shared cross-module / cross-tier contracts (OpenAPI, shared TS types, SQL schema, error codes)
 * and run executable compilation/validation checks BEFORE unlocking parallel workers.
 * @param {any} options
 */
export async function freezeAndVerifyPublicContract({
  workspace,
  contractFiles = [],
  checkCommands = [],
  runCommand = null,
  signal = null,
  timeoutMs = 60_000,
} = {}) {
  const root = path.resolve(workspace || process.cwd());
  const fileCheck = await hashContractFiles(root, contractFiles);
  if (fileCheck.entries.length === 0 && fileCheck.blockers.length === 0) {
    fileCheck.blockers.push('未声明任何公共契约文件，无法冻结并行开发基线');
  }
  const cmdCheck = fileCheck.blockers.length === 0
    ? await runContractChecks(root, checkCommands, { runCommand, signal, timeoutMs })
    : { checks: [], blockers: [] };
  const blockers = [...fileCheck.blockers, ...cmdCheck.blockers];
  return {
    frozen: blockers.length === 0 && Boolean(fileCheck.contractHash),
    contractHash: blockers.length === 0 ? fileCheck.contractHash : null,
    files: fileCheck.entries,
    checks: cmdCheck.checks,
    blockers,
    frozenAt: new Date().toISOString(),
  };
}
