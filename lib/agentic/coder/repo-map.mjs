import * as acorn from 'acorn';

const JS_EXT_RE = /\.(?:mjs|js|cjs)$/u;
const SQL_EXT_RE = /\.sql$/u;
const ROUTE_RE = /(['"`])(\/api\/[A-Za-z0-9_/:.-]*)\1/gu;
const SQL_TABLE_RE = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/giu;
const REGEX_EXPORT_RE = /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu;

function collectExportedDeclarationNames(decl, out) {
  if (!decl) return;
  if (decl.id?.name) out.add(decl.id.name);
  if (Array.isArray(decl.declarations)) {
    for (const item of decl.declarations) {
      if (item?.id?.name) out.add(item.id.name);
    }
  }
}

function extractExportsViaAst(content) {
  let ast = null;
  try {
    ast = acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true });
  } catch {
    return null;
  }
  const names = new Set();
  for (const node of ast.body || []) {
    if (node.type === 'ExportNamedDeclaration') {
      collectExportedDeclarationNames(node.declaration, names);
      for (const spec of node.specifiers || []) {
        if (spec?.exported?.name) names.add(spec.exported.name);
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      names.add(node.declaration?.id?.name || 'default');
    }
  }
  return [...names];
}

function extractExportsFallback(content) {
  const names = new Set();
  for (const match of content.matchAll(REGEX_EXPORT_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

function extractRoutes(content) {
  const routes = new Set();
  for (const match of content.matchAll(ROUTE_RE)) {
    if (match[2]) routes.add(match[2]);
  }
  return [...routes];
}

function extractTables(content) {
  const tables = new Set();
  for (const match of content.matchAll(SQL_TABLE_RE)) {
    if (match[1]) tables.add(match[1]);
  }
  return [...tables];
}

function filePriority(filePath) {
  if (filePath === 'src/app.mjs') return 0;
  if (filePath === 'src/db.mjs' || filePath === 'src/database.mjs') return 1;
  if (filePath.startsWith('src/')) return 2;
  if (filePath.startsWith('migrations/')) return 3;
  if (filePath.startsWith('public/')) return 4;
  if (filePath.startsWith('tests/')) return 5;
  return 6;
}

function analyzeFile(file) {
  const content = String(file.content ?? '');
  const lineCount = content ? content.split(/\r?\n/u).length : 0;
  const isJs = JS_EXT_RE.test(file.path);
  const isSql = SQL_EXT_RE.test(file.path);
  const exportsList = isJs ? (extractExportsViaAst(content) ?? extractExportsFallback(content)) : [];
  const routes = isJs ? extractRoutes(content) : [];
  const tables = (isJs || isSql) ? extractTables(content) : [];
  return { path: file.path, lineCount, exports: exportsList, routes, tables };
}

function formatFileEntry(info) {
  const parts = [`- ${info.path} (${info.lineCount}L)`];
  if (info.exports.length) parts.push(`exports: ${info.exports.slice(0, 6).join(', ')}`);
  if (info.routes.length) parts.push(`routes: ${info.routes.slice(0, 6).join(', ')}`);
  if (info.tables.length) parts.push(`tables: ${info.tables.slice(0, 6).join(', ')}`);
  return parts.join(' | ');
}

function appendBoundedLines(headerLines, entryLines, maxChars) {
  const out = [...headerLines];
  let currentLen = out.join('\n').length;
  let included = 0;
  const reserveFooter = 64;

  for (const line of entryLines) {
    const addition = (out.length ? 1 : 0) + line.length;
    if (currentLen + addition + reserveFooter > maxChars) break;
    out.push(line);
    currentLen += addition;
    included += 1;
  }

  const remaining = entryLines.length - included;
  if (remaining > 0) {
    const footer = `... (+${remaining} more files; use list_files/grep_search/read_file)`;
    if (currentLen + 1 + footer.length <= maxChars) out.push(footer);
  }
  const text = out.join('\n');
  return {
    text: text.length <= maxChars ? text : text.slice(0, maxChars),
    truncated: remaining > 0 || text.length > maxChars,
  };
}

/**
 * Build a compact static/AST Repo Map summarizing workspace files, exports, HTTP routes, and SQLite tables.
 * @param {Array<{ path: string, content: string }>} files
 * @param {{ maxChars?: number }} [options]
 */
export function buildRepoMap(files = [], { maxChars = 4000 } = {}) {
  const budget = Math.max(400, Number.isFinite(maxChars) ? Math.floor(maxChars) : 4000);
  const sortedFiles = [...(files || [])].sort((a, b) => {
    const pa = filePriority(a.path);
    const pb = filePriority(b.path);
    if (pa !== pb) return pa - pb;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const analyzed = sortedFiles.map(analyzeFile);
  const totalLines = analyzed.reduce((sum, item) => sum + item.lineCount, 0);
  const totalSourceChars = sortedFiles.reduce((sum, f) => sum + String(f.content ?? '').length, 0);
  const allTables = [...new Set(analyzed.flatMap(a => a.tables))];
  const allRoutes = [...new Set(analyzed.flatMap(a => a.routes))];
  const exportsByFile = Object.fromEntries(analyzed.filter(a => a.exports.length).map(a => [a.path, a.exports]));

  const headerLines = [`Repo Map: ${analyzed.length} files, ${totalLines} lines`];
  if (allTables.length) headerLines.push(`Tables: ${allTables.slice(0, 24).join(', ')}`);
  if (allRoutes.length) headerLines.push(`Routes: ${allRoutes.slice(0, 24).join(', ')}`);

  const entryLines = analyzed.map(formatFileEntry);
  const { text, truncated } = appendBoundedLines(headerLines, entryLines, budget);

  return {
    text,
    fileCount: analyzed.length,
    totalLines,
    totalSourceChars,
    chars: text.length,
    exportsByFile,
    routes: allRoutes,
    tables: allTables,
    truncated,
  };
}
