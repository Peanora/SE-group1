import { issueSuite } from '../review/decision.mjs';

export const TRIVIAL_PATHS = new Set(['', '/', '/health', '/healthz', '/ping', '/ready', '/readyz']);

const NEGATIVE_KINDS = new Set([
  'empty_string', 'overlong_string', 'nullish', 'negative_number',
  'zero', 'non_finite_number', 'empty_array', 'empty_object',
]);
const POSITIVE_KINDS = new Set([
  'non_empty_string', 'email_string', 'iso_date_string',
  'positive_number', 'non_empty_array', 'object',
]);
const STRING_POSITIVE_KINDS = new Set(['non_empty_string', 'email_string', 'iso_date_string']);
const ROUTE_HINT_RE = /\b(?:route|path|endpoint|url|uri|typo|spell\w*|instead\s+of)\b|use\s+\/|路由|路径|地址|接口|端点|拼写|错写|改为|应请求/iu;
const FILE_EXT_RE = /\.(?:[cm]?js|tsx?|json|md|html?|css|sql|txt|ya?ml)$/iu;
const PATH_TOKEN_RE = /(?:^|[\s"'`(,:;[{=]|[^\x00-\x7f])(\/[a-zA-Z0-9._~:${}-]+(?:\/[a-zA-Z0-9._~:${}-]+)*)/gu;
const TAG_RE = /\[(?:REQ|TM|NFR|TC)-[\w-]+\]/gu;

function isParamSegment(seg) {
  if (!seg) return false;
  if (seg === ':param' || /^:[a-z_][\w-]*$/iu.test(seg) || /^\{[^}]+\}$/u.test(seg) || seg.includes('${')) {
    return true;
  }
  if (/^\d+$/u.test(seg)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(seg)) return true;
  if (/^(?=[0-9a-f]*\d)[0-9a-f]{8,}$/iu.test(seg)) return true;
  if (/^[a-z]+[-_]\d[\w-]*$/iu.test(seg)) return true;
  if (/^(?:missing|nonexistent|unknown|invalid|fake|deleted|absent)(?:[-_][\w-]+)?$/iu.test(seg)) return true;
  return false;
}

export function normalizeRoutePath(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if (/^https?:\/\//iu.test(text)) {
    try { text = new URL(text).pathname; } catch { /* keep raw */ }
  }
  const clean = text.split(/[?#]/u, 1)[0].trim().replace(/\/+/gu, '/');
  if (!clean || clean === '/') return clean;
  const trimmed = clean.endsWith('/') ? clean.slice(0, -1) : clean;
  if (trimmed === ':dynamic') return ':dynamic';
  const parts = trimmed.split('/').filter(Boolean);
  if (!parts.length) return '/';
  const normalized = parts.map((seg, idx) => (idx > 0 && isParamSegment(seg) ? ':param' : seg));
  return '/' + normalized.join('/');
}

export function classifyPathKind(canonicalPath) {
  if (!canonicalPath) return 'unknown';
  return TRIVIAL_PATHS.has(canonicalPath) ? 'trivial' : 'api';
}

function classifyString(str) {
  const trimmed = str.trim();
  if (!trimmed.length) return { kind: 'empty_string' };
  if (str.length >= 200) return { kind: 'overlong_string' };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(trimmed)) return { kind: 'email_string' };
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u.test(trimmed)) {
    return { kind: 'iso_date_string' };
  }
  return { kind: 'non_empty_string' };
}

function classifyNumber(num) {
  if (!Number.isFinite(num)) return { kind: 'non_finite_number' };
  if (num < 0) return { kind: 'negative_number' };
  if (num === 0) return { kind: 'zero' };
  return { kind: 'positive_number' };
}

export function classifyStaticValue(val) {
  if (val === null || val === undefined) return { kind: 'nullish' };
  if (typeof val === 'string') return classifyString(val);
  if (typeof val === 'number') return classifyNumber(val);
  if (typeof val === 'boolean') return { kind: val ? 'boolean_true' : 'boolean_false' };
  if (Array.isArray(val)) return { kind: val.length === 0 ? 'empty_array' : 'non_empty_array' };
  if (typeof val === 'object') {
    const entries = Object.entries(val);
    if (!entries.length) return { kind: 'empty_object', keys: {} };
    const keys = {};
    for (const [k, v] of entries) keys[k] = classifyStaticValue(v);
    return { kind: 'object', keys };
  }
  return { kind: 'dynamic' };
}

function isStrict2xx(statusSet) {
  if (!statusSet || !statusSet.size) return false;
  for (const s of statusSet) if (s < 200 || s >= 300) return false;
  return true;
}

function is4xxStatus(statusSet) {
  if (!statusSet || !statusSet.size) return false;
  for (const s of statusSet) if (s >= 400 && s < 500) return true;
  return false;
}

function sameStringGroup(a, b, strictFormat) {
  if (!STRING_POSITIVE_KINDS.has(a) || !STRING_POSITIVE_KINDS.has(b)) return false;
  return strictFormat ? a === b : true;
}

function isProfileCompatible(prevP, nextP, { strictFormat, allowOptionalFill }) {
  if (!prevP || !nextP) return true;
  if (prevP.kind === nextP.kind) {
    if (prevP.kind !== 'object') return true;
    return compareObjectKeys(prevP.keys || {}, nextP.keys || {}, { strictFormat, allowOptionalFill }) === null;
  }
  if (sameStringGroup(prevP.kind, nextP.kind, strictFormat)) return true;
  if (prevP.kind === 'dynamic') return POSITIVE_KINDS.has(nextP.kind);
  if (nextP.kind === 'dynamic') return POSITIVE_KINDS.has(prevP.kind);
  if (allowOptionalFill && prevP.kind === 'empty_string' && POSITIVE_KINDS.has(nextP.kind)) return true;
  return false;
}

function hasPositiveKey(keys) {
  return Object.values(keys).some(p => POSITIVE_KINDS.has(p?.kind) || p?.kind === 'dynamic');
}

function compareObjectKeys(prevKeys, nextKeys, { strictFormat, allowOptionalFill }) {
  const prevEntries = Object.entries(prevKeys);
  const nextEntries = Object.entries(nextKeys);
  if (!prevEntries.length) return null;
  if (!nextEntries.length) return 'replaced populated object body with empty object';

  for (const [key, prevVal] of prevEntries) {
    const nextVal = nextKeys[key];
    const isNeg = NEGATIVE_KINDS.has(prevVal?.kind);
    if (!nextVal) {
      if (isNeg && !allowOptionalFill) return `dropped negative/boundary field "${key}" (${prevVal.kind})`;
      continue;
    }
    if (!isProfileCompatible(prevVal, nextVal, { strictFormat, allowOptionalFill })) {
      return `field "${key}" changed from ${prevVal.kind} to ${nextVal.kind}`;
    }
  }

  if (hasPositiveKey(prevKeys) && !hasPositiveKey(nextKeys)) {
    return 'replaced positive request fields with negative/empty fields';
  }
  return null;
}

export function compareBodyProfiles(prevReq, nextReq) {
  const prevP = prevReq.bodyProfile;
  const nextP = nextReq.bodyProfile;
  if (!prevP || !nextP) return null;
  const strictFormat = is4xxStatus(prevReq.statusSet);
  const strict2xx = isStrict2xx(prevReq.statusSet);
  const allowOptionalFill = strict2xx && prevP.kind === 'object' && hasPositiveKey(prevP.keys || {});

  if (prevP.kind === 'object' && nextP.kind === 'object') {
    return compareObjectKeys(prevP.keys || {}, nextP.keys || {}, { strictFormat, allowOptionalFill });
  }
  if (!isProfileCompatible(prevP, nextP, { strictFormat, allowOptionalFill: false })) {
    return `body changed from ${prevP.kind} to ${nextP.kind}`;
  }
  return null;
}

function isPure401(statusSet) {
  return Boolean(statusSet && statusSet.size === 1 && statusSet.has(401));
}

export function compareAuthHeaders(prevReq, nextReq) {
  if (isPure401(prevReq.statusSet) && !prevReq.hasAuthHeader && nextReq.hasAuthHeader) {
    return 'added authentication header to unauthenticated 401 request';
  }
  return null;
}

function extractPathsFromText(text) {
  const out = new Set();
  if (!text) return out;
  for (const match of String(text).matchAll(PATH_TOKEN_RE)) {
    const raw = match[1].replace(/[.,;:!?)'"}\]]+$/u, '');
    if (!raw || raw.length < 2 || FILE_EXT_RE.test(raw)) continue;
    const norm = normalizeRoutePath(raw);
    if (norm && !TRIVIAL_PATHS.has(norm)) out.add(norm);
  }
  return out;
}

function isQualifyingHttpGapIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.category && issue.category !== 'verification_gap') return false;
  if (issue.severity && issue.severity !== 'blocking') return false;
  if (issue.target && issueSuite(issue) !== 'http') return false;
  return true;
}

