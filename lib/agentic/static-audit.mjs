import { lintGeneratedCode } from './review/eslint.mjs';

/** B-owned review entry; existing synchronous security auditor stays compatible. */
export async function runGeneratedCodeAudit(files, options = {}) {
  return { ...runStaticAudit(files, options), lint: await lintGeneratedCode(files, options) };
}

const round2 = value => Number(Number(value).toFixed(2));
const round4 = value => Number(Number(value).toFixed(4));

function countLines(content) {
  const lines = String(content || '').replace(/\r\n/gu, '\n').split('\n');
  let sloc = 0;
  let inBlockComment = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('<!--')) continue;
    sloc += 1;
  }
  return { loc: lines.length, sloc };
}

function lineNumberAt(content, index) {
  return String(content || '').slice(0, index).split('\n').length;
}

function auditJsFile(p, content, pushFinding, allowThirdPartyImports = false) {
  // 1. SQL template literal interpolation inside .exec() or .prepare()
  const sqlRe = /\.(?:exec|prepare)\s*\(\s*`[^`]*\$\{[^}]+\}[^`]*`/gu;
  let m;
  while ((m = sqlRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'SQL_TEMPLATE_CONCAT',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: '疑似在 SQL 语句中直接拼接模板变量（${...}），请改用参数化占位符（?）防止 SQL 注入。',
    });
  }

  // 2. Dangerous dynamic execution / host shell invocation
  const dangerRe = /\b(?:eval\s*\(|new\s+Function\s*\(|child_process\b)/gu;
  while ((m = dangerRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'DANGEROUS_CALL',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: `禁止使用危险调用或进程执行模块（${m[0].trim()}）。`,
    });
  }

  // 3. Bare empty catch blocks swallowing errors silently
  const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/gu;
  while ((m = emptyCatchRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'EMPTY_CATCH',
      severity: 'warn',
      file: p,
      line: lineNumberAt(content, m.index),
      message: '发现裸空 catch {} 吞异常，应记录错误或返回清晰结构化失败响应。',
    });
  }

  // 4. Excessive console.log statements
  const consoleMatches = content.match(/\bconsole\.log\s*\(/gu) || [];
  if (consoleMatches.length > 5) {
    pushFinding({
      ruleId: 'EXCESSIVE_CONSOLE_LOG',
      severity: 'warn',
      file: p,
      line: 1,
      message: `文件内残留 ${consoleMatches.length} 处 console.log 调试输出（建议 <= 5 处）。`,
    });
  }

  // 5. Third-party non-builtin imports inside src/**
  if (!allowThirdPartyImports && p.startsWith('src/')) {
    const importRe = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gmu;
    while ((m = importRe.exec(content)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('node:')) {
        pushFinding({
          ruleId: 'THIRD_PARTY_IMPORT',
          severity: 'error',
          file: p,
          line: lineNumberAt(content, m.index),
          message: `禁止导入非 Node.js 内置第三方依赖（"${spec}"），请仅使用 node:* 内置模块或相对路径模块。`,
        });
      }
    }
  }
}

function auditHtmlFile(p, content, pushFinding) {
  // 1. Inline <script> blocks (without src attribute and non-empty body)
  const inlineScriptRe = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/giu;
  let m;
  while ((m = inlineScriptRe.exec(content)) !== null) {
    if (m[1].trim()) {
      pushFinding({
        ruleId: 'CSP_INLINE_SCRIPT',
        severity: 'error',
        file: p,
        line: lineNumberAt(content, m.index),
        message: '检测到内联 <script> 代码块，违反严格 CSP（script-src self），请移至外部 .js 文件。',
      });
    }
  }

  // 2. Inline event handlers (onclick=, onsubmit=, etc.)
  const inlineHandlerRe = /\bon(?:click|submit|change|input|load|error|keydown|keyup)\s*=\s*['"]/giu;
  while ((m = inlineHandlerRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'CSP_INLINE_HANDLER',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: `检测到内联事件处理器（${m[0].trim()}），违反严格 CSP，请改用 addEventListener 绑定。`,
    });
  }

  // 3. External CDN script/stylesheet links
  const extUrlRe = /<(?:script|link)\b[^>]+(?:src|href)\s*=\s*['"](https?:\/\/(?!(?:127\.0\.0\.1|localhost)\b)[^'"]+)['"]/giu;
  while ((m = extUrlRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'CSP_EXTERNAL_CDN',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: `检测到外网资源引用（${m[1]}），沙盒运行无外网且违反严格 CSP，请使用本地资源。`,
    });
  }
}

