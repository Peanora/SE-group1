export function sourceElement(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function sourceDisclosure(label, ...children) {
  const details = sourceElement('details');
  details.append(sourceElement('summary', label), ...children);
  return details;
}

function control(label, handler) {
  const button = sourceElement('button', label);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

function readSections(source) {
  let title = source.filename;
  let section = { title: '需求正文', entries: [{ title: '', lines: [] }] };
  let entry = section.entries[0];
  let fence = null;
  const sections = [section];
  for (const line of source.content.split(/\r\n|\r|\n/u)) {
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/u);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      entry.lines.push(line);
      continue;
    }
    const heading = !fence && line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/u);
    if (!heading) { entry.lines.push(line); continue; }
    const headingTitle = heading[2].replace(/[ \t]+#+[ \t]*$/u, '').trim();
    if (heading[1].length === 1 && sections.length === 1 && !entry.lines.some(value => value.trim())) {
      title = headingTitle; continue;
    }
    if (heading[1].length <= 2) {
      section = { title: headingTitle, entries: [{ title: '', lines: [] }] };
      sections.push(section);
      entry = section.entries[0];
    } else {
      entry = { title: headingTitle, lines: [] };
      section.entries.push(entry);
    }
  }
  return { title, sections: sections.length > 1 && !sections[0].entries.some(value => value.title || value.lines.some(line => line.trim())) ? sections.slice(1) : sections };
}

function appendHighlight(element, text, term) {
  const start = term ? text.toLocaleLowerCase().indexOf(term) : -1;
  if (start < 0) { element.textContent = text; return; }
  element.append(text.slice(0, start), sourceElement('mark', text.slice(start, start + term.length)), text.slice(start + term.length));
}

export function createSourceReader() {
  const heading = sourceElement('h3'), tools = sourceElement('div', null, 'sc-reader-tools');
  const search = sourceElement('input');
  search.type = 'search'; search.maxLength = 100; search.placeholder = '搜索需求正文';
  search.setAttribute('aria-label', '搜索需求正文');
  const rawButton = control('查看原文', () => {
    raw = !raw;
    search.value = '';
    render();
  });
  tools.append(heading, search, rawButton);
  const outline = sourceElement('nav', null, 'sc-outline'), chapter = sourceElement('select');
  outline.setAttribute('aria-label', '文档目录'); chapter.setAttribute('aria-label', '需求章节');
  chapter.className = 'sc-chapter-select';
  const article = sourceElement('article', null, 'sc-document');
  const body = sourceElement('div', null, 'sc-reader-body'), element = sourceElement('div');
  body.append(outline, article); element.append(tools, chapter, body);
  let source, versionKey, doc, chapterIndex = 0, raw = false, highlight = '';
  const openEntries = new Map();

  function select(index) {
    chapterIndex = index;
    search.value = ''; highlight = ''; raw = false;
    render();
  }

  function selectMatch(index, entryIndex, term) {
    chapterIndex = index;
    search.value = ''; highlight = term;
    openEntries.set(index + ':' + entryIndex, true);
    render();
    article.querySelectorAll('[data-entry]')[entryIndex]?.focus();
  }

  function renderResults(term) {
    const results = sourceElement('ul', null, 'sc-search-results');
    let count = 0;
    doc.sections.forEach((section, index) => section.entries.forEach((entry, entryIndex) => {
      const line = [section.title, entry.title, ...entry.lines].find(value => value.toLocaleLowerCase().includes(term));
      if (line === undefined) return;
      count++;
      if (count > 25) return;
      const match = line.toLocaleLowerCase().indexOf(term);
      const from = Math.max(0, match - 40), to = Math.min(line.length, match + term.length + 60);
      const button = control(entry.title ? section.title + ' / ' + entry.title : section.title, () => selectMatch(index, entryIndex, term));
      const snippet = sourceElement('span');
      appendHighlight(snippet, (from ? '…' : '') + line.slice(from, to) + (to < line.length ? '…' : ''), term);
      button.append(snippet);
      const row = sourceElement('li'); row.append(button); results.append(row);
    }));
    const status = sourceElement('p', count ? `${count} 个匹配段落${count > 25 ? '，显示前 25 个' : ''}` : '未找到匹配的需求。', 'sc-muted');
    status.setAttribute('role', 'status'); article.append(status, results);
  }

  function render() {
    if (!source) return;
    const term = search.value.trim().toLocaleLowerCase();
    rawButton.textContent = raw ? '返回阅读' : '查看原文';
    outline.hidden = raw || !!term; chapter.hidden = outline.hidden;
    body.classList.toggle('sc-single-column', outline.hidden);
    for (const [index, button] of [...outline.querySelectorAll('button')].entries()) button.setAttribute('aria-pressed', String(index === chapterIndex));
    chapter.value = String(chapterIndex);
    article.replaceChildren();
    if (raw) { article.append(sourceElement('pre', source.content, 'sc-raw')); return; }
    if (term) { renderResults(term); return; }
    const section = doc.sections[chapterIndex];
    const title = sourceElement('h4'); appendHighlight(title, section.title, highlight); article.append(title);
    section.entries.forEach((entry, index) => {
      const text = sourceElement('div', null, 'sc-reading-text');
      appendHighlight(text, entry.lines.join('\n').trim(), highlight);
      if (!entry.title) {
        text.dataset.entry = ''; text.tabIndex = -1;
        article.append(text); return;
      }
      const details = sourceDisclosure(entry.title, text);
      const summary = details.firstElementChild;
      summary.dataset.entry = ''; appendHighlight(summary, entry.title, highlight);
      const key = chapterIndex + ':' + index;
      details.open = openEntries.get(key) ?? index === 1;
      details.addEventListener('toggle', () => { if (details.isConnected) openEntries.set(key, details.open); });
      article.append(details);
    });
  }

  chapter.addEventListener('change', () => select(Number(chapter.value)));
  search.addEventListener('input', () => { raw = false; highlight = ''; render(); });
  return { element, setSource(next, key) {
    if (versionKey === key && source?.filename === next.filename && source.content === next.content) return;
    source = next; versionKey = key; doc = readSections(source);
    chapterIndex = Math.max(0, doc.sections.findIndex(section => section.title === '功能需求'));
    search.value = ''; highlight = ''; raw = false; openEntries.clear();
    heading.textContent = doc.title;
    outline.replaceChildren(sourceElement('p', '文档目录', 'sc-muted'));
    chapter.replaceChildren();
    doc.sections.forEach((section, index) => {
      const button = control(section.title, () => select(index));
      const option = sourceElement('option', section.title); option.value = String(index);
      outline.append(button); chapter.append(option);
    });
    render();
  } };
}