export function extractFeedbackRouteAuthorizations(feedback) {
  if (!feedback || typeof feedback !== 'object') return { failedNames: new Set(), issues: [] };
  const failedNames = new Set(
    (feedback.httpFailures ?? []).map(f => f?.name).filter(Boolean),
  );
  const issues = [];
  for (const issue of feedback.issues ?? []) {
    if (!isQualifyingHttpGapIssue(issue)) continue;
    const instructionText = [
      issue.key, issue.title, issue.detail, issue.summary, issue.fault, issue.rootCause, issue.symptom,
    ].filter(Boolean).join('\n');
    const quoteText = typeof issue.evidence === 'string'
      ? issue.evidence
      : [issue.evidence?.quote, issue.evidence?.detail].filter(Boolean).join('\n');
    const allText = [issue.target, instructionText, quoteText].filter(Boolean).join('\n');
    const targetPaths = extractPathsFromText(instructionText);
    if (!targetPaths.size) continue;
    const allPaths = new Set([...targetPaths, ...extractPathsFromText(quoteText)]);
    const tags = [...new Set(allText.match(TAG_RE) ?? [])];
    const hasRouteHint = ROUTE_HINT_RE.test(instructionText);
    issues.push({ targetPaths, allPaths, tags, hasRouteHint, allText });
  }
  return { failedNames, issues };
}