function auditCssFile(p, content, pushFinding) {
  const extCssRe = /@import\s+(?:url\()?['"]?(https?:\/\/(?!(?:127\.0\.0\.1|localhost)\b)[^'"\)\s]+)/giu;
  let m;
  while ((m = extCssRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'CSP_EXTERNAL_CDN',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: `CSS 中禁止引用外网样式表（${m[1]}）。`,
    });
  }
}

function auditPythonFile(p, content, pushFinding) {
  const pyDangerRe = /\b(?:eval\s*\(|exec\s*\(|subprocess\.[A-Za-z_]+\s*\([^)]*shell\s*=\s*True)/gu;
  let m;
  while ((m = pyDangerRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'PY_DANGEROUS_CALL',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: `禁止使用不安全的 Python 动态执行或 shell=True 调用（${m[0].trim()}）。`,
    });
  }
  const pySqlRe = /\.execute\s*\(\s*f['"][^'"]*\{[^}]+\}/gu;
  while ((m = pySqlRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'SQL_TEMPLATE_CONCAT',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: '疑似在 Python SQL 查询中使用 f-string 拼接变量，请改用参数化占位符。',
    });
  }
}

function auditGoFile(p, content, pushFinding) {
  const goSqlRe = /\.(?:Query|Exec)(?:Context)?\s*\(\s*fmt\.Sprintf\s*\(/gu;
  let m;
  while ((m = goSqlRe.exec(content)) !== null) {
    pushFinding({
      ruleId: 'SQL_TEMPLATE_CONCAT',
      severity: 'error',
      file: p,
      line: lineNumberAt(content, m.index),
      message: '疑似在 Go SQL 查询中直接使用 fmt.Sprintf 拼接语句，请改用参数化查询。',
    });
  }
}

function auditSourceFile(p, content, loc, pushFinding, auditRules = null) {
  if (loc > 400) {
    pushFinding({
      ruleId: 'FILE_TOO_LONG',
      severity: 'warn',
      file: p,
      line: 401,
      message: `单文件共 ${loc} 行（超过 400 行阈值），建议按职责拆分模块以降低维护复杂度。`,
    });
  }
  const allowThirdParty = Boolean(auditRules?.allowThirdPartyImports);
  if (/\.(?:m?js|cjs|tsx?)$/u.test(p)) auditJsFile(p, content, pushFinding, allowThirdParty);
  if (/\.py$/u.test(p)) auditPythonFile(p, content, pushFinding);
  if (/\.go$/u.test(p)) auditGoFile(p, content, pushFinding);
  if (/\.html?$/u.test(p)) auditHtmlFile(p, content, pushFinding);
  if (/\.css$/u.test(p)) auditCssFile(p, content, pushFinding);
}

function isAuditedTest(p) {
  return /^Assets\/Tests\/.+\.cs$/iu.test(p) || p.startsWith('tests/') || /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(p) ||
    /(?:^|\/)test_[^/]+\.py$/iu.test(p) || /_test\.go$/u.test(p);
}

function summarizeAuditMetrics(fileMetrics, totals, maxFile) {
  const { totalLoc, totalSloc, testLoc, testSloc } = totals;
  return {
    totalFiles: fileMetrics.length,
    totalLoc,
    totalSloc,
    kloc: round4(totalSloc / 1000),
    testLoc,
    testSloc,
    testToCodeRatio: totalSloc > 0 ? round2(testSloc / totalSloc) : 0,
    maxFileLines: maxFile.lines,
    maxFilePath: maxFile.path,
    fileMetrics,
  };
}

function processAuditedFile(file, totals, fileMetrics, maxFile, pushFinding, auditRules) {
  if (!file || typeof file.path !== 'string') return;
  const p = file.path.replace(/\\/gu, '/');
  if (/(?:^|\/)(?:\.git|\.taskflow|node_modules|dist|build)\//iu.test(p)) return;
  const test = isAuditedTest(p);
  if (!test && !/\.(?:m?js|cjs|tsx?|jsx|py|go|cs|rs|java|html?|css|vue|svelte)$/iu.test(p)) return;
  const content = String(file.content ?? '');
  const { loc, sloc } = countLines(content);

  if (test) {
    totals.testLoc += loc;
    totals.testSloc += sloc;
    return;
  }


  totals.totalLoc += loc;
  totals.totalSloc += sloc;
  fileMetrics.push({ path: p, loc, sloc });
  if (loc > maxFile.lines) {
    maxFile.lines = loc;
    maxFile.path = p;
  }
  auditSourceFile(p, content, loc, pushFinding, auditRules);
}

/**
 * Zero-LLM deterministic static code quality & SDL security auditor.
 * Scans candidate workspace files (`src/**`, `public/**`, plus size accounting for `tests/**`).
 */
export function runStaticAudit(files = [], options = {}) {
  const auditRules = options?.stackProfile?.auditRules ?? options?.auditRules ?? null;
  const list = Array.isArray(files) ? files : [];
  const findings = [];
  const fileMetrics = [];
  const totals = { totalLoc: 0, totalSloc: 0, testLoc: 0, testSloc: 0 };
  const maxFile = { lines: 0, path: null };

  const pushFinding = ({ ruleId, severity, file, line, message }) => {
    findings.push({ ruleId, severity, file, line: line || 1, message });
  };

  for (const file of list) {
    processAuditedFile(file, totals, fileMetrics, maxFile, pushFinding, auditRules);
  }

  const errorCount = findings.filter(f => f.severity === 'error').length;
  const warnCount = findings.filter(f => f.severity === 'warn').length;

  return {
    passed: errorCount === 0,
    metrics: summarizeAuditMetrics(fileMetrics, totals, maxFile),
    findings,
    errorCount,
    warnCount,
  };
}

const zeroDefault = value => value ?? 0;

function buildAuditHeaderLines(audit, m, attempt) {
  const errorCount = zeroDefault(audit?.errorCount);
  const warnCount = zeroDefault(audit?.warnCount);
  const verdict = audit?.passed ? '`PASS`（零阻塞规范违规）' : `\`FAIL\`（${errorCount} 项严重违规）`;
  return [
    `# 静态代码规范与 SDL 安全扫描报告（第 ${attempt} 轮）`,
    '',
    `- **扫描结论**：${verdict}`,
    `- **规模度量（WPS）**：业务文件 \`${zeroDefault(m.totalFiles)}\` 个，总行 LOC \`${zeroDefault(m.totalLoc)}\`，有效行 SLOC \`${zeroDefault(m.totalSloc)}\`（\`${zeroDefault(m.kloc)} KLOC\`），单文件最大 \`${zeroDefault(m.maxFileLines)}\` 行（\`${m.maxFilePath || '—'}\`）`,
    `- **测试代码规模**：测试有效行 \`${zeroDefault(m.testSloc)}\` SLOC（测试代码比 \`${zeroDefault(m.testToCodeRatio)}\`）`,
    `- **检出统计**：严重违规（error）\`${errorCount}\` 项，规范警示（warn）\`${warnCount}\` 项`,
  ];
}

function buildAuditFindingsLines(findings) {
  if (!findings.length) {
    return ['- 零违规检出：未发现 SQL 模板拼接、内联脚本、外网资源引用、危险调用或裸空 catch。', ''];
  }
  const rows = findings.map(
    f => `| \`${f.severity.toUpperCase()}\` | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${String(f.message).replace(/\|/gu, '\\|')} |`,
  );
  return ['| 级别 | 规则编号 | 文件与行号 | 说明 |', '| --- | --- | --- | --- |', ...rows, ''];
}

// Keep the complete scan in its artifact. Route a bounded set of actionable
// diagnostics to Dev, never a previous pass or the contents of a source file.
export function staticBlockers(audit) {
  return (audit?.findings ?? []).filter(f => f.severity === 'error').slice(0, 12)
    .map(({ ruleId, severity, file, line, message }) => ({ ruleId, severity, file, line, message }));
}

export function renderStaticAuditMarkdown(audit, { attempt = 1 } = {}) {
  const m = audit?.metrics ?? {};
  const findings = audit?.findings ?? [];
  const lines = [
    ...buildAuditHeaderLines(audit, m, attempt),
    '',
    '## 一、各文件规模清单',
    '',
    '| 文件路径 | 总行数 (LOC) | 有效行数 (SLOC) |',
    '| --- | --- | --- |',
    ...(m.fileMetrics || []).map(f => `| \`${f.path}\` | ${f.loc} | ${f.sloc} |`),
    '',
    '## 二、静态规则检出明细',
    '',
    ...buildAuditFindingsLines(findings),
  ];
  return lines.join('\n');
}
