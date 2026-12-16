import { clipTextHeadTail } from '../context-budget.mjs';

const UI_FILE_RE = /^(?:public\/|src\/client\/|frontend\/|client\/|web\/).+\.(?:html|htm|m?js|jsx|ts|tsx)$/iu;
const IGNORED_UI_RE = /(?:^|\/)(?:vendor|dist|build|node_modules)\/|\.min\.(?:js|mjs|css)$|\.test\.|\.spec\./iu;
const SEED_FILE_RE = /^src\/(?:db|seed[\w.-]*|init[\w.-]*|auth)\.mjs$/iu;
const CUSTOM_EVENT_DISPATCH_RE = /new\s+CustomEvent\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;
const EVENT_LISTEN_RE = /addEventListener\s*\(\s*['"`]([A-Za-z0-9_:-]+)['"`]/gu;
const TESTID_RE = /\bdata-testid\s*=\s*["'`]([A-Za-z0-9_:-]+(?:\$\{[^}]+\}[A-Za-z0-9_:-]*)?)["'`]/gu;
const TYPED_CONTROL_RE = /<(select|input|textarea)\b([^>]{0,260})>/giu;
const CODE_TOKEN_RE = /\b[A-Z]{2,6}-\d{2,6}\b/gu;
const DDL_OR_TRANSIENT_RE = /CREATE TABLE|DEFAULT CURRENT_TIMESTAMP|CHECK\s*\(|REFERENCES\s+\w+|PRIMARY KEY|INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(?:sessions|audit_logs)\b/iu;

export function isWhiteboxUiFile(filePath) {
  if (typeof filePath !== 'string' || IGNORED_UI_RE.test(filePath)) return false;
  return filePath === 'index.html' || UI_FILE_RE.test(filePath);
}

export function totalWhiteboxUiChars(candidateFiles = []) {
  return (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && isWhiteboxUiFile(f.path))
    .reduce((sum, f) => sum + f.content.length, 0);
}

function collectTestIds(content) {
  const found = [];
  for (const match of String(content || '').matchAll(TESTID_RE)) {
    const normalized = match[1].replace(/\$\{[^}]+\}/gu, '*');
    if (normalized) found.push(normalized);
  }
  return [...new Set(found)];
}

function collectTypedControls(content) {
  const found = [];
  for (const match of String(content || '').matchAll(TYPED_CONTROL_RE)) {
    const tag = match[1].toLowerCase();
    const attrs = match[2] || '';
    const testId = /\bdata-testid\s*=\s*["'`]([^"'`]+)["'`]/iu.exec(attrs)?.[1]?.replace(/\$\{[^}]+\}/gu, '*');
    if (!testId) continue;
    const type = tag === 'input' ? (/\btype\s*=\s*["'`]([^"'`]+)["'`]/iu.exec(attrs)?.[1]?.toLowerCase() || 'text') : '';
    if (type === 'hidden') continue;
    found.push(type ? `${tag}:${type}[${testId}]` : `${tag}[${testId}]`);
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
    const match = /(?:demo-btn|btn-demo|demoBtns|demo-login|data-username|dataset\.username|data-demo-user)[\s\S]{0,650}/iu.exec(text);
    if (!match) continue;
    const snippet = match[0];
    const fillsOnly = /\.value\s*=/u.test(snippet)
      && !/(?:requestSubmit|\.submit\s*\(|handleLogin\s*\(|api\.login\s*\(|\/api\/auth\/login)/iu.test(snippet);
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
    if (testIds.length) {
      lines.push(`- ${file.path}: data-testid=[${testIds.slice(0, 32).join(', ')}]`);
    }
    const controls = collectTypedControls(file.content);
    if (controls.length) {
      lines.push(`  form-controls: ${controls.slice(0, 24).join(', ')}`);
    }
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
  if (hints.length) return [...new Set(hints)].slice(0, 8);
  const sqlRe = /['"](admin|approver|student|teacher|manager|operator|user\d*)['"]\s*,\s*[^)\n]{0,120}?['"]([^'"]{2,30})['"]/gu;
  for (const m of text.matchAll(sqlRe)) {
    if (!/^(?:admin|approver|student|available|borrowed|maintenance|pending|open)$/u.test(m[2]) && !/\d{3,}$/u.test(m[2])) {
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
    if (!line || /password_hash|scrypt|salt/iu.test(line) || DDL_OR_TRANSIENT_RE.test(line)) continue;
    const hasCode = CODE_TOKEN_RE.test(line);
    CODE_TOKEN_RE.lastIndex = 0;
    if (hasCode || /INSERT\s+(?:OR\s+IGNORE\s+)?INTO/iu.test(line)) {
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
    const rows = extractSeedRowsPreview(file.content).slice(0, 6);
    if (users.length || codes.length) {
      const parts = [];
      if (users.length) parts.push(`users=[${users.join(', ')}]`);
      if (codes.length) parts.push(`codes=[${codes.join(', ')}]`);
      lines.push(`- ${file.path}: ${parts.join(' | ')}`);
    }
    for (const row of rows) lines.push(`  ${row}`);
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

function extractScenarioKeywords(text) {
  const raw = String(text || '');
  const ascii = [...raw.toLowerCase().matchAll(/[a-z][a-z0-9_-]{2,}/gu)].map(m => m[0]);
  const cjk = [...raw.matchAll(/[\u4e00-\u9fff]{2,4}/gu)].map(m => m[0]);
  return { ascii: [...new Set(ascii)], cjk: [...new Set(cjk)] };
}

function scoreFeatureFileForScenario(file, keywords, focusLower) {
  let score = 0;
  const stem = file.path.split('/').pop().replace(/\.[a-z]+$/iu, '').replace(/^ui_/u, '').toLowerCase();
  if (stem && focusLower.includes(stem)) score += 30;
  const contentLower = file.content.toLowerCase();
  for (const id of collectTestIds(file.content)) {
    const clean = id.replace(/\*$/u, '').toLowerCase();
    if (clean.length >= 5 && focusLower.includes(clean)) score += 18;
  }
  for (const word of keywords.ascii) {
    if (word.length >= 4 && !['page', 'test', 'expect', 'click', 'fill', 'button', 'modal', 'input', 'table'].includes(word) && contentLower.includes(word)) {
      score += 4;
    }
  }
  for (const phrase of keywords.cjk) {
    if (file.content.includes(phrase)) score += 6;
  }
  return score;
}

function buildScenarioText(scenario) {
  if (typeof scenario === 'string') return scenario;
  const steps = Array.isArray(scenario?.steps) ? scenario.steps : [];
  return [
    scenario?.name || '',
    ...steps.map(s => (typeof s === 'string' ? s : `${s?.perform || ''} ${(Array.isArray(s?.expect) ? s.expect.join(' ') : s?.expect || '')}`)),
  ].join('\n');
}

function appendUnclippedFiles(sections, orderedFiles, maxChars) {
  let used = sections.join('\n\n').length;
  const included = new Set();
  const omitted = [];
  for (const file of orderedFiles) {
    const block = `### File: ${file.path}\n${file.content}`;
    if (used + block.length + 2 <= maxChars || included.size < 2) {
      const text = used + block.length + 2 <= maxChars ? block : `### File: ${file.path}\n${clipTextHeadTail(file.content, Math.max(1200, maxChars - used - 60), file.path)}`;
      sections.push(text);
      used += text.length + 2;
      included.add(file.path);
    } else {
      omitted.push(file);
    }
  }
  if (omitted.length) {
    sections.push(
      '### Additional Frontend Files (summarized in inventory above)\n'
      + omitted.map(f => `- ${f.path} (${f.content.split('\n').length} lines)`).join('\n'),
    );
  }
}

// Keep the module boundaries intact until the caller knows the size of
// the existing test and the space left for supplemental source.
export function rankedScenarioUi(candidateFiles = [], scenario = null) {
  const uiFiles = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && isWhiteboxUiFile(f.path));
  if (!uiFiles.length) return { sections: [], shell: [], featureFiles: [], apiFiles: [] };

  const focusText = buildScenarioText(scenario);
  const focusLower = focusText.toLowerCase();
  const keywords = extractScenarioKeywords(focusText);

  const shell = uiFiles
    .filter(f => /index\.html$/iu.test(f.path) || /\/(?:app|main|index)\.(?:m?js|tsx?|jsx)$/iu.test(f.path))
    .sort((a, b) => fileRelevanceScore(a, '') - fileRelevanceScore(b, '') || a.path.localeCompare(b.path));
  const apiFiles = uiFiles.filter(f => /\/api\.(?:m?js|ts)$/iu.test(f.path));
  const featureFiles = uiFiles
    .filter(f => !shell.includes(f) && !apiFiles.includes(f))
    .map(f => ({ file: f, score: scoreFeatureFileForScenario(f, keywords, focusLower) }))
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
    .map(entry => entry.file);

  const sections = [];
  const inventory = extractUiInventorySummary(candidateFiles);
  if (inventory) sections.push('### Compact UI TestId, Control-Type & Event Inventory (ALL frontend modules)\n' + clipTextHeadTail(inventory, 4200, 'ui_inventory'));
  const seeds = extractSeedDataSummary(candidateFiles);
  if (seeds) sections.push('### Backend Seed Data Hints\n' + seeds);

  return { sections, shell, featureFiles, apiFiles };
}

export function selectScenarioWhiteboxUi(candidateFiles = [], scenario = null, { maxChars = 44_000 } = {}) {
  const { sections, shell, featureFiles, apiFiles } = rankedScenarioUi(candidateFiles, scenario);
  appendUnclippedFiles(sections, [...shell, ...featureFiles, ...apiFiles], maxChars);
  return sections.join('\n\n');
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
  if (inventory) sections.push('### Compact UI TestId, Control-Type & Event Inventory (ALL frontend modules)\n' + clipTextHeadTail(inventory, 3600, 'ui_inventory'));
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
