import { parse } from 'acorn';
import { lintGeneratedCode } from './review/eslint.mjs';

/** B-owned review entry; existing synchronous security auditor stays compatible. */
export async function runGeneratedCodeAudit(files, options) {
  return { ...runStaticAudit(files), lint: await lintGeneratedCode(files, options) };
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

function staticKey(node, computed = false) {
  if (node?.type === 'Literal') return node.value;
  if (!computed && node?.type === 'Identifier') return node.name;
  return undefined;
}

function memberKey(node) {
  return node?.type === 'MemberExpression' ? staticKey(node.property, node.computed) : undefined;
}

function isObjectMethod(node, object, method) {
  return memberKey(node) === method && node.object?.type === 'Identifier' && node.object.name === object;
}

function isDynamicExecution(node, name) {
  if (node?.type === 'Identifier') return node.name === name;
  return memberKey(node) === name && ['globalThis', 'window', 'self', 'global'].includes(node.object?.name);
}

function moduleSource(node) {
  if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)) {
    return literalString(node.source);
  }
  if (node.type === 'CallExpression' && node.callee?.name === 'require') return literalString(node.arguments[0]);
  return undefined;
}

function auditModuleReference(node, file, report) {
  const source = moduleSource(node);
  if (!source) return;
  if (['child_process', 'node:child_process'].includes(source)) {
    report(node, 'DANGEROUS_CALL', 'error', '禁止导入子进程执行模块。');
  } else if (file.startsWith('src/') && !['./', '../', 'node:'].some(prefix => source.startsWith(prefix))) {
    report(node, 'THIRD_PARTY_IMPORT', 'error', `禁止导入第三方依赖（${source}），请使用 node:* 内置模块或相对路径。`);
  }
}

function isStaticLiteral(node) {
  return node?.type === 'Literal' || (node?.type === 'TemplateLiteral' && node.expressions.length === 0);
}

function literalString(node) {
  if (!isStaticLiteral(node)) return undefined;
  const value = node.type === 'Literal' ? node.value : node.quasis[0].value.cooked;
  return typeof value === 'string' ? value : undefined;
}

function auditCall(node, report) {
  const { callee, arguments: args } = node;
  if (isDynamicExecution(callee, 'eval')) report(node, 'DANGEROUS_CALL', 'error', '禁止使用 eval 动态执行代码。');
  if (['exec', 'prepare'].includes(memberKey(callee))) {
    const sql = args[0];
    if (sql?.type === 'TemplateLiteral' && sql.expressions.length) {
      report(node, 'SQL_TEMPLATE_CONCAT', 'error', 'SQL 语句包含模板变量插值，请使用参数化占位符（?）。');
    }
    if (sql?.type === 'BinaryExpression' && sql.operator === '+') {
      report(node, 'SQL_STRING_CONCAT', 'error', 'SQL 语句使用 + 拼接，请使用参数化占位符（?）。');
    }
  }
  if (isObjectMethod(callee, 'document', 'write') && args.some(arg => !isStaticLiteral(arg))) {
    report(node, 'UNSAFE_DOM_HTML', 'warn', 'document.write 接收动态内容，请使用安全的 DOM API。');
  }
  return Number(isObjectMethod(callee, 'console', 'log'));
}

function secretBinding(node) {
  if (node.type === 'VariableDeclarator') return [staticKey(node.id), node.init];
  if (node.type === 'AssignmentExpression') return [memberKey(node.left) ?? staticKey(node.left), node.right];
  if (['Property', 'PropertyDefinition'].includes(node.type)) return [staticKey(node.key, node.computed), node.value];
  return [];
}