function issueMatchesScope(issue, prevTest, prevReq, failedNames) {
  const mentionsPrevPath = Boolean(prevReq.canonicalPath && issue.allPaths.has(prevReq.canonicalPath));
  const mentionsTestName = Boolean(prevTest.name && issue.allText.includes(prevTest.name));
  const mentionsTag = issue.tags.some(t => prevTest.tags.includes(t));
  if (issue.tags.length > 0 && !mentionsTag && !mentionsTestName && !mentionsPrevPath) return false;
  return failedNames.has(prevTest.name) || mentionsPrevPath || mentionsTestName || mentionsTag;
}

export function isRouteCorrectionAuthorized(prevTest, prevReq, nextReq, auth) {
  if (!auth?.issues?.length) return false;
  if (nextReq.pathKind === 'trivial' || !nextReq.canonicalPath || nextReq.canonicalPath === ':dynamic') return false;
  for (const issue of auth.issues) {
    if (!issue.targetPaths.has(nextReq.canonicalPath)) continue;
    const mentionsPrevPath = Boolean(prevReq.canonicalPath && issue.allPaths.has(prevReq.canonicalPath));
    if (!issue.hasRouteHint && !mentionsPrevPath) continue;
    if (issueMatchesScope(issue, prevTest, prevReq, auth.failedNames)) return true;
  }
  return false;
}
