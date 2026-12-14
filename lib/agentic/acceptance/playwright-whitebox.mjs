import { clipTextHeadTail } from '../context-budget.mjs';

const UI_FILE_RE = /^(?:public\/|src\/client\/|frontend\/|client\/|web\/).+\.(?:html|htm|m?js|jsx|ts|tsx)$/iu;
const IGNORED_UI_RE = /(?:^|\/)(?:vendor|dist|build|node_modules)\/|\.min\.(?:js|mjs|css)$|\.test\.|\.spec\./iu;
const SEED_FILE_RE = /^src\/(?:db|seed[\w.-]*|init[\w.-]*|auth)\.mjs$/iu;
const CUSTOM_EVENT_DISPATCH_RE = /new\s+CustomEvent\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;
const EVENT_LISTEN_RE = /addEventListener\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;
const TESTID_RE = /\bdata-testid\s*=\s*["'`]([A-Za-z0-9_:-]+(?:\$\{[^}]+\}[A-Za-z0-9_:-]*)?)["'`]/gu;
const CODE_TOKEN_RE = /\b[A-Z]{2,6}-\d{2,6}\b/gu;

export function isWhiteboxUiFile(filePath) {
  if (typeof filePath !== 'string' || IGNORED_UI_RE.test(filePath)) return false;
  return filePath === 'index.html' || UI_FILE_RE.test(filePath);
}

function collectTestIds(content) {
  const found = [];
  for (const match of String(content || '').matchAll(TESTID_RE)) {
    const normalized = match[1].replace(/\$\{[^}]+\}/gu, '*');
    if (normalized) found.push(normalized);
  }
  return [...new Set(found)];
}

export function findUnwiredCustomEvents(files = []) {
  const dispatched = [];
  const listened = new Set();
  for (const file of files) {
    if (!/^public\/.+\.m?js$/iu.test(file?.path || '')) continue;
    const text = String(file.content || '');
    for (const m of text.matchAll(EVENT_LISTEN_RE)) listened.add(m[1]);
    for (const m of text.matchAll(CUSTOM_EVENT_DISPATCH_RE)) {
      dispatched.push({ file: file.path, event: m[1] });
    }
  }
  const seen = new Set();
  const unwired = [];
  for (const item of dispatched) {
    if (listened.has(item.event) || seen.has(`${item.file}:${item.event}`)) continue;
    seen.add(`${item.file}:${item.event}`);
    unwired.push(item);
  }
  return unwired;
}

function detectDemoButtonSubmitBehavior(uiFiles) {
  for (const file of uiFiles) {
    if (!/\.m?js$/iu.test(file.path)) continue;
    const text = String(file.content || '');
    const match = /(?:demo-btn|demo-login|data-username|data-demo-user)[\s\S]{0,600}/iu.exec(text);
    if (!match) continue;
    const snippet = match[0];
    const fillsOnly = /\.value\s*=/u.test(snippet)
      && !/(?:requestSubmit|\.submit\s*\(|handleLogin\s*\(|\/api\/auth\/login)/iu.test(snippet);
    if (fillsOnly) {
      return 'Demo login note: demo buttons only fill username/password inputs — you MUST click the login submit button afterwards.';
    }
  }
  return '';
}

export function extractUiInventorySummary(candidateFiles = []) {
  const uiFiles = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && isWhiteboxUiFile(f.path))
    .sort((a, b) => fileRelevanceScore(a, '') - fileRelevanceScore(b, '') || a.path.localeCompare(b.path));
  if (!uiFiles.length) return '';

  const lines = [];
  for (const file of uiFiles) {
    const testIds = collectTestIds(file.content);
    if (!testIds.length) continue;
    lines.push(`- ${file.path}: data-testid=[${testIds.slice(0, 32).join(', ')}]`);
  }
  const demoNote = detectDemoButtonSubmitBehavior(uiFiles);
  if (demoNote) lines.push(`- ${demoNote}`);
  for (const item of findUnwiredCustomEvents(uiFiles).slice(0, 6)) {
    lines.push(`- WARNING (unwired CustomEvent): ${item.file} dispatches "${item.event}" but NO public/*.js listens with addEventListener("${item.event}", ...).`);
  }
  return lines.join('\n');
}

function extractSeedUserHints(text) {
  const hints = [];
  const objRe = /username\s*:\s*['"]([^'"]+)['"][^}\n]{0,180}?(?:real_name|name|display_name)\s*:\s*['"]([^'"]+)['"]/gu;
  for (const m of text.matchAll(objRe)) hints.push(`${m[1]}="${m[2]}"`);
  const sqlRe = /['"](admin|approver|student|teacher|manager|operator|user\d*)['"]\s*,\s*[^)\n]{0,120}?['"]([^'"]{2,30})['"]/gu;
  for (const m of text.matchAll(sqlRe)) {
    if (!/^(?:admin|approver|student|available|borrowed|maintenance|pending|open)$/u.test(m[2])) {
      hints.push(`${m[1]}="${m[2]}"`);
    }
  }
  return [...new Set(hints)].slice(0, 8);
}

function extractSeedRowsPreview(text) {
  const lines = String(text || '').split('\n');
  const kept = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /password_hash|scrypt|salt|CREATE TABLE/iu.test(line)) continue;
    if (/(?:seed|default|INSERT\s+(?:OR\s+IGNORE\s+)?INTO)/iu.test(line) || CODE_TOKEN_RE.test(line)) {
      CODE_TOKEN_RE.lastIndex = 0;
      kept.push(line.slice(0, 140));
    }
    if (kept.length >= 10) break;
  }
  return kept;
}