const lines = value => value.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];

export function sourceDifference(before, after) {
  const oldLines = lines(before.content), newLines = lines(after.content);
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(oldLines.length, newLines.length) && oldLines[prefix] === newLines[prefix]) prefix++;
  while (suffix < Math.min(oldLines.length, newLines.length) - prefix && oldLines.at(-1 - suffix) === newLines.at(-1 - suffix)) suffix++;
  const removed = oldLines.slice(prefix, oldLines.length - suffix).join('');
  const added = newLines.slice(prefix, newLines.length - suffix).join('');
  return {
    rename: before.filename === after.filename ? null : { from: before.filename, to: after.filename },
    blocks: removed || added ? [{ oldStartLine: prefix + 1, newStartLine: prefix + 1, removed, added }] : []
  };
}

function displayBlocks(block) {
  const old = lines(block.removed ?? '').map(line => line.replace(/[\r\n]+$/u, ''));
  const next = lines(block.added ?? '').map(line => line.replace(/[\r\n]+$/u, ''));
  let head = 0, tail = 0;
  while (head < Math.min(old.length, next.length) && old[head] === next[head]) head++;
  while (tail < Math.min(old.length, next.length) - head && old.at(-tail - 1) === next.at(-tail - 1)) tail++;
  const left = old.slice(head, old.length - tail), right = next.slice(head, next.length - tail);
  if (!left.length && !right.length) return [];
  const oldStart = block.oldStartLine + head, newStart = block.newStartLine + head;
  const rightText = new Set(right.filter(line => line.trim()));
  if ((left.length + 1) * (right.length + 1) > 65536 || !left.some(line => rightText.has(line))) {
    return [{ oldStart, newStart, removed: left, added: right }];
  }

  // Bound the work of skipping unchanged context in the presentation. The server's raw block stays intact.
  const columns = right.length + 1;
  const lengths = new Uint16Array((left.length + 1) * columns);
  const at = (i, j) => i * columns + j;
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      lengths[at(i, j)] = left[i] === right[j] ? 1 + lengths[at(i + 1, j + 1)] : Math.max(lengths[at(i + 1, j)], lengths[at(i, j + 1)]);
    }
  }
  const result = [];
  let i = 0, j = 0, active = null;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) { active = null; i++; j++; continue; }
    if (!active) {
      active = { oldStart: oldStart + i, newStart: newStart + j, removed: [], added: [] };
      result.push(active);
    }
    if (i < left.length && (j === right.length || lengths[at(i + 1, j)] >= lengths[at(i, j + 1)])) active.removed.push(left[i++]);
    else active.added.push(right[j++]);
  }
  return result;
}

