import path from 'node:path';
import { parse } from 'acorn';

const maxGraphEntries = 120;
const inertTags = new Set(['template', 'svg', 'math']);
const rawTags = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'noscript', 'iframe']);

function attributes(tag, offset) {
  const values = new Map();
  const pattern = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
  pattern.lastIndex = offset;
  while (pattern.lastIndex < tag.length) {
    const match = pattern.exec(tag);
    if (!match) break;
    const key = match[1].toLowerCase();
    if (!values.has(key)) values.set(key, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return values;
}

// Only explicit module script tags in static HTML are evidence. Ignore script-like
// text in comments, inert subtrees, quoted attributes and raw-text elements.
function entriesInHtml(html) {
  const entries = [], stack = [];
  let index = 0, line = 1, lastIndex = 0;
  while ((index = html.indexOf('<', index)) !== -1) {
    line += (html.slice(lastIndex, index).match(/\n/g) ?? []).length;
    lastIndex = index;
    if (html.startsWith('<!--', index)) {
      const end = html.indexOf('-->', index + 4); if (end < 0) return null;
      index = end + 3; continue;
    }
    if (html.startsWith('<!', index) || html.startsWith('<?', index)) {
      const doctype = /^<!doctype\s+html\s*>/iu.exec(html.slice(index, index + 80));
      if (!doctype) return null;
      index += doctype[0].length;
      continue;
    }
    const start = /^<(\/?)([A-Za-z][\w:-]*)\b/u.exec(html.slice(index, index + 80));
    if (!start) { index++; continue; }
    const name = start[2].toLowerCase(), closing = start[1] === '/';
    const tagStart = index;
    let quote;
    for (index += start[0].length; index < html.length; index++) {
      const c = html[index];
      if (quote) { if (c === quote) quote = undefined; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (index === html.length) return null;
    const tag = html.slice(tagStart, ++index);
    if (closing) { if (stack.at(-1) === name) stack.pop(); continue; }
    if (inertTags.has(name) && !(name !== 'template' && tag.endsWith('/>'))) stack.push(name);
    if (!stack.length && name === 'base') return null;
    if (!stack.length && name === 'script') {
      const attrs = attributes(tag, start[0].length);
      const type = attrs.get('type')?.trim().toLowerCase();
      // Import maps and inline module roots can establish a different graph.
      if (type === 'importmap' || type === 'module' && !attrs.get('src')) return null;
      if (type === 'module') entries.push({ line, src: attrs.get('src') });
      if (entries.length > maxGraphEntries) return null;
    }
    if (rawTags.has(name)) {
      const end = new RegExp('</' + name + '\\s*>', 'ig'); end.lastIndex = index;
      if (!end.exec(html)) return null;
      index = end.lastIndex;
    }
  }
  return entries;
}

function localTarget(from, specifier, html = false) {
  if (typeof specifier !== 'string' || !/^[A-Za-z0-9_./-]+$/u.test(specifier) || specifier.startsWith('//')
    || !html && !/^(?:\/|\.\.?\/)/u.test(specifier)) return null;
  const file = specifier.startsWith('/') ? path.posix.normalize('public' + specifier) : path.posix.join(path.posix.dirname(from), specifier);
  return file.startsWith('public/') ? file : null;
}

export function reviewModuleEntries(source) {
  const pages = [...source.keys()].filter(file => /^public\/.+\.html$/iu.test(file));
  const modules = [...source.keys()].filter(file => /^public\/.+\.m?js$/u.test(file)).sort();
  if (!pages.length || pages.length > 8 || !modules.length) return undefined;
  const parsed = new Map(), evidence = [];
  let edges = 0, scannedBytes = 0;
  function content(file) {
    const text = source.get(file).join('\n');
    const bytes = Buffer.byteLength(text);
    scannedBytes += bytes;
    if (bytes > 256 * 1024 || scannedBytes > 1024 * 1024) throw new Error('Module source budget');
    return text;
  }
  try {
    for (const page of pages) {
      const tags = entriesInHtml(content(page));
      if (!tags?.length) continue;
      const entries = tags.map(({ line, src }) => ({ line, file: localTarget(page, src, true) }));
      if (entries.some(entry => !modules.includes(entry.file))) continue;
      const reached = new Set(), imports = [], pending = entries.map(entry => entry.file);
      while (pending.length) {
        const file = pending.pop(); if (reached.has(file)) continue;
        reached.add(file);
        if (!parsed.has(file)) {
          const tree = parse(content(file), { sourceType: 'module', ecmaVersion: 'latest', locations: true });
          parsed.set(file, tree.body.filter(node => ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source)
            .map(node => ({ from: file, line: node.loc.start.line, to: localTarget(file, node.source.value) })));
        }
        for (const edge of parsed.get(file)) {
          if (!modules.includes(edge.to) || ++edges > maxGraphEntries) return undefined;
          imports.push(edge); pending.push(edge.to);
        }
      }
      evidence.push({ page, entries, imports, outsideStaticGraph: modules.filter(file => !reached.has(file)) });
    }
  } catch { return undefined; }
  return evidence.length && Buffer.byteLength(JSON.stringify(evidence)) <= 16384 ? evidence : undefined;
}