export function extractSeedDataSummary(candidateFiles = []) {
  const seedFiles = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && SEED_FILE_RE.test(f.path));
  if (!seedFiles.length) return '';

  const lines = [];
  for (const file of seedFiles) {
    const users = extractSeedUserHints(file.content);
    const codes = [...new Set([...file.content.matchAll(CODE_TOKEN_RE)].map(m => m[0]))].slice(0, 12);
    if (users.length || codes.length) {
      const parts = [];
      if (users.length) parts.push(`users=[${users.join(', ')}]`);
      if (codes.length) parts.push(`codes=[${codes.join(', ')}]`);
      lines.push(`- ${file.path}: ${parts.join(' | ')}`);
    }
    for (const row of extractSeedRowsPreview(file.content).slice(0, 4)) {
      lines.push(`  ${row}`);
    }
  }
  return clipTextHeadTail(lines.join('\n'), 1400, 'seed_data');
}

function fileRelevanceScore(file, focusLower) {
  if (/index\.html$/iu.test(file.path)) return 0;
  if (/\/(?:app|main|index)\.(?:m?js|tsx?|jsx)$/iu.test(file.path)) return 1;
  if (/\/api\.(?:m?js|ts)$/iu.test(file.path)) return 9;
  if (focusLower) {
    const stem = file.path.split('/').pop().replace(/\.[a-z]+$/iu, '').replace(/^ui_/u, '').toLowerCase();
    if (stem && focusLower.includes(stem)) return 2;
    const testIds = collectTestIds(file.content);
    if (testIds.some(id => id.length >= 5 && focusLower.includes(id.replace(/\*$/u, '').toLowerCase()))) return 2;
  }
  return 4;
}

export function extractFairWhiteboxUi(candidateFiles = [], { maxChars = 18_000, focusText = '' } = {}) {
  const uiFiles = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && isWhiteboxUiFile(f.path));
  if (!uiFiles.length) return '';

  const focusLower = String(focusText || '').toLowerCase();
  const sorted = [...uiFiles].sort((a, b) => (
    fileRelevanceScore(a, focusLower) - fileRelevanceScore(b, focusLower) || a.path.localeCompare(b.path)
  ));

  const sections = [];
  const inventory = extractUiInventorySummary(candidateFiles);
  if (inventory) sections.push('### Compact UI TestId & Event Inventory (ALL frontend modules)\n' + clipTextHeadTail(inventory, 3200, 'ui_inventory'));
  const seeds = extractSeedDataSummary(candidateFiles);
  if (seeds) sections.push('### Backend Seed Data Hints\n' + seeds);

  let remaining = Math.max(1200, maxChars - sections.join('\n\n').length);
  for (let i = 0; i < sorted.length && remaining >= 320; i += 1) {
    const file = sorted[i];
    const filesLeft = sorted.length - i;
    const header = `### File: ${file.path}\n`;
    const fairBudget = Math.max(900, Math.floor(remaining / filesLeft));
    const budget = Math.min(remaining - header.length, file.content.length <= fairBudget ? file.content.length : fairBudget);
    const body = clipTextHeadTail(file.content, Math.max(240, budget), file.path);
    const block = header + body;
    sections.push(block);
    remaining -= block.length + 2;
  }
  return sections.join('\n\n');
}
