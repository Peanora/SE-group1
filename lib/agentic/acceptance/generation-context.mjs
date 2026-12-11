import * as acorn from 'acorn';
import { buildRepoMap } from '../coder/repo-map.mjs';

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

function pickExcerpt(file) {
  const lines = file.content.split(/\r?\n/u);
  const interfaces = /\b(?:data-testid|button|input|request\.|req\.|CREATE TABLE|status:|export )\b|\/api\//iu;
  const selected = new Set(lines.flatMap((line, index) => interfaces.test(line) ? [index - 1, index, index + 1] : []));
  const excerpt = selected.size
    ? lines.flatMap((line, index) => selected.has(index) ? [(index + 1) + ': ' + line] : []).join('\n')
    : file.content;
  return '--- EXCERPT: ' + file.path + ' ---\n' + excerpt.slice(0, 800);
}

export function buildCandidateContext(files, { layer } = {}) {
  const size = files.reduce((total, file) => total + String(file.content).length, 0);
  if (files.length <= 6 && size <= 18_000) {
    return {
      heading: '## Read-Only Candidate Source (Inspect ONLY for routes, fields, and data-testids)',
      text: files.map(file => '--- FILE: ' + file.path + ' ---\n' + file.content).join('\n\n'),
    };
  }
  const repoMap = buildRepoMap(files, { maxChars: 4800 });
  const ranked = [...files].sort((a, b) => excerptPriority(a.path, layer) - excerptPriority(b.path, layer));
  const excerpts = ranked.slice(0, 4).map(pickExcerpt);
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

function projectSpec(spec, ids) {
  if (!spec || typeof spec === 'string') return spec;
  return {
    ...spec,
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
    spec: projectSpec(spec, batch.ids),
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

export function mergeHttpTestChunks(chunks) {
  if (chunks.length === 1) return chunks[0];
  const parsed = chunks.map(code => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' }));
  const imports = new Set(parsed.flatMap(ast => ast.body.filter(node => node.type === 'ImportDeclaration').map(node => node.source.value)));
  let prefix = '__acceptanceImport';
  while (chunks.some(code => code.includes(prefix))) prefix += '_';
  const namespaces = new Map([...imports].sort().map((source, index) => [source, prefix + index]));
  return [
    ...[...namespaces].map(([source, name]) => 'import * as ' + name + ' from ' + JSON.stringify(source) + ';'),
    ...chunks.map((code, index) => isolateChunk(code, parsed[index], namespaces)),
    '',
  ].join('\n');
}
