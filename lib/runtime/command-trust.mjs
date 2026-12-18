import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { installedPython } from './python-installation.mjs';

const UNSAFE_SHELL_RE = /[;&|<>`$\r\n]/u;

const COMMAND_FINGERPRINT_KEYS = Object.freeze([
  'install',
  'build',
  'typecheck',
  'test',
  'e2e',
  'start',
  'cliEntry',
]);

function normalizeRepoKey(repoPath) {
  const resolved = path.resolve(String(repoPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Deterministic SHA-256 fingerprint over all executable commands declared in
 * `.taskflow/project.json`. Any edit invalidates prior approval (fail-closed).
 * @param {Record<string, any>|null|undefined} commands
 */
export function computeManifestCommandsFingerprint(commands) {
  const src = commands && typeof commands === 'object' ? commands : {};
  const canonical = {};
  for (const key of COMMAND_FINGERPRINT_KEYS) {
    canonical[key] = typeof src[key] === 'string' && src[key].trim() ? src[key].trim() : null;
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function tokenizeSafeCommand(raw) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) return null;
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Parse a user-approved custom command from `.taskflow/project.json` without
 * permitting shell chaining or subshell injection.
 * @param {string} commandText
 */
export async function parseTrustedCustomCommand(commandText) {
  const cmd = String(commandText || '').trim();
  if (!cmd) {
    return { ok: false, command: '', errorCode: 'missing_verify_command', error: '未指定要执行的命令。' };
  }
  if (UNSAFE_SHELL_RE.test(cmd)) {
    return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `命令包含非法 shell 控制字符：${cmd}` };
  }
  const tokens = tokenizeSafeCommand(cmd);
  if (!tokens || tokens.length === 0) {
    return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `命令引号未闭合或格式无效：${cmd}` };
  }
  const [bin, ...args] = tokens;
  const isWin = process.platform === 'win32';
  let executable = bin;
  let useShell = false;
  if (bin === 'node') {
    executable = process.execPath;
  } else if (/^python3?(?:\.exe)?$/iu.test(bin)) {
    executable = (await installedPython().catch(() => null)) || bin;
  } else if (isWin && ['npm', 'pnpm', 'yarn', 'npx', 'mvn'].includes(bin.toLowerCase())) {
    executable = `${bin}.cmd`;
    useShell = true;
  }
  return { ok: true, command: cmd, executable, args, useShell, trustedCustom: true };
}

function readTrustFile(filePath) {
  if (!existsSync(filePath)) return { version: 1, approvals: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.approvals && typeof parsed.approvals === 'object') {
      return { version: 1, approvals: { ...parsed.approvals } };
    }
  } catch { /* fall through to empty store */ }
  return { version: 1, approvals: {} };
}

function writeTrustFile(filePath, state) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * Persistent store of user-approved `.taskflow/project.json` command fingerprints.
 * @param {string} filePath
 */
export function openCommandTrustStore(filePath) {
  const resolvedPath = path.resolve(filePath);

  const getApproval = repoPath => {
    const state = readTrustFile(resolvedPath);
    return state.approvals[normalizeRepoKey(repoPath)] || null;
  };

  const approve = ({ repoPath, commands, fingerprint = null, approvedBy = 'local-owner' }) => {
    const currentFp = computeManifestCommandsFingerprint(commands);
    if (fingerprint && fingerprint !== currentFp) {
      throw Object.assign(
        new Error(`清单命令指纹不匹配（预期 ${String(fingerprint).slice(0, 12)}，实际 ${currentFp.slice(0, 12)}），拒绝授权。`),
        { status: 409, code: 'command_fingerprint_mismatch' },
      );
    }
    const state = readTrustFile(resolvedPath);
    const record = {
      repoPath: path.resolve(String(repoPath)),
      fingerprint: currentFp,
      approvedBy: String(approvedBy || 'local-owner'),
      approvedAt: new Date().toISOString(),
    };
    state.approvals[normalizeRepoKey(repoPath)] = record;
    writeTrustFile(resolvedPath, state);
    return record;
  };

  const isApproved = ({ repoPath, commands }) => {
    const currentFingerprint = computeManifestCommandsFingerprint(commands);
    const approval = getApproval(repoPath);
    if (!approval) {
      return { approved: false, reason: 'not_approved', currentFingerprint, approval: null };
    }
    if (approval.fingerprint !== currentFingerprint) {
      return { approved: false, reason: 'fingerprint_mismatch', currentFingerprint, approval };
    }
    return { approved: true, reason: 'matched', currentFingerprint, approval };
  };

  const revoke = repoPath => {
    const state = readTrustFile(resolvedPath);
    const key = normalizeRepoKey(repoPath);
    if (!Object.hasOwn(state.approvals, key)) return false;
    delete state.approvals[key];
    writeTrustFile(resolvedPath, state);
    return true;
  };

  return { getApproval, approve, isApproved, revoke };
}
