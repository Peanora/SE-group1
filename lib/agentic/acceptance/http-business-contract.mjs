import { extractCaseIds } from '../reports/matrix-verification.mjs';
import { containsEntityValue, isHealthOnlyPath } from './http-business-runner.mjs';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const CONTENT_HEADERS = new Set(['accept', 'content-type', 'if-match', 'if-none-match']);
const string = value => typeof value === 'string' ? value.trim() : '';
const list = value => Array.isArray(value) ? value : [];

function localRoute(raw) {
  const path = string(raw);
  if (!/^\/(?!\/)/u.test(path) || /[\\#\s]/u.test(path)) return false;
  const url = new URL(path, 'http://localhost');
  let decoded;
  try { decoded = decodeURIComponent(url.pathname); } catch { return false; }
  if (/[\\\s#?]/u.test(decoded) || decoded.includes('..') || decoded.startsWith('//')) return false;
  return url.origin === 'http://localhost' && !isHealthOnlyPath(decoded)
    && ![...url.searchParams.keys()].some(k => /secret|token|password|api.?key|cookie/iu.test(k));
}

function validHeaders(headers) {
  if (headers == null) return true;
  return typeof headers === 'object' && !Array.isArray(headers)
    && Object.entries(headers).every(([key, val]) => CONTENT_HEADERS.has(key.toLowerCase()) && string(val) && !/[\r\n]/u.test(val));
}

function validStatus(status) {
  const codes = Array.isArray(status) ? status : [status];
  return codes.length && codes.every(n => Number.isInteger(n) && n >= 200 && n < 600);
}

function hasEmbeddedCredential(value) {
  if (typeof value === 'string') {
    return /\bBearer\s+\S+|(?:^|[?&{\s,])["']?(?:authorization|cookie|access[_-]?token|api[_-]?key|client[_-]?secret|refresh[_-]?token)["']?\s*[:=]/iu.test(value);
  }
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    /^(?:authorization|cookie|(?:access|refresh|auth|session)?[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key)$/iu.test(key)
      || hasEmbeddedCredential(child));
}

function requestSpec(raw, reading) {
  if (!localRoute(raw?.path) || !validHeaders(raw.headers)) return null;
  if ([raw.body, raw.expectContains, raw.expectNotContains].some(hasEmbeddedCredential)) return null;
  const method = string(raw.method || 'GET').toUpperCase();
  if (!METHODS.has(method) || (reading && method !== 'GET')) return null;
  const status = raw.expectedStatus ?? (reading ? 200 : null);
  if (!validStatus(status)) return null;
  return { method, path: string(raw.path), expectedStatus: status, ...requestOptions(raw, method) };
}

function requestOptions(raw, method) {
  const result = {};
  if (raw.headers) result.headers = { ...raw.headers };
  if (method !== 'GET' && raw.body !== undefined) result.body = raw.body;
  if (string(raw.expectContains)) result.expectContains = string(raw.expectContains);
  if (string(raw.expectNotContains)) result.expectNotContains = string(raw.expectNotContains);
  return result;
}

function normalizeCase(raw, i) {
  const request = requestSpec(raw, false);
  if (!request) return null;
  const readback = raw.readback ? requestSpec(raw.readback, true) : null;
  if (raw.readback && !readback) return null;
  const ids = extractCaseIds(raw);
  const id = string(raw.id) || 'BIZ-' + (i + 1);
  return {
    id, name: string(raw.name) || id, ...ids, ...request,
    ...(readback ? { readback } : {}),
  };
}

export function normalizeBusinessCases(raw) {
  return list(raw).map(normalizeCase).filter(Boolean);
}

function matchesAddress(item, declared) {
  const parts = declared.split(/\s+/u);
  if (parts[0].toUpperCase() !== item.method || !parts[1]) return false;
  const pathParts = path => path.split('?')[0].replace(/\/$/u, '').split('/');
  const actual = pathParts(item.path);
  const target = pathParts(parts[1]);
  return actual.length === target.length && target.every((v, i) =>
    v === actual[i] || (/^(?::[\w-]+|\{[\w-]+\})$/u.test(v) && Boolean(actual[i])));
}

function writeProofProblem(item, rows) {
  const read = item.readback;
  if (read && [read.expectedStatus].flat().some(n => n >= 300)) return '回读应成功';
  if (item.method === 'DELETE') return read?.expectNotContains ? null : '删除后须回读并确认原实体消失';
  if (!read) return !rows.some(row => row.stateful) && item.expectContains ? null : '写入缺少实体回读，无法证明持久化';
  if (!read.expectContains) return '写入后须按目标实体进行回读';
  if (item.body != null && !containsEntityValue(item.body, read.expectContains)) return '回读断言须匹配本次请求的实体字段';
  return null;
}

function proofProblem(item, rows) {
  const codes = [item.expectedStatus].flat();
  if (codes.every(n => n >= 400)) {
    if (rows.some(row => row.inputType === 'positive')) return '拒绝用例不能代替正向业务';
    return null;
  }
  if (codes.some(n => n >= 300)) return '成功和失败须分别断言';
  if (item.method === 'GET') return item.expectContains || item.expectNotContains ? null : '查询缺少响应内容断言';
  return writeProofProblem(item, rows);
}

function rowProblem(row, cases) {
  const matches = cases.filter(c => c.matrixIds.includes(row.id) && [...c.reqIds, ...c.nfrIds].includes(row.reqId));
  if (!matches.length) return row.id + ' 缺少关联业务用例';
  if (row.route && !matches.every(c => matchesAddress(c, row.route))) return row.id + ' 请求路径或方法与矩阵不同';
  if (row.verb && !matches.every(c => c.method === row.verb)) return row.id + ' 请求方法与矩阵不同';
  return null;
}

function checkBusinessCases(contract, rows, cases) {
  const routes = list(contract.routes);
  for (const item of cases) {
    const linked = rows.filter(r => item.matrixIds.includes(r.id));
    if (!linked.length || linked.length !== item.matrixIds.length) return item.id + ' 未关联有效矩阵行';
    if (linked.some(row => ![...item.reqIds, ...item.nfrIds].includes(row.reqId))) return item.id + ' 需求与矩阵不一致';
    if (routes.length && !routes.some(r => matchesAddress(item, r))) return item.id + ' 未匹配规格中的路由';
    if (routes.length && item.readback && !routes.some(r => matchesAddress(item.readback, r))) return item.id + ' 回读未匹配规格中的路由';
    const problem = proofProblem(item, linked);
    if (problem) return item.id + ' ' + problem;
  }
  return null;
}

function matrixProblem(contract, rows) {
  if (!rows.length || rows.some(r => !string(r?.id) || !string(r.reqId))) return '缺少有效的冻结业务矩阵';
  if (new Set(rows.map(r => r.id)).size !== rows.length) return '业务矩阵编号重复';
  if (!Array.isArray(contract.requirementIds)) return '缺少关联需求清单';
  const ids = new Set(contract.requirementIds);
  if (rows.some(r => !ids.has(r.reqId) && !/^NFR-/iu.test(r.reqId))) return '矩阵行缺少对应的需求';
  if (contract.requirementIds.some(id => !rows.some(r => r.reqId === id))) return '业务需求缺少对应矩阵行';
  return null;
}

export function validateBusinessContract(contract) {
  if (contract?.engine !== 'http-process') return '交付包缺少 HTTP 业务契约';
  const raw = list(contract?.businessCases);
  const cases = normalizeBusinessCases(raw);
  const rows = list(contract?.requiredRows);
  if (!cases.length) return '缺少冻结的业务用例，探活不能验证业务';
  if (contract.invalidCases || cases.length !== raw.length) return '业务请求路径、请求头、方法、凭据或状态码无效';
  if (new Set(cases.map(c => c.id)).size !== cases.length) return '业务用例编号重复';
  const missingLink = matrixProblem(contract, rows);
  if (missingLink) return missingLink;
  if (new Set(cases.map(c => c.name)).size !== cases.length) return '业务用例名称重复，无法区分失败记录';
  for (const row of rows) {
    const error = rowProblem(row, cases);
    if (error) return error;
  }
  return checkBusinessCases(contract, rows, cases);
}

export function freezeBusinessContract({ spec, testPlan, businessCases, healthPath }) {
  const raw = list(businessCases);
  const cases = normalizeBusinessCases(raw);
  const matrix = list(testPlan?.testMatrix);
  const requiredRows = matrix.filter(r => r.viewport !== 'desktop' && r.viewport !== 'browser').map(row => {
    const description = [row.scenario, row.expectedResult].join(' ');
    return {
      id: row.id, reqId: row.reqId ?? row.requirementId, inputType: row.inputType,
      route: description.match(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[a-zA-Z0-9_./:{}-]+/iu)?.[0],
      verb: description.match(/\b(GET|POST|PUT|PATCH|DELETE)\s+\//iu)?.[1].toUpperCase(),
      stateful: Boolean(spec?.persistenceRequired || /持久|落库|回读|新增|创建|写入|保存|更新|persist|create|save|update/iu.test(description)),
    };
  });
  return {
    engine: 'http-process', healthPath: healthPath ?? '/healthz',
    routes: list(spec?.apiRoutes).map(string).filter(r => /^(?:GET|POST|PUT|PATCH|DELETE)\s+\//iu.test(r)),
    requirementIds: list(spec?.requirements).map(r => r.id).filter(id => id &&
      (!matrix.some(row => row.reqId === id) || requiredRows.some(row => row.reqId === id))),
    requiredRows, businessCases: cases,
    ...(cases.length !== raw.length || testPlan?.invalidBusinessCases ? { invalidCases: true } : {}),
  };
}