function sharedEdges(a, b) {
  let head = 0, tail = 0;
  while (head < Math.min(a.length, b.length) && a[head] === b[head]) head++;
  while (tail < Math.min(a.length, b.length) - head && a.at(-tail - 1) === b.at(-tail - 1)) tail++;
  return { head, tail };
}

function diffSide(label, tone, content, start, edges) {
  const side = sourceElement('section', null, `sc-diff-side sc-diff-${tone}`);
  const text = content.map((line, index) => ({ line, index })).filter(item => item.line.trim());
  side.append(sourceElement('h5', `${label} · ${content.length} ${text.length ? '行' : '个空行'}`));
  const excerpt = text.slice(0, 6);
  for (const { line, index } of excerpt) {
    const row = sourceElement('div', null, 'sc-diff-row'), value = sourceElement('span');
    if (edges) {
      const parts = Array.from(line), end = parts.length - edges.tail;
      value.append(parts.slice(0, edges.head).join(''), sourceElement('mark', parts.slice(edges.head, end).join('')), parts.slice(end).join(''));
    } else value.textContent = line.slice(0, 600) + (line.length > 600 ? '…' : '');
    row.append(sourceElement('span', String(start + index), 'sc-diff-number'), value); side.append(row);
  }
  if (text.length > excerpt.length || excerpt.some(({ line }) => line.length > 600)) side.append(sourceDisclosure('查看这一侧完整文本', sourceElement('pre', content.join('\n'), 'sc-raw')));
  return side;
}

export function sourceDiffView(diff, ...details) {
  const view = sourceElement('div', null, 'sc-diff');
  if (!diff) return view;
  if (diff.rename) view.append(sourceElement('p', `文件名变更 · ${diff.rename.from} → ${diff.rename.to}`, 'sc-diff-rename'));
  const raw = Array.isArray(diff.blocks) ? diff.blocks : [];
  const blocks = raw.flatMap(displayBlocks);
  const topics = [...new Set(blocks.flatMap(block => block.added.map(line => line.match(/^#{1,2}\s+(.+)$/u)?.[1]).filter(Boolean)))];
  if (topics.length) view.append(sourceElement('p', '改动章节 · ' + topics.slice(0, 4).join('、') + (topics.length > 4 ? ` 等 ${topics.length} 项` : ''), 'sc-muted'));
  if (blocks.length > 1) view.append(sourceElement('p', `${blocks.length} 处文本差异`, 'sc-muted'));
  const rows = blocks.slice(0, 18).map(block => {
    const row = sourceElement('div', null, 'sc-diff-layout');
    const paired = block.removed.length && block.added.length;
    if (paired) row.classList.add('sc-diff-paired');
    const edges = paired && block.removed.length === 1 && block.added.length === 1 && Math.max(block.removed[0].length, block.added[0].length) <= 600
      ? sharedEdges(Array.from(block.removed[0]), Array.from(block.added[0])) : null;
    if (block.removed.length) row.append(diffSide('原文中移除', 'removed', block.removed, block.oldStart, edges));
    if (block.added.length) row.append(diffSide('新版中加入', 'added', block.added, block.newStart, edges));
    return row;
  });
  view.append(...rows.slice(0, 3));
  if (rows.length > 3) view.append(sourceDisclosure('查看其余改动', ...rows.slice(3), ...(blocks.length > 18 ? [sourceElement('p', '更多改动可在原始差异中查看。', 'sc-muted')] : [])));
  if (!blocks.length && raw.length) view.append(sourceElement('p', '行尾格式有变化，正文文字一致。', 'sc-muted'));
  if (raw.length) {
    const exact = sourceElement('div', null, 'sc-exact-diff');
    for (const block of raw) {
      exact.append(sourceElement('p', `原文第 ${block.oldStartLine} 行 · 新版第 ${block.newStartLine} 行`));
      if (block.removed) exact.append(sourceElement('p', '删除的原文'), sourceElement('pre', block.removed, 'sc-raw'));
      if (block.added) exact.append(sourceElement('p', '新增的原文'), sourceElement('pre', block.added, 'sc-raw'));
    }
    details.unshift(sourceDisclosure('查看原始差异', exact));
  }
  if (details.length) view.append(sourceDisclosure('原文与记录详情', ...details));
  return view;
}
