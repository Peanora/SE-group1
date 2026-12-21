import { createHash } from 'node:crypto';

const SECRET_PATTERNS = [
  /(?:sk-[A-Za-z0-9_-]{16,})/gu,
  /(?:ghp_[A-Za-z0-9]{20,})/gu,
  /(?:AIza[0-9A-Za-z_-]{20,})/gu,
  /(?:Bearer\s+[A-Za-z0-9._-]{16,})/giu,
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/gu,
];

const VALID_CATEGORIES = new Set(['adr', 'contract', 'pitfall', 'root_cause', 'convention', 'ruling']);
const FORBIDDEN_SOUL_KEYS = new Set([
  'executor', 'model', 'budget', 'permissions', 'mcpTools', 'mcp', 'writePaths',
  'releaseEligible', 'isolationLevel', 'requireOsSandbox', 'admin', 'sudo',
]);

export function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function redactSensitiveText(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function logicalEntryKey(entry) {
  if (entry?.entryKey) return String(entry.entryKey);
  if (entry?.id) return String(entry.id);
  const basis = `${entry?.category || 'adr'}|${entry?.modulePath || '*'}|${String(entry?.title || '').trim().toLowerCase()}`;
  return `key-${sha256Text(basis).slice(0, 12)}`;
}

/**
 * Serialize a resident bot's editable persona & handoff summary into `.taskflow/bots/<botId>.SOUL.md`.
 * Deliberately omits execution permissions, budgets, and credentials (C06).
 * @param {any} bot
 */
export function serializeSoulMarkdown(bot) {
  const safePaths = Array.isArray(bot.modulePaths) && bot.modulePaths.length ? bot.modulePaths : ['*'];
  const lines = [
    '---',
    `botId: ${String(bot.botId || '').trim()}`,
    `role: ${String(bot.role || '').trim()}`,
    `displayName: ${JSON.stringify(String(bot.displayName || bot.botId || '').trim())}`,
    `specialty: ${JSON.stringify(String(bot.specialty || '').trim())}`,
    `modulePaths: ${JSON.stringify(safePaths)}`,
    `updatedAt: ${JSON.stringify(String(bot.updatedAt || ''))}`,
    '---',
    '',
    '<!-- Taskflow Resident Bot SOUL (editable persona only; cannot alter executor permissions or budgets) -->',
    '',
    '## Persona',
    redactSensitiveText(bot.systemPersona || '').trim() || '（未设置角色说明）',
    '',
    '## Handoff Summary',
    redactSensitiveText(bot.lastSummary || '').trim() || '（暂无交接摘要）',
    '',
  ];
  return lines.join('\n');
}

function parseFrontmatterValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function splitSections(body) {
  const sections = new Map();
  let current = '';
  const buf = [];
  for (const line of body.split(/\r?\n/u)) {
    const match = /^##\s+(.+?)\s*$/u.exec(line);
    if (match) {
      if (current) sections.set(current, buf.join('\n').trim());
      current = match[1].trim().toLowerCase();
      buf.length = 0;
    } else if (current) {
      buf.push(line);
    }
  }
  if (current) sections.set(current, buf.join('\n').trim());
  return sections;
}

/**
 * Parse `.taskflow/bots/<botId>.SOUL.md`. Strips any forbidden permission/executor keys (C06).
 * @param {string} markdown
 */
export function parseSoulMarkdown(markdown) {
  const text = String(markdown ?? '').replace(/\r\n/gu, '\n');
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(text);
  const meta = {};
  const ignoredForbiddenKeys = [];
  let body = text;
  if (fmMatch) {
    body = fmMatch[2];
    for (const line of fmMatch[1].split('\n')) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = parseFrontmatterValue(line.slice(idx + 1));
      if (FORBIDDEN_SOUL_KEYS.has(key)) {
        ignoredForbiddenKeys.push(key);
        continue;
      }
      meta[key] = val;
    }
  }
  const sections = splitSections(body);
  const personaRaw = sections.get('persona') || '';
  const summaryRaw = sections.get('handoff summary') || '';
  const cleanPlaceholder = v => (v === '（未设置角色说明）' || v === '（暂无交接摘要）' ? '' : v);
  const modulePaths = Array.isArray(meta.modulePaths)
    ? meta.modulePaths.map(p => String(p || '').trim()).filter(Boolean)
    : ['*'];

  return {
    displayName: typeof meta.displayName === 'string' && meta.displayName.trim() ? meta.displayName.trim() : null,
    specialty: typeof meta.specialty === 'string' ? meta.specialty.trim() : null,
    modulePaths: modulePaths.length ? modulePaths : ['*'],
    systemPersona: cleanPlaceholder(personaRaw),
    lastSummary: cleanPlaceholder(summaryRaw),
    ignoredForbiddenKeys,
  };
}

