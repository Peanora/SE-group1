import { parse } from 'acorn';
import { collectLoginExpectations } from './login-contract.mjs';
import path from 'node:path';
import { foldWritePath } from './parallel-plan.mjs';

const JS_MODULE_RE = /\.(?:mjs|js)$/u;

function collectPatternIdentifiers(node, names) {
  if (!node) return;
  if (node.type === 'Identifier') names.add(node.name);
  else if (node.type === 'AssignmentPattern') collectPatternIdentifiers(node.left, names);
  else if (node.type === 'RestElement') collectPatternIdentifiers(node.argument, names);
  else if (node.type === 'ArrayPattern') node.elements.forEach(el => collectPatternIdentifiers(el, names));
  else if (node.type === 'ObjectPattern') {
    node.properties.forEach(p => collectPatternIdentifiers(p.type === 'RestElement' ? p.argument : p.value, names));
  }
}

function collectNamedExportNode(node, names) {
  const decl = node.declaration;
  if (decl?.id?.name) names.add(decl.id.name);
  else if (decl?.type === 'VariableDeclaration') {
    decl.declarations.forEach(d => collectPatternIdentifiers(d.id, names));
  }
  for (const spec of node.specifiers ?? []) {
    const exported = spec.exported?.name ?? spec.exported?.value;
    if (exported) names.add(exported);
  }
}

function collectEsmExports(ast) {
  const names = new Set();
  let hasWildcard = false;
  for (const node of ast.body) {
    if (node.type === 'ExportDefaultDeclaration') names.add('default');
    else if (node.type === 'ExportAllDeclaration') hasWildcard = true;
    else if (node.type === 'ExportNamedDeclaration') collectNamedExportNode(node, names);
  }
  return { names, hasWildcard };
}

function syntaxIssue(file, err) {
  return {
    code: 'syntax_error',
    severity: 'error',
    file: file.path,
    line: err?.loc?.line ?? 1,
    message: `Syntax error: ${err?.message || 'parse failed'}`,
  };
}

function parseSingleJsFile(file, astByPath, exportsByPath, syntaxIssues) {
  try {
    const ast = parse(file.content, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    astByPath.set(file.path, ast);
    exportsByPath.set(file.path, collectEsmExports(ast));
    return;
  } catch (err) {
    if (!file.path.startsWith('public/')) {
      syntaxIssues.push(syntaxIssue(file, err));
      return;
    }
  }
  try {
    parse(file.content, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch (scriptErr) {
    syntaxIssues.push(syntaxIssue(file, scriptErr));
  }
}

function parseJsFiles(files) {
  const astByPath = new Map();
  const exportsByPath = new Map();
  const syntaxIssues = [];
  for (const file of files) {
    if (JS_MODULE_RE.test(file.path)) parseSingleJsFile(file, astByPath, exportsByPath, syntaxIssues);
  }
  return { astByPath, exportsByPath, syntaxIssues };
}

function resolveImportCandidate(fromPath, source, fileSet) {
  const raw = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), source));
  if (fileSet.has(raw)) return raw;
  for (const ext of ['.mjs', '.js']) {
    if (!raw.endsWith(ext) && fileSet.has(raw + ext)) return raw + ext;
  }
  return raw;
}

function checkImportSpecifiers({ filePath, line, source, resolved, specifiers, targetExports, issues }) {
  const available = [...targetExports.names].sort();
  for (const spec of specifiers) {
    if (spec.type === 'ImportDefaultSpecifier' && !targetExports.names.has('default')) {
      issues.push({
        code: 'missing_default_export',
        severity: 'error',
        file: filePath,
        line,
        target: resolved,
        availableExports: available,
        message: `Imports default from "${source}", but ${resolved} exports [${available.join(', ') || 'none'}].`,
      });
      continue;
    }
    const imported = spec.type === 'ImportSpecifier' ? spec.imported?.name : null;
    if (imported && !targetExports.names.has(imported)) {
      issues.push({
        code: 'missing_named_export',
        severity: 'error',
        file: filePath,
        line,
        target: resolved,
        imported,
        availableExports: available,
        message: `Imports "${imported}" from "${source}", but ${resolved} exports [${available.join(', ') || 'none'}].`,
      });
    }
  }
}

