import * as acorn from 'acorn';
import { buildRepoMap } from '../coder/repo-map.mjs';
import { canonicalPath, matchesApiPath, projectApiContract } from '../api-contract.mjs';
import { candidateRouteAnalysis } from './route-index.mjs';

const FILE_EXCERPT_BYTES = 4 * 1024;
const TOTAL_EXCERPT_BYTES = 20 * 1024;

export function buildCandidateRouteIndex(files) {
  return candidateRouteAnalysis(files).map(({ row }) => ({ ...row, topLevelKeys: [...row.topLevelKeys] }));
}

function relevantObservation(row, routes) {
  if (!routes?.length) return true;
  if (row.path === 'unknown') return false;
  return routes.some(({ path, method }) =>
    (row.method === method || row.method === 'unknown' || !method)
    && (canonicalPath(path) === canonicalPath(row.path) || matchesApiPath(row.path, path)
      || matchesApiPath(path, row.path) || (row.path.endsWith('*') && path.startsWith(row.path.slice(0, -1)))),
  );
}

function excerptSpans(analysis, routes) {
  const byFile = new Map();
  for (const { row, spans } of analysis) {
    if (!relevantObservation(row, routes)) continue;
    for (const span of spans) {
      if (!byFile.has(span.file)) byFile.set(span.file, new Map());
      byFile.get(span.file).set(span.start + ':' + span.end, span);
    }
  }
  return byFile;
}