/**
 * Serialize active non-superseded memories for a resident bot into `.taskflow/bots/<botId>.MEMORY.md`.
 * @param {any} bot
 * @param {any[]} entries
 */
export function serializeMemoryMarkdown(bot, entries = []) {
  const sorted = [...entries].sort((a, b) => logicalEntryKey(a).localeCompare(logicalEntryKey(b)));
  const lines = [
    `# ${String(bot.displayName || bot.botId)} · MEMORY`,
    '',
    `<!-- tf-bot: botId=${String(bot.botId)} role=${String(bot.role)} -->`,
    '<!-- Edit existing entries or append new `### Title` sections. Never store secrets here. -->',
    '',
  ];
  if (!sorted.length) {
    lines.push('_（暂无已沉淀的长期记忆条目）_', '');
    return lines.join('\n');
  }
  for (const entry of sorted) {
    const key = logicalEntryKey(entry);
    const category = VALID_CATEGORIES.has(entry.category) ? entry.category : 'adr';
    const modulePath = String(entry.modulePath || '*').replace(/\s+/gu, ' ').trim();
    const title = redactSensitiveText(entry.title || '未命名记忆').replace(/\r?\n/gu, ' ').trim();
    const content = redactSensitiveText(entry.content || '').trim();
    lines.push(
      `<!-- tf-entry: key=${key} category=${category} modulePath=${encodeURIComponent(modulePath)} -->`,
      `### ${title}`,
      content,
      '',
    );
  }
  return lines.join('\n');
}

const ENTRY_TAG_RE = /^<!--\s*tf-entry:\s*key=([A-Za-z0-9_-]+)(?:\s+category=([a-z_]+))?(?:\s+modulePath=([^\s]+))?\s*-->$/u;

/**
 * Parse `.taskflow/bots/<botId>.MEMORY.md` into normalized logical memory entries.
 * Human-authored `### Title` entries without metadata comments receive stable derived keys.
 * @param {string} markdown
 */
export function parseMemoryMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/gu, '\n').split('\n');
  const entries = [];
  let pendingMeta = null;
  let current = null;

  const flush = () => {
    if (!current) return;
    const content = current.lines.join('\n').trim();
    if (current.title && content) {
      const key = current.entryKey || logicalEntryKey(current);
      entries.push({
        entryKey: key,
        category: VALID_CATEGORIES.has(current.category) ? current.category : 'convention',
        modulePath: current.modulePath || '*',
        title: current.title,
        content,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const tagMatch = ENTRY_TAG_RE.exec(line.trim());
    if (tagMatch) {
      flush();
      let modulePath = '*';
      if (tagMatch[3]) {
        try {
          modulePath = decodeURIComponent(tagMatch[3]);
        } catch {
          modulePath = '*';
        }
      }
      pendingMeta = {
        entryKey: tagMatch[1],
        category: tagMatch[2] || 'adr',
        modulePath,
      };
      continue;
    }
    const headMatch = /^###\s+(.+?)\s*$/u.exec(line);
    if (headMatch) {
      flush();
      current = {
        entryKey: pendingMeta?.entryKey || null,
        category: pendingMeta?.category || 'convention',
        modulePath: pendingMeta?.modulePath || '*',
        title: headMatch[1].trim(),
        lines: [],
      };
      pendingMeta = null;
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return entries;
}
