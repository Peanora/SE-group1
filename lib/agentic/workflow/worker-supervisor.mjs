const PLACEHOLDER_RE = /(?:\/\/|\/\*|#|<!--)\s*(?:TODO|FIXME|XXX)\b|NotImplementedError|throw\s+new\s+Error\s*\(\s*['"`](?:not\s+implemented|todo|stub)/iu;

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

function isSubfolderRelocation(cleanTarget, allowed) {
  const allowedSlash = allowed.lastIndexOf('/');
  const targetSlash = cleanTarget.lastIndexOf('/');
  if (allowedSlash <= 0 || targetSlash <= allowedSlash) return false;
  const allowedDir = allowed.slice(0, allowedSlash);
  const targetDir = cleanTarget.slice(0, targetSlash);
  return targetDir.startsWith(`${allowedDir}/`) && cleanTarget.slice(targetSlash + 1) === allowed.slice(allowedSlash + 1);
}

function isWithinAllowedPaths(targetPath, allowedPaths) {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return true;
  const clean = normalizePath(targetPath);
  return allowedPaths.some(raw => {
    const allowed = normalizePath(raw);
    return clean === allowed || clean.startsWith(`${allowed}/`) || isSubfolderRelocation(clean, allowed);
  });
}

function detectPlaceholderLines(diffText) {
  const added = String(diffText || '')
    .split(/\r?\n/u)
    .filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => line.slice(1));
  return added.filter(line => PLACEHOLDER_RE.test(line)).slice(0, 5);
}

function checkDiffAndScope(task, touchedPaths, diffText, frozenTestPaths, violations) {
  const cleanTouched = (touchedPaths || []).map(normalizePath).filter(Boolean);
  if (cleanTouched.length === 0 || !String(diffText || '').trim()) {
    violations.push({ code: 'no_effective_diff', severity: 'blocking', detail: '员工汇报完成，但未产生实际源码改动' });
  }
  const placeholders = detectPlaceholderLines(diffText);
  if (placeholders.length > 0) {
    violations.push({ code: 'placeholder_only', severity: 'blocking', detail: `改动包含占位/未实现代码：${placeholders[0].trim()}` });
  }
  const frozenSet = new Set((frozenTestPaths || []).map(normalizePath));
  const tampered = cleanTouched.filter(p => frozenSet.has(p));
  if (tampered.length > 0) {
    violations.push({ code: 'frozen_test_tampering', severity: 'blocking', detail: `试图修改冻结测试文件：${tampered.join(', ')}` });
  }
  const outOfScope = cleanTouched.filter(p => !isWithinAllowedPaths(p, task && task.writePaths));
  if (outOfScope.length > 0) {
    violations.push({ code: 'out_of_scope_write', severity: 'blocking', detail: `越界修改了非归属文件：${outOfScope.join(', ')}` });
  }
}

function checkVerificationAndHealth(verificationRun, toolFailures, idleMs, maxIdleMs, violations) {
  if (!verificationRun || verificationRun.executed !== true) {
    violations.push({ code: 'unverified_submission', severity: 'blocking', detail: '未运行验证命令即提交完成' });
  } else if (verificationRun.ok !== true) {
    violations.push({ code: 'last_verification_failed', severity: 'blocking', detail: '最后一次验证命令仍处于失败状态' });
  }
  if (Number(toolFailures || 0) >= 3) {
    violations.push({ code: 'tool_failure_loop', severity: 'warn', detail: `工具连续失败 ${toolFailures} 次` });
  }
  if (Number.isFinite(idleMs) && Number.isFinite(maxIdleMs) && idleMs > maxIdleMs) {
    violations.push({ code: 'worker_stalled', severity: 'blocking', detail: `工作线程超过 ${maxIdleMs}ms 无进展响应` });
  }
}

function chooseRecommendedAction(violations) {
  if (violations.some(v => v.code === 'frozen_test_tampering')) return 'quarantine_and_reject';
  if (violations.some(v => v.code === 'out_of_scope_write')) return 'rollback_and_rescope';
  if (violations.some(v => v.code === 'worker_stalled')) return 'split_or_reassign';
  if (violations.some(v => v.code === 'no_effective_diff' || v.code === 'placeholder_only')) return 'reject_and_recall';
  if (violations.some(v => v.code === 'unverified_submission' || v.code === 'last_verification_failed')) return 'require_verification';
  if (violations.length > 0) return 'add_readonly_diagnostician';
  return 'accept';
}

/**
 * Deterministic evidence-based worker supervision inspecting real diffs,
 * write boundaries, frozen tests, verification execution, and stall telemetry.
 * @param {any} [input]
 */
export function inspectWorkerOutput(input = {}) {
  const {
    task = null,
    touchedPaths = [],
    diffText = '',
    verificationRun = null,
    frozenTestPaths = [],
    toolFailures = 0,
    idleMs = 0,
    maxIdleMs = 300_000,
  } = input;

  const violations = [];
  checkDiffAndScope(task, touchedPaths, diffText, frozenTestPaths, violations);
  checkVerificationAndHealth(verificationRun, toolFailures, idleMs, maxIdleMs, violations);

  const hasBlocking = violations.some(v => v.severity === 'blocking');
  const severity = hasBlocking ? 'blocking' : (violations.length > 0 ? 'warn' : 'clean');
  return {
    ok: !hasBlocking,
    severity,
    violations,
    recommendedAction: chooseRecommendedAction(violations),
  };
}