function checkRelativeImportNode(filePath, node, { fileSet, futureSet, exportsByPath, issues }) {
  const source = node.source?.value;
  if (typeof source !== 'string' || (!source.startsWith('./') && !source.startsWith('../'))) return;
  const resolved = resolveImportCandidate(filePath, source, fileSet);
  const line = node.loc?.start?.line ?? 1;

  if (!fileSet.has(resolved)) {
    if (!futureSet.has(foldWritePath(resolved))) {
      issues.push({
        code: 'missing_import_target',
        severity: 'error',
        file: filePath,
        line,
        target: resolved,
        message: `Imports "${source}" (${resolved}), which does not exist in merged workspace.`,
      });
    }
    return;
  }

  const targetExports = exportsByPath.get(resolved);
  if (!targetExports || targetExports.hasWildcard) return;
  checkImportSpecifiers({ filePath, line, source, resolved, specifiers: node.specifiers ?? [], targetExports, issues });
}

function normalizeApiRoutePattern(raw) {
  return String(raw || '')
    .split('?')[0]
    .replace(/\$\{[^}]+\}/gu, ':param')
    .replace(/\/:[A-Za-z_][\w-]*/gu, '/:param')
    .replace(/\/\{[^}]+\}/gu, '/:param')
    .replace(/\/+$/u, '') || '/';
}

function routeMatchesDefined(fetched, definedRoutes) {
  if (definedRoutes.has(fetched)) return true;
  const fetchedSegs = fetched.split('/').filter(Boolean);
  for (const defined of definedRoutes) {
    const defSegs = defined.split('/').filter(Boolean);
    if (defSegs.length !== fetchedSegs.length) continue;
    const allMatch = defSegs.every((seg, idx) => seg === fetchedSegs[idx] || seg === ':param' || fetchedSegs[idx] === ':param');
    if (allMatch) return true;
  }
  return false;
}