function fitSourceSpans(file, spans, budget) {
  const sections = [];
  const includedRanges = [];
  const omitted = [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  for (const range of sorted) {
    if (includedRanges.some(item => item.start <= range.start && item.end >= range.end)) continue;
    const source = file.content.slice(range.start, range.end);
    const text = '--- EXCERPT: ' + file.path + ':' + range.line + ' ---\n' + source;
    const bytes = Buffer.byteLength(text) + 2;
    if (bytes > budget) {
      omitted.push(file.path + ':' + range.line + ' (' + bytes + ' bytes)');
      continue;
    }
    budget -= bytes;
    includedRanges.push(range);
    sections.push(text);
  }
  return { sections, omitted, remaining: budget };
}

function apiSourceExcerpts(files, spans) {
  const sections = [];
  const omitted = [];
  let total = TOTAL_EXCERPT_BYTES;
  const candidates = files.filter(file => /^(?:src\/.*\.mjs|migrations\/)/u.test(file.path));
  const focused = candidates.filter(file => spans.has(file.path) || file.path === 'src/app.mjs'
    || file.path.startsWith('migrations/') || /(?:^|\/)(?:db|database|seed|auth|users)\.mjs$/iu.test(file.path));
  const ranked = focused.sort((a, b) =>
    Number(spans.has(b.path)) - Number(spans.has(a.path)) || excerptPriority(a.path, 'api') - excerptPriority(b.path, 'api')
    || (a.path < b.path ? -1 : Number(a.path > b.path)));
  for (const file of ranked) {
    const budget = Math.min(total, FILE_EXCERPT_BYTES);
    const wholeFile = { start: 0, end: file.content.length, line: 1 };
    const excerpt = fitSourceSpans(file, [wholeFile, ...(spans.get(file.path)?.values() ?? [])], budget);
    sections.push(...excerpt.sections);
    omitted.push(...excerpt.omitted);
    total -= budget - excerpt.remaining;
  }
  if (omitted.length) sections.push('Excerpt budget omitted complete files or spans (4 KiB/file, 20 KiB total): ' + omitted.join(', '));
  const unfocused = candidates.length - focused.length;
  if (unfocused) sections.push('Source excerpts omit ' + unfocused + ' files without a selected handler or helper span. See the repo map for their interfaces.');
  return sections;
}

function apiCandidateContext(files, spec, relevantRoutes) {
  const analysis = candidateRouteAnalysis(files);
  const routes = relevantRoutes ?? spec?.apiContract?.endpoints;
  const prioritized = [...analysis].sort((a, b) =>
    Number(relevantObservation(b.row, routes)) - Number(relevantObservation(a.row, routes)));
  const index = prioritized.map(({ row, diagnostic }) => JSON.stringify(diagnostic ? { ...row, diagnostic } : row));
  const repoMap = buildRepoMap(files, { maxChars: 4800 });
  return {
    heading: '## Observed Candidate Source',
    text: ['### Acorn HTTP route and response index (read-only observations)', ...index,
      ...apiSourceExcerpts(files, excerptSpans(analysis, routes)), repoMap.text, buildDomIndex(files)].filter(Boolean).join('\n\n'),
  };
}

const DOM_PATTERNS = {
  testIds: /\b(?:data-testid\s*=\s*|dataset\.testid\s*=\s*|setAttribute\(\s*['"]data-testid['"]\s*,\s*)['"]([^'"\r\n]{1,120})['"]/giu,
  fields: /<(?:input|select|textarea|form)\b[^<>]{0,300}\b(?:name|id)=['"]([^'"\r\n]{1,120})['"]/giu,
  buttonLabels: /<button\b[^>]*>([\s\S]{1,300}?)<\/button>/giu,
};

function buildDomIndex(files) {
  const entries = files.filter(file => /^public\/.+\.(?:html|[cm]?js)$/u.test(file.path)).map(file => {
    const source = file.content.replace(/\\(["'])/gu, '$1');
    const fields = Object.entries(DOM_PATTERNS).flatMap(([label, pattern]) => {
      const values = [...new Set([...source.matchAll(pattern)].map(match => match[1].replace(/<[^>]*>/gu, '').trim()))].filter(Boolean);
      return values.length ? [label + ': ' + values.slice(0, 25).join(', ')] : [];
    });
    return fields.length ? file.path + ' | ' + fields.join(' | ') : '';
  }).filter(Boolean);
  return entries.join('\n').slice(0, 3500);
}

function excerptPriority(path, layer) {
  if (layer === 'e2e') return path.startsWith('public/') ? 0 : 1;
  if (path === 'src/app.mjs') return 0;
  if (path.startsWith('src/') || path.startsWith('migrations/')) return 1;
  return 2;
}

function pickExcerpt(file, layer) {
  const lines = file.content.split(/\r?\n/u);
  const interfaces = /\b(?:data-testid|button|input|request\.|req\.|CREATE TABLE|status:|export )\b|\/api\//iu;
  const isE2ePublic = layer === 'e2e' && /^public\/.+\.(?:html|[cm]?js)$/iu.test(file.path);
  const budget = isE2ePublic ? 4500 : 800;
  if (isE2ePublic && file.content.length <= budget) {
    return '--- EXCERPT: ' + file.path + ' ---\n' + file.content;
  }
  const selected = new Set(lines.flatMap((line, index) => interfaces.test(line) ? [index - 1, index, index + 1] : []));
  const excerpt = selected.size
    ? lines.flatMap((line, index) => selected.has(index) ? [(index + 1) + ': ' + line] : []).join('\n')
    : file.content;
  return '--- EXCERPT: ' + file.path + ' ---\n' + excerpt.slice(0, budget);
}

export function buildCandidateContext(files, { layer, spec, relevantRoutes } = {}) {
  if (layer === 'api') return apiCandidateContext(files, spec, relevantRoutes);
  const size = files.reduce((total, file) => total + String(file.content).length, 0);
  if (files.length <= 6 && size <= 18_000) {
    return {
      heading: '## Read-Only Candidate Source (Inspect ONLY for routes, fields, and data-testids)',
      text: files.map(file => '--- FILE: ' + file.path + ' ---\n' + file.content).join('\n\n'),
    };
  }
  const repoMap = buildRepoMap(files, { maxChars: 4800 });
  const ranked = [...files].sort((a, b) => excerptPriority(a.path, layer) - excerptPriority(b.path, layer));
  const excerpts = ranked.slice(0, 4).map(file => pickExcerpt(file, layer));
  return {
    heading: '## Read-Only Candidate Repo Map + interface & data-testid index',
    text: [repoMap.text, buildDomIndex(files), ...excerpts].filter(Boolean).join('\n\n'),
  };
}

export function needsChunkedGeneration({ spec, testCases, candidateFiles, maxCasesPerBatch }) {
  return Number.isInteger(maxCasesPerBatch) && maxCasesPerBatch > 0
    || (spec?.requirements?.length ?? 0) >= 10 || testCases.length >= 12 || candidateFiles.length >= 12;
}

function slices(items, size) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

function caseBatches(cases, reqIds, maxCasesPerBatch) {
  const batches = [];
  for (const ids of slices(reqIds, 6)) {
    const batchCases = cases.filter(item => ids.includes(item.reqIds[0]));
    for (const testCases of slices(batchCases, maxCasesPerBatch).concat(batchCases.length ? [] : [[]])) {
      batches.push({ ids: [...new Set([...ids, ...testCases.flatMap(item => item.reqIds)])], testCases });
    }
  }
  for (const testCases of slices(cases.filter(item => !item.reqIds.length), maxCasesPerBatch)) {
    batches.push({ ids: [], testCases });
  }
  return batches;
}

export function projectSpec(spec, ids, testCases = [], matrix = []) {
  if (!spec || typeof spec === 'string') return spec;
  const apiContract = projectApiContract(spec.apiContract, {
    ids: [...ids, ...testCases.flatMap(item => item.reqIds ?? [])],
    references: JSON.stringify([testCases, matrix]), prerequisites: true,
  });
  return {
    ...spec,
    ...(apiContract ? { apiContract } : {}),
    requirements: spec.requirements?.filter(req => ids.includes(req.id)),
    nonFunctionalRequirements: spec.nonFunctionalRequirements?.filter(req => ids.includes(req.id)),
  };
}

export function httpGenerationBatches(options) {
  const { testCases, spec, testPlan } = options;
  const browserCoverageEnabled = options.browserCoverageEnabled ?? options.testSwitches.runE2eTest;
  const matrix = testPlan?.testMatrix ?? [];
  const apiCases = testCases.filter(item => item.layer === 'api');
  const { maxCasesPerBatch } = options;
  const size = Number.isInteger(maxCasesPerBatch) && maxCasesPerBatch > 0 ? maxCasesPerBatch : 10;
  const browserOnly = new Set(testCases.filter(item => item.layer === 'e2e').flatMap(item => item.reqIds));
  const ids = [...new Set([
    ...(spec?.requirements ?? []).map(req => req.id).filter(id => !browserCoverageEnabled || !browserOnly.has(id)),
    ...matrix.filter(row => row.viewport === 'api' && row.reqId !== 'UNLINKED').map(row => row.reqId),
    ...apiCases.flatMap(item => item.reqIds.slice(0, 1)),
  ])];
  const batches = caseBatches(apiCases, ids, size);
  if (!batches.length) batches.push({ ids, testCases: [] });
  return batches.map((batch, index) => ({
    ...options,
    spec: projectSpec(spec, batch.ids, batch.testCases, matrix.filter(row => batch.testCases.some(item => item.matrixId === row.id))),
    testCases: batch.testCases,
    testPlan: testPlan && {
      ...testPlan,
      testMatrix: matrix.filter(row => row.viewport === 'api'
        && (batch.testCases.length ? batch.testCases.some(item => item.matrixId === row.id) : batch.ids.includes(row.reqId))),
    },
    layer: 'api',
    chunk: true,
    unitId: `http:batch:${index}`,
  }));
}

function importAlias(specifier, namespace) {
  const name = specifier.imported?.name ?? specifier.imported?.value ?? 'default';
  return specifier.type === 'ImportNamespaceSpecifier' ? namespace : namespace + '[' + JSON.stringify(name) + ']';
}

function isolateChunk(code, ast, namespaces) {
  const bindings = [];
  const statements = [];
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') {
      statements.push(code.slice(node.start, node.end));
      continue;
    }
    const namespace = namespaces.get(node.source.value);
    for (const specifier of node.specifiers) {
      bindings.push('const ' + specifier.local.name + ' = ' + importAlias(specifier, namespace) + ';');
    }
  }
  return ['await (async () => {', ...bindings, ...statements, '})();'].join('\n');
}

export function mergeHttpTestChunks(chunks, ownership = []) {
  if (chunks.length === 1) return chunks[0];
  const parsed = chunks.map(code => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' }));
  const imports = new Set(parsed.flatMap(ast => ast.body.filter(node => node.type === 'ImportDeclaration').map(node => node.source.value)));
  let prefix = '__acceptanceImport';
  while (chunks.some(code => code.includes(prefix))) prefix += '_';
  const namespaces = new Map([...imports].sort().map((source, index) => [source, prefix + index]));
  return [
    ...[...namespaces].map(([source, name]) => 'import * as ' + name + ' from ' + JSON.stringify(source) + ';'),
    ...chunks.map((code, index) => {
      const ids = (ownership[index]?.testCases ?? []).map(item => item.id).filter(id => /^TC-\d+$/u.test(id));
      return `/* taskflow-http-chunk:${index + 1}:${ids.join(',')} */\n` + isolateChunk(code, parsed[index], namespaces);
    }),
    '',
  ].join('\n');
}