function looksLikeSecret(value) {
  if (!value || /^(?:sk-)?(?:example|placeholder|dummy|changeme|your[-_]|replace[-_]me|redacted|<|\$\{)/iu.test(value)) return false;
  if (value.startsWith('sk-')) return true;
  if (value.length < 16 || /^(?:x+|\*+|\.+)$/iu.test(value)) return false;
  const characters = [...value];
  const counts = new Map();
  for (const character of characters) counts.set(character, (counts.get(character) ?? 0) + 1);
  const proportions = [...counts.values()].map(count => count / characters.length);
  return -proportions.reduce((sum, probability) => sum + probability * Math.log2(probability), 0) >= 3.5;
}

function auditBindings(node, report) {
  if (node.type === 'AssignmentExpression' && ['innerHTML', 'outerHTML'].includes(memberKey(node.left)) && !isStaticLiteral(node.right)) {
    report(node, 'UNSAFE_DOM_HTML', 'warn', '动态 HTML 赋值可能导致脚本注入，请使用 textContent 或安全的 DOM API。');
  }
  const [key, initialValue] = secretBinding(node);
  if (typeof key === 'string' && /(?:api_?key|secret|password|token)$/iu.test(key) && looksLikeSecret(literalString(initialValue))) {
    report(node, 'HARDCODED_SECRET', 'error', '凭据字段含有疑似硬编码密钥，请通过运行环境注入。');
  }
}

const FUNCTION_TYPES = new Set(['FunctionExpression', 'FunctionDeclaration', 'ArrowFunctionExpression']);
const DECISION_TYPES = new Set(['IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement',
  'WhileStatement', 'DoWhileStatement', 'CatchClause', 'LogicalExpression', 'AssignmentPattern']);

function complexityIncrement(node) {
  if (DECISION_TYPES.has(node.type)) return 1;
  if (node.type === 'SwitchCase') return Number(Boolean(node.test));
  if (node.type === 'AssignmentExpression') return Number(['&&=', '||=', '??='].includes(node.operator));
  return Number(node.optional === true);
}

function finishFunctionAudit(node, complexity, report) {
  const lines = node.body.loc.end.line - node.body.loc.start.line + 1;
  if (complexity > 15) report(node, 'HIGH_COMPLEXITY', 'warn', `函数圈复杂度 ${complexity}（超过 15）。`);
  if (lines > 150) report(node, 'LONG_FUNCTION', 'warn', `函数体 ${lines} 行（超过 150 行）。`);
}

function astChildren(node) {
  return Object.values(node).flatMap(value => Array.isArray(value) ? value : [value])
    .filter(value => value && typeof value.type === 'string');
}

function auditAstNode(node, state, report) {
  auditModuleReference(node, state.file, report);
  auditBindings(node, report);
  if (node.type === 'CallExpression') state.consoleCalls += auditCall(node, report);
  if (node.type === 'NewExpression' && isDynamicExecution(node.callee, 'Function')) {
    report(node, 'DANGEROUS_CALL', 'error', '禁止使用 new Function 动态执行代码。');
  }
  if (node.type === 'CatchClause' && node.body.body.length === 0) {
    report(node, 'EMPTY_CATCH', 'warn', '发现裸空 catch {}，应记录错误或返回清晰的失败响应。');
  }
}

function walkAuditAst(node, state, report) {
  auditAstNode(node, state, report);
  let complexity = complexityIncrement(node);
  for (const child of astChildren(node)) complexity += walkAuditAst(child, state, report);
  if (!FUNCTION_TYPES.has(node.type)) return complexity;
  finishFunctionAudit(node, complexity + 1, report);
  return 0;
}

function auditJsFile(file, content, pushFinding) {
  const report = (node, ruleId, severity, message) => pushFinding({ ruleId, severity, file, line: node.loc?.start?.line ?? node.loc?.line ?? 1, message });
  const options = /** @type {const} */ ({ ecmaVersion: 'latest', locations: true });
  let ast;
  try {
    ast = parse(content, { ...options, sourceType: 'module' });
  } catch (moduleError) {
    try {
      ast = parse(content, { ...options, sourceType: 'script' });
    } catch (scriptError) {
      const error = /\.cjs$/u.test(file) ? scriptError : moduleError;
      report(error, 'PARSE_ERROR', 'error', `JavaScript 解析失败：${error.message}`);
      return;
    }
  }
  const state = { file, consoleCalls: 0 };
  walkAuditAst(ast, state, report);
  if (state.consoleCalls > 5) report(ast, 'EXCESSIVE_CONSOLE_LOG', 'warn', `文件内有 ${state.consoleCalls} 处 console.log 调试输出（超过 5 处）。`);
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

function auditSourceFile(p, content, loc, pushFinding) {
  if (loc > 400) {
    pushFinding({
      ruleId: 'FILE_TOO_LONG',
      severity: 'warn',
      file: p,
      line: 401,
      message: `单文件共 ${loc} 行（超过 400 行阈值），建议按职责拆分模块以降低维护复杂度。`,
    });
  }
  if (/\.(?:m?js|cjs)$/u.test(p)) auditJsFile(p, content, pushFinding);
  if (/\.html?$/u.test(p)) auditHtmlFile(p, content, pushFinding);
  if (/\.css$/u.test(p)) auditCssFile(p, content, pushFinding);
}

/**
 * Zero-LLM deterministic static code quality & SDL security auditor.
 * Scans candidate workspace files (`src/**`, `public/**`, plus size accounting for `tests/**`).
 */
export function runStaticAudit(files = []) {
  const list = Array.isArray(files) ? files : [];
  const findings = [];
  const fileMetrics = [];
  let totalLoc = 0;
  let totalSloc = 0;
  let testLoc = 0;
  let testSloc = 0;
  let maxFileLines = 0;
  let maxFilePath = null;

  const pushFinding = ({ ruleId, severity, file, line, message }) => {
    findings.push({ ruleId, severity, file, line: line || 1, message });
  };

  for (const file of list) {
    if (!file || typeof file.path !== 'string') continue;
    const p = file.path.replace(/\\/gu, '/');
    const content = String(file.content ?? '');
    const { loc, sloc } = countLines(content);

    if (p.startsWith('tests/')) {
      testLoc += loc;
      testSloc += sloc;
      continue;
    }
    if (!p.startsWith('src/') && !p.startsWith('public/')) {
      continue;
    }

    totalLoc += loc;
    totalSloc += sloc;
    fileMetrics.push({ path: p, loc, sloc });
    if (loc > maxFileLines) {
      maxFileLines = loc;
      maxFilePath = p;
    }
    auditSourceFile(p, content, loc, pushFinding);
  }

  const errorCount = findings.filter(f => f.severity === 'error').length;
  const warnCount = findings.filter(f => f.severity === 'warn').length;
  const kloc = round4(totalSloc / 1000);

  return {
    passed: errorCount === 0,
    metrics: {
      totalFiles: fileMetrics.length,
      totalLoc,
      totalSloc,
      kloc,
      testLoc,
      testSloc,
      testToCodeRatio: totalSloc > 0 ? round2(testSloc / totalSloc) : 0,
      maxFileLines,
      maxFilePath,
      fileMetrics,
    },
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