function collectApiRouteHints(files, futureSet) {
  const backendFiles = files.filter(f => /^(?:src|app)\//u.test(f.path) && /\.(?:mjs|js|ts|py|go|rs|java)$/u.test(f.path));
  const frontendFiles = files.filter(f => /^public\//u.test(f.path) && /\.(?:mjs|js|html)$/u.test(f.path));
  if (!backendFiles.length || !frontendFiles.length) return [];
  if (futureSet.has('src/app.mjs')) return [];

  const definedRoutes = new Set();
  for (const file of backendFiles) {
    for (const match of file.content.matchAll(/["'`](\/api\/[\w./:${}-]*)["'`]/gu)) {
      definedRoutes.add(normalizeApiRoutePattern(match[1]));
    }
  }
  if (!definedRoutes.size) return [];

  const hints = [];
  const seen = new Set();
  for (const file of frontendFiles) {
    for (const match of file.content.matchAll(/fetch\s*\(\s*[`'"]([^`'"]+)[`'"]/gu)) {
      const rawUrl = match[1];
      if (!rawUrl.startsWith('/api/')) continue;
      const normalized = normalizeApiRoutePattern(rawUrl);
      if (routeMatchesDefined(normalized, definedRoutes)) continue;
      const key = `${file.path}:${normalized}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push({
        code: 'unmatched_frontend_route',
        severity: 'advisory',
        file: file.path,
        route: normalized,
        message: `Frontend fetches "${rawUrl}" (${normalized}), not found in currently merged backend route literals.`,
      });
    }
  }
  return hints;
}

function checkPythonLocalImports(files, issues) {
  const pyFiles = files.filter(f => f.path.endsWith('.py'));
  if (pyFiles.length < 2) return;
  const byModule = new Map();
  for (const file of pyFiles) {
    const modName = file.path.replace(/\.py$/u, '').replace(/\//gu, '.');
    const shortName = path.posix.basename(file.path, '.py');
    const defs = new Set();
    for (const m of file.content.matchAll(/^(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/gmu)) defs.add(m[1]);
    for (const m of file.content.matchAll(/^([A-Za-z_]\w*)\s*=/gmu)) defs.add(m[1]);
    byModule.set(modName, { path: file.path, defs });
    if (!byModule.has(shortName)) byModule.set(shortName, { path: file.path, defs });
  }
  for (const file of pyFiles) {
    for (const m of file.content.matchAll(/^from\s+\.?([A-Za-z_][\w.]*)\s+import\s+([A-Za-z0-9_,\s]+)/gmu)) {
      const target = byModule.get(m[1]);
      if (!target || target.path === file.path) continue;
      const importedNames = m[2].split(',').map(s => s.trim().split(/\s+as\s+/u)[0]?.trim()).filter(Boolean);
      for (const name of importedNames) {
        if (name !== '*' && !target.defs.has(name)) {
          issues.push({
            code: 'missing_python_symbol',
            severity: 'error',
            file: file.path,
            target: target.path,
            imported: name,
            availableExports: [...target.defs].sort().slice(0, 12),
            message: `Python import "${name}" from "${m[1]}" (${target.path}) not found in target definitions.`,
          });
        }
      }
    }
  }
}

const AUTH_HEADER_USAGE_RE = /(?:['"`]?authorization['"`]?\s*:|headers\s*\.\s*authorization\b|headers\s*\[\s*['"`]authorization['"`]\s*\]|\bBearer\s+\$?\{?)/iu;
const SECURE_COOKIE_RE = /(?:set-cookie|app_[A-Za-z0-9_-]+\s*=)[^\n]{0,160};\s*secure\b/iu;

function collectAuthContractHints(files) {
  const hints = [];
  for (const file of files) {
    if (!JS_MODULE_RE.test(file.path) || !/^(?:src|public)\//u.test(file.path)) continue;
    if (AUTH_HEADER_USAGE_RE.test(file.content)) {
      hints.push({
        code: 'sandbox_strips_authorization_header',
        severity: 'advisory',
        file: file.path,
        message: 'Uses Authorization/Bearer header, which the protected sandbox proxy strips (only content-type, accept, and app_* Cookie headers are forwarded). Use app_* HttpOnly cookies instead.',
      });
    }
    if (file.path.startsWith('src/') && SECURE_COOKIE_RE.test(file.content)) {
      hints.push({
        code: 'cookie_secure_flag_on_http',
        severity: 'advisory',
        file: file.path,
        message: 'Sets Secure attribute on a session cookie; local sandbox runs over plain http://127.0.0.1 so browsers will not send Secure cookies back. Remove Secure and keep HttpOnly; Path=/; SameSite=Lax.',
      });
    }
  }
  return hints;
}

const CUSTOM_EVENT_DISPATCH_RE = /new\s+CustomEvent\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;
const CUSTOM_EVENT_LISTEN_RE = /addEventListener\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;

function collectEventContractHints(files) {
  const listened = new Set();
  const dispatched = [];
  for (const file of files) {
    if (!JS_MODULE_RE.test(file.path) || !file.path.startsWith('public/')) continue;
    for (const m of file.content.matchAll(CUSTOM_EVENT_LISTEN_RE)) listened.add(m[1]);
    for (const m of file.content.matchAll(CUSTOM_EVENT_DISPATCH_RE)) dispatched.push({ file: file.path, event: m[1] });
  }
  const hints = [];
  const seen = new Set();
  for (const item of dispatched) {
    const key = `${item.file}:${item.event}`;
    if (listened.has(item.event) || seen.has(key)) continue;
    seen.add(key);
    hints.push({
      code: 'unwired_custom_event',
      severity: 'advisory',
      file: item.file,
      event: item.event,
      message: `Dispatches CustomEvent "${item.event}" with no matching addEventListener("${item.event}", ...) in public/*.js — wire a listener in public/app.js or the target module.`,
    });
  }
  return hints;
}

/**
 * Zero-LLM deterministic post-merge cross-module contract check.
 * Detects syntax errors, missing import targets, ESM named/default export mismatches,
 * Python local import mismatches, frontend/backend API route drift, sandbox auth
 * transport pitfalls, and unwired frontend CustomEvents immediately after parallel
 * batches merge so the integration Dev receives exact diagnostics.
 */
export function detectCrossTaskErrorCodeConflicts(files = [], crossModuleContract = null, parsed = null) {
  const list = Array.isArray(files) ? files.filter(f => f?.path && typeof f.content === 'string') : [];
  const { observations, passthroughFiles } = collectLoginExpectations(parsed ?? parseJsFiles(list).astByPath);
  const distinctStatuses = [...new Set(observations.map(o => o.status))].sort((a, b) => a - b);
  const distinctFiles = [...new Set(observations.map(o => o.file))];
  if (distinctStatuses.length < 2 || distinctFiles.length < 2) return [];
  const frozenExpected = crossModuleContract?.errorCodeMap?.invalidCredentials ?? null;
  return [{
    code: 'cross_layer_error_code_conflict',
    severity: 'error',
    ownership: 'contract_conflict',
    statuses: distinctStatuses,
    assertions: observations,
    passthroughFiles,
    frozenExpected,
    message: `两份测试对错误凭据登录断言了互斥状态码（${distinctStatuses.join(' vs ')}），且路由透传了底层状态码${passthroughFiles.length ? `（${passthroughFiles.join(', ')}）` : ''}；需先按契约确认统一错误码${frozenExpected ? `（冻结契约：${frozenExpected}）` : ''}。`,
  }];
}

function resolvePublicAssetRef(fromPath, rawRef, fileSet) {
  if (typeof rawRef !== 'string') return null;
  const clean = rawRef.trim().split(/[?#]/u)[0];
  if (!clean || /^(?:https?:|data:|blob:|javascript:|\/\/)/iu.test(clean)) return null;
  const candidate = clean.startsWith('/')
    ? path.posix.normalize('public/' + clean.replace(/^\/+/u, ''))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), clean));
  if (fileSet.has(candidate)) return candidate;
  for (const ext of ['.js', '.mjs']) {
    if (!candidate.endsWith(ext) && fileSet.has(candidate + ext)) return candidate + ext;
  }
  return null;
}

function collectHtmlScriptRefs(htmlFile, fileSet) {
  const refs = new Set();
  const content = htmlFile.content;
  for (const m of content.matchAll(/<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/giu)) {
    const resolved = resolvePublicAssetRef(htmlFile.path, m[1], fileSet);
    if (resolved) refs.add(resolved);
  }
  for (const block of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    const body = block[1] || '';
    for (const m of body.matchAll(/(?:import\s+[\s\S]*?\s+from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gu)) {
      const resolved = resolvePublicAssetRef(htmlFile.path, m[1], fileSet);
      if (resolved) refs.add(resolved);
    }
  }
  return refs;
}

function collectJsAssetRefs(filePath, content, ast, fileSet) {
  const refs = new Set();
  if (ast) {
    for (const node of ast.body) {
      if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)
        && typeof node.source?.value === 'string') {
        const resolved = resolvePublicAssetRef(filePath, node.source.value, fileSet);
        if (resolved) refs.add(resolved);
      }
    }
  }
  for (const m of content.matchAll(/\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gu)) {
    const resolved = resolvePublicAssetRef(filePath, m[1], fileSet);
    if (resolved) refs.add(resolved);
  }
  for (const m of content.matchAll(/\.src\s*=\s*['"`]([^'"`]+\.(?:mjs|js)(?:\?[^'"`]*)?)['"`]/gu)) {
    const resolved = resolvePublicAssetRef(filePath, m[1], fileSet);
    if (resolved) refs.add(resolved);
  }
  return refs;
}

function collectReachableScripts(htmlFiles, fileSet, contentByPath, astByPath) {
  const reachable = new Set();
  const queue = [];
  const enqueue = ref => {
    if (!reachable.has(ref)) { reachable.add(ref); queue.push(ref); }
  };
  for (const html of htmlFiles) {
    for (const ref of collectHtmlScriptRefs(html, fileSet)) enqueue(ref);
  }
  while (queue.length) {
    const cur = queue.shift();
    for (const ref of collectJsAssetRefs(cur, contentByPath.get(cur) || '', astByPath.get(cur), fileSet)) {
      enqueue(ref);
    }
  }
  return reachable;
}

function checkFrontendEntryWiring(files, fileSet, futureSet, astByPath, issues) {
  if (!fileSet.has('public/index.html') || futureSet.has('public/index.html') || futureSet.has('public/app.js')) return;
  const indexHtml = files.find(f => f.path === 'public/index.html')?.content || '';
  if (!/<(?:!doctype|html|head|body|script)\b/iu.test(indexHtml)) return;
  const htmlFiles = files.filter(f => /^public\/.*\.html?$/iu.test(f.path));
  const publicScripts = files.filter(f => /^public\/.*\.(?:js|mjs)$/u.test(f.path));
  if (!htmlFiles.length || !publicScripts.length) return;
  const contentByPath = new Map(files.map(f => [f.path, f.content]));
  const reachable = collectReachableScripts(htmlFiles, fileSet, contentByPath, astByPath);
  for (const script of publicScripts) {
    if (reachable.has(script.path) || futureSet.has(foldWritePath(script.path))) continue;
    issues.push({
      code: 'unwired_frontend_asset',
      severity: 'error',
      file: script.path,
      message: `前端脚本 "${script.path}" 未被 public/index.html 或已接入脚本引用，页面无法加载该模块。请在入口 HTML 或主脚本中接入。`,
    });
  }
}

export function runPostMergeContractCheck({ files = [], futureWritePaths = [], crossModuleContract = null } = {}) {
  const list = Array.isArray(files) ? files.filter(f => f?.path && typeof f.content === 'string') : [];
  const fileSet = new Set(list.map(f => f.path));
  const futureSet = new Set((Array.isArray(futureWritePaths) ? futureWritePaths : []).map(foldWritePath));
  const { astByPath, exportsByPath, syntaxIssues } = parseJsFiles(list);
  const issues = [...syntaxIssues];

  for (const [filePath, ast] of astByPath) {
    for (const node of ast.body) {
      if (node.type === 'ImportDeclaration') {
        checkRelativeImportNode(filePath, node, { fileSet, futureSet, exportsByPath, issues });
      }
    }
  }
  checkFrontendEntryWiring(list, fileSet, futureSet, astByPath, issues);
  checkPythonLocalImports(list, issues);
  const contractConflicts = detectCrossTaskErrorCodeConflicts(list, crossModuleContract, astByPath);
  issues.push(...contractConflicts);
  const routeHints = collectApiRouteHints(list, futureSet);
  const authHints = collectAuthContractHints(list);
  const eventHints = collectEventContractHints(list);

  const ok = issues.length === 0;
  const advisoryCount = routeHints.length + authHints.length + eventHints.length;
  const summary = ok
    ? `跨模块契约检查通过（核验 ${list.length} 文件，0 处导入/导出错配${advisoryCount ? `，${advisoryCount} 条集成提示` : ''}）。`
    : `跨模块契约检查发现 ${issues.length} 处模块接口或契约错配（已阻断提交/传递给集成修复）。`;
  return {
    ok,
    checkedFiles: list.length,
    issues,
    contractConflicts,
    routeHints,
    authHints,
    eventHints,
    summary,
  };
}
