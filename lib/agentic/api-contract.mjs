const tokens = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const kinds = new Set(['json_object', 'json_array', 'none', 'text', 'html']);
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const clean = value => typeof value === 'string' ? value.trim() : '';
const compare = (a, b) => a < b ? -1 : Number(a > b);

export class ApiContractValidationError extends Error {
  constructor(diagnostics) {
    super(diagnostics.join('; '));
    this.name = 'ApiContractValidationError';
    this.diagnostics = diagnostics;
  }
}

function stringList(value, label, issues, trim = false) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || (trim && !item.trim()))) {
    issues.push(label + ' must be an array of ' + (trim ? 'nonempty ' : '') + 'strings');
    return [];
  }
  return [...new Set(trim ? value.map(clean) : value)].sort(compare);
}

function normalizeBody(raw, label, issues) {
  const kind = clean(raw?.kind);
  if (!isRecord(raw) || !kinds.has(kind)) {
    issues.push(label + '.kind is invalid');
    return { kind };
  }
  const body = { kind };
  for (const field of ['requiredKeys', 'optionalKeys', 'itemRequiredKeys', 'additionalKeys']) {
    if (!Object.hasOwn(raw, field)) continue;
    const expectedKind = field === 'itemRequiredKeys' ? 'json_array' : 'json_object';
    if (kind !== expectedKind) issues.push(label + '.' + field + ' requires ' + expectedKind);
    if (field !== 'additionalKeys') {
      body[field] = stringList(raw[field], label + '.' + field, issues);
    } else if (typeof raw[field] !== 'boolean') {
      issues.push(label + '.additionalKeys must be boolean');
    } else {
      body.additionalKeys = raw[field];
    }
  }
  if (body.requiredKeys?.some(key => body.optionalKeys?.includes(key))) {
    issues.push(label + ' cannot list a key as both required and optional');
  }
  return body;
}

function validateResponseMedia({ mediaType, body }, label, issues) {
  const parts = mediaType.split(';', 1)[0].split('/');
  if ((mediaType || body.kind !== 'none') && (parts.length !== 2 || !parts.every(part => tokens.test(part)))) {
    issues.push(label + '.mediaType must be a valid media type');
  }
  const [type, subtype = ''] = parts;
  const json = type === 'application' && (subtype === 'json' || subtype.endsWith('+json'));
  if (json !== ['json_object', 'json_array'].includes(body.kind)) issues.push(label + ' has inconsistent JSON mediaType and body.kind');
  if (body.kind === 'html' && (type !== 'text' || subtype !== 'html')) issues.push(label + ' html body requires text/html');
  if (body.kind === 'text' && type === 'text' && subtype === 'html') issues.push(label + ' text/html requires html body');
}

function validateResponseStatus(status, body, label, issues) {
  if (!Number.isInteger(status) || status < 100 || status > 599) issues.push(label + '.status must be an integer from 100 to 599');
  if ((status < 200 || [204, 205, 304].includes(status)) && body.kind !== 'none') {
    issues.push(label + ' status ' + status + ' requires body.kind none');
  }
}

function normalizeResponses(raw, endpointLabel, issues) {
  if (!Array.isArray(raw) || !raw.length) {
    issues.push(endpointLabel + '.responses must be a nonempty array');
    return [];
  }
  const names = new Set();
  return raw.map((response, index) => {
    const label = endpointLabel + '.responses[' + index + ']';
    const name = clean(response?.name);
    const condition = clean(response?.condition);
    const status = response?.status;
    const mediaType = clean(response?.mediaType).replace(/^[^;]+/u, type => type.trim().toLowerCase());
    if (!name || names.has(name)) issues.push(label + '.name is missing or a duplicate scenario ID: ' + name);
    names.add(name);
    if (!condition) issues.push(label + '.condition must be a nonempty string');
    if (typeof response?.mediaType !== 'string') issues.push(label + '.mediaType must be a string');
    const normalized = { name, condition, status, mediaType, body: normalizeBody(response?.body, label + '.body', issues) };
    validateResponseMedia(normalized, label, issues);
    validateResponseStatus(status, normalized.body, label, issues);
    return normalized;
  }).sort((a, b) => compare(a.name, b.name));
}

export function normalizeApiContract(raw, requirementIds) {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.endpoints) || !raw.endpoints.length) {
    throw new ApiContractValidationError(['apiContract must have version 1 and a nonempty endpoints array']);
  }
  const issues = [];
  const ids = new Set();
  const routes = new Set();
  const endpoints = raw.endpoints.map((endpoint, index) => {
    const label = 'apiContract.endpoints[' + index + ']';
    const id = clean(endpoint?.id);
    const method = clean(endpoint?.method).toUpperCase();
    const path = clean(endpoint?.path);
    if (!id || ids.has(id)) issues.push(label + '.id is missing or a duplicate endpoint ID: ' + id);
    ids.add(id);
    if (!/^[A-Z][A-Z0-9-]*$/u.test(method)) issues.push(label + '.method must be an HTTP method token');
    if (!/^\/(?!\/)[^\s?#\\]*$/u.test(path)) issues.push(label + '.path must be an absolute HTTP pathname');
    const route = method + ' ' + canonicalPath(path);
    if (routes.has(route)) issues.push(label + ' duplicates route ' + route);
    routes.add(route);
    const links = stringList(endpoint?.requirementIds, label + '.requirementIds', issues, true);
    if (!links.length || links.some(link => !requirementIds.has(link))) issues.push(label + '.requirementIds must link to existing REQ IDs');
    return { id, method, path, requirementIds: links, responses: normalizeResponses(endpoint?.responses, label, issues) };
  }).sort((a, b) => compare(a.id, b.id));
  if (issues.length) throw new ApiContractValidationError(issues);
  return { version: 1, endpoints };
}

const parameter = /^(?::[\w-]+|\{[\w-]+\})$/u;
export const canonicalPath = path => path.split('/').map(part => parameter.test(part) ? ':' : part).join('/');

export function matchesApiPath(template, path) {
  const segments = path.split('/');
  const pattern = template.split('/');
  return segments.length === pattern.length && pattern.every((part, i) => part === segments[i] || (parameter.test(part) && segments[i]));
}

export function projectApiContract(contract, { ids = [], references = '', prerequisites = false } = {}) {
  if (!contract) return undefined;
  const paths = [...references.matchAll(/\/[\w/%{}.:-]+/gu)].map(([path]) => path);
  return { version: contract.version, endpoints: contract.endpoints.filter(endpoint =>
    endpoint.requirementIds.some(id => ids.includes(id))
    || paths.some(path => matchesApiPath(endpoint.path, path))
    || (prerequisites && /\/(?:auth|login|register|health|healthz|setup|bootstrap|seed|session|reset)(?:\/|$)/iu.test(endpoint.path)),
  ) };
}

export function specWithoutApiContract(spec) {
  if (!spec?.apiContract) return spec;
  const summary = { ...spec };
  delete summary.apiContract;
  return summary;
}

export function frozenApiContractSection(contract, heading = 'Expected Frozen API Contract') {
  return contract?.endpoints.length ? ['## ' + heading, JSON.stringify(contract)] : [];
}
