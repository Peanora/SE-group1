const {
  SCHEMA_VERSION,
  validateDocument,
  updateTask,
  addTask,
  clone,
  dayNumber,
  dateFromDay,
} = window.GanttModel;

const KEY = 'xuke-gantt-document';
const $ = (id) => document.getElementById(id);
let documentState = { schemaVersion: SCHEMA_VERSION, tasks: [] };
let undoStack = [];
let redoStack = [];
let selected = new Set();
let editingId = null;
let dirty = false;
let formDirty = false;
let corruptBackup = null;
let dragState = null;
let composing = false;

function showBanner(message, error = false) {
  const banner = $('banner');
  banner.textContent = message;
  banner.classList.toggle('error', error);
  banner.hidden = false;
}
function hideBanner() {
  $('banner').hidden = true;
}
function setDirty(value) {
  dirty = value;
  $('save-state').textContent = value ? '未保存' : '已保存';
  $('save-state').classList.toggle('unsaved', value);
}
function showStorage(message, backup = null) {
  corruptBackup = backup;
  $('storage-message').textContent = message;
  if (!$('storage-dialog').open) $('storage-dialog').showModal();
  showBanner(message, true);
}
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(documentState));
    setDirty(false);
    return true;
  } catch (error) {
    setDirty(true);
    showStorage(
      `保存失败：${error?.name === 'QuotaExceededError' ? '浏览器存储空间已满' : '本地存储不可用'}。请先导出备份，再清理或重置存储。`,
    );
    return false;
  }
}
function load() {
  try {
    const raw = localStorage.getItem(KEY) ?? localStorage.getItem('tasks');
    if (raw === null) return;
    try {
      documentState = validateDocument(JSON.parse(raw));
    } catch (error) {
      showStorage(
        `本地数据无法读取：${error.message}。可导出原始备份或重置存储。`,
        raw,
      );
      return;
    }
    if (JSON.stringify(JSON.parse(raw)) !== JSON.stringify(documentState))
      save();
  } catch {
    showStorage('无法访问浏览器本地存储。当前仍可编辑，请及时导出备份。');
    setDirty(true);
  }
}
function commit(next, message) {
  hideBanner();
  const before = JSON.stringify(documentState);
  const after = JSON.stringify(next);
  if (before === after) return;
  undoStack.push(before);
  redoStack = [];
  documentState = next;
  selected = new Set(
    [...selected].filter((id) => next.tasks.some((task) => task.id === id)),
  );
  render();
  if (save()) showBanner(message);
}
function perform(action, message) {
  hideBanner();
  try {
    commit(action(), message);
  } catch (error) {
    showBanner(error.message || '操作失败', true);
  }
}
function undo() {
  hideBanner();
  if (!undoStack.length) return;
  redoStack.push(JSON.stringify(documentState));
  documentState = JSON.parse(undoStack.pop());
  selected.clear();
  render();
  if (save()) showBanner('已撤销');
}
function redo() {
  hideBanner();
  if (!redoStack.length) return;
  undoStack.push(JSON.stringify(documentState));
  documentState = JSON.parse(redoStack.pop());
  selected.clear();
  render();
  if (save()) showBanner('已重做');
}
function download(content, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([content], { type: 'application/json;charset=utf-8' }),
  );
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
function exportData() {
  download(JSON.stringify(documentState, null, 2), 'project-gantt.json');
}
function dateToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
function visibleTasks() {
  const query = $('search').value.trim().toLocaleLowerCase();
  const group = $('group-filter').value;
  const sort = $('sort').value;
  const tasks = documentState.tasks.filter(
    (task) =>
      (!group || task.group === group) &&
      (!query ||
        `${task.name} ${task.group}`.toLocaleLowerCase().includes(query)),
  );
  tasks.sort((a, b) => {
    let result = 0;
    if (sort === 'name' || sort === 'group')
      result = a[sort].localeCompare(b[sort], 'zh-CN');
    else if (sort === 'start' || sort === 'end')
      result = a[sort].localeCompare(b[sort]);
    return result || a.order - b.order || a.id.localeCompare(b.id);
  });
  return tasks;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, testId, handler, className = '') {
  const node = el('button', className, text);
  node.type = 'button';
  node.dataset.testid = testId;
  node.addEventListener('click', handler);
  return node;
}
function renderGroups() {
  const filter = $('group-filter');
  const prior = filter.value;
  filter.replaceChildren(new Option('全部分组', ''));
  [...new Set(documentState.tasks.map((task) => task.group))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .forEach((group) => filter.add(new Option(group, group)));
  filter.value = prior;
}
function render() {
  renderGroups();
  const tasks = visibleTasks();
  $('stat-total').textContent = String(documentState.tasks.length);
  $('stat-locked').textContent = String(
    documentState.tasks.filter((task) => task.locked).length,
  );
  $('stat-deps').textContent = String(
    documentState.tasks.reduce(
      (sum, task) => sum + task.dependencies.length,
      0,
    ),
  );
  $('stat-visible').textContent = String(tasks.length);
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  $('delete-selected').disabled = !tasks.some((task) => selected.has(task.id));
  $('select-all').checked =
    tasks.length > 0 && tasks.every((task) => selected.has(task.id));
  $('select-all').indeterminate =
    tasks.some((task) => selected.has(task.id)) &&
    !tasks.every((task) => selected.has(task.id));
  $('empty').hidden = tasks.length !== 0;
  $('empty').querySelector('h3').textContent = documentState.tasks.length
    ? '没有符合条件的任务'
    : '时间线还没有任务';
  $('empty').querySelector('p').textContent = documentState.tasks.length
    ? '尝试调整搜索或分组筛选。'
    : '创建第一项任务，开始安排项目节奏。';
  const head = $('days-head');
  const list = $('task-list');
  head.replaceChildren();
  list.replaceChildren();
  if (!tasks.length) return;
  const firstDay = Math.min(...tasks.map((task) => dayNumber(task.start))) - 14;
  const lastDay = Math.max(...tasks.map((task) => dayNumber(task.end))) + 14;
  const days = lastDay - firstDay + 1;
  const headFragment = document.createDocumentFragment();
  for (let offset = 0; offset < days; offset++) {
    const date = dateFromDay(firstDay + offset);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const cell = el(
      'div',
      `day-head${weekday === 0 || weekday === 6 ? ' weekend' : ''}${date.endsWith('-01') ? ' first-month' : ''}`,
      date.slice(8),
    );
    cell.title = date;
    headFragment.append(cell);
  }
  head.append(headFragment);
  const fragment = document.createDocumentFragment();
  for (const task of tasks) fragment.append(renderRow(task, firstDay, days));
  list.append(fragment);
}
function renderRow(task, firstDay, days) {
  const row = el('div', 'task-row');
  row.dataset.taskId = task.id;
  row.dataset.testid = 'task-card';
  const meta = el('div', 'task-meta');
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  checkbox.checked = selected.has(task.id);
  checkbox.dataset.testid = 'task-select';
  checkbox.setAttribute('aria-label', `选择 ${task.name}`);
  checkbox.addEventListener('change', () => {
    checkbox.checked ? selected.add(task.id) : selected.delete(task.id);
    render();
  });
  const grip = el('button', 'grip', '⋮⋮');
  grip.type = 'button';
  grip.draggable = true;
  grip.title = '拖动调整顺序';
  grip.dataset.testid = 'reorder-handle';
  grip.setAttribute('aria-label', `调整 ${task.name} 顺序`);
  grip.addEventListener('dragstart', (event) => {
    dragState = { type: 'row', id: task.id };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', task.id);
  });
  const titleWrap = el('div', 'task-title-wrap');
  const title = el('span', 'task-title', task.name);
  title.title = '双击可快速编辑名称';
  title.addEventListener('dblclick', () => startInlineEdit(task.id, titleWrap));
  const sub = el(
    'div',
    'task-sub',
    `${task.group || '未分组'} · ${task.start} → ${task.end}${task.locked ? ' · 已锁定' : ''}`,
  );
  titleWrap.append(title, sub);
  const actions = el('div', 'row-actions');
  actions.append(
    button('编辑', 'task-edit-button', () => openEditor(task.id)),
    button('删除', 'task-delete-button', () => openDelete([task.id])),
  );
  meta.append(checkbox, grip, titleWrap, actions);
  row.append(meta);
  row.addEventListener('dragover', (event) => {
    if (dragState?.type === 'row' && dragState.id !== task.id) {
      event.preventDefault();
      row.classList.add('drop-row');
    }
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-row'));
  row.addEventListener('drop', (event) => {
    if (dragState?.type !== 'row') return;
    event.preventDefault();
    row.classList.remove('drop-row');
    reorder(dragState.id, task.id);
    dragState = null;
  });
  const dates = el('div', 'days-row');
  const start = dayNumber(task.start) - firstDay;
  const end = dayNumber(task.end) - firstDay;
  for (let index = 0; index < days; index++) {
    const day = firstDay + index;
    const weekday = new Date(day * 86400000).getUTCDay();
    const cell = el(
      'div',
      `day-cell${weekday === 0 || weekday === 6 ? ' weekend' : ''}`,
    );
    cell.dataset.day = String(day);
    cell.dataset.taskId = task.id;
    cell.addEventListener('dragover', (event) => {
      if (dragState?.type === 'bar') {
        event.preventDefault();
        cell.classList.add('drop-target');
      }
    });
    cell.addEventListener('dragleave', () =>
      cell.classList.remove('drop-target'),
    );
    cell.addEventListener('drop', (event) => {
      if (dragState?.type !== 'bar') return;
      event.preventDefault();
      event.stopPropagation();
      cell.classList.remove('drop-target');
      moveBar(dragState, day);
      dragState = null;
    });
    if (index >= start && index <= end) {
      const bar = el(
        'div',
        `bar-cell${index === start ? ' first' : ''}${index === end ? ' last' : ''}${task.locked ? ' locked' : ''}`,
      );
      bar.draggable = true;
      bar.dataset.testid = 'gantt-bar';
      bar.title = `${task.name} · ${task.start} 至 ${task.end}`;
      bar.addEventListener('dragstart', (event) => {
        const edge = event.target.closest('.edge');
        dragState = {
          type: 'bar',
          id: task.id,
          mode: edge?.dataset.edge || 'move',
          sourceDay: day,
        };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', task.id);
      });
      if (index === start) {
        const edge = el('span', 'edge left');
        edge.draggable = true;
        edge.dataset.edge = 'left';
        edge.dataset.testid = 'gantt-left-edge';
        edge.title = '拖动调整开始日期';
        bar.append(edge);
      }
      if (index === end) {
        const edge = el('span', 'edge right');
        edge.draggable = true;
        edge.dataset.edge = 'right';
        edge.dataset.testid = 'gantt-right-edge';
        edge.title = '拖动调整结束日期';
        bar.append(edge);
      }
      cell.append(bar);
    }
    dates.append(cell);
  }
  row.append(dates);
  return row;
}
function startInlineEdit(id, wrap) {
  const task = documentState.tasks.find((item) => item.id === id);
  if (!task) return;
  const original = wrap.querySelector('.task-title');
  const input = el('input', 'inline-name');
  input.value = task.name;
  input.dataset.testid = 'inline-name-input';
  original.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const cancel = () => {
    if (!done) {
      done = true;
      input.replaceWith(original);
    }
  };
  const finish = () => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (!name) {
      input.replaceWith(original);
      showBanner('任务名称不能为空', true);
      return;
    }
    perform(() => updateTask(documentState, id, { name }), '任务名称已更新');
    if (input.isConnected) input.replaceWith(original);
  };
  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  });
  input.addEventListener('blur', finish);
}
function reorder(id, targetId) {
  if (id === targetId) return;
  perform(() => {
    const next = clone(documentState);
    const visible = visibleTasks();
    const slots = visible.map((t) => t.order).sort((a, b) => a - b);
    const from = visible.findIndex((t) => t.id === id),
      to = visible.findIndex((t) => t.id === targetId);
    if (from < 0 || to < 0) throw new Error('任务不存在');
    visible.splice(to, 0, ...visible.splice(from, 1));
    const order = new Map(visible.map((t, i) => [t.id, slots[i]]));
    for (const task of next.tasks)
      if (order.has(task.id)) task.order = order.get(task.id);
    $('sort').value = 'order';
    return validateDocument(next);
  }, '任务顺序已调整');
}
function moveBar(drag, day) {
  const task = documentState.tasks.find((item) => item.id === drag.id);
  if (!task) return;
  const delta = day - drag.sourceDay;
  if (!delta) return;
  const patch = {};
  if (drag.mode === 'move' || drag.mode === 'left')
    patch.start = dateFromDay(dayNumber(task.start) + delta);
  if (drag.mode === 'move' || drag.mode === 'right')
    patch.end = dateFromDay(dayNumber(task.end) + delta);
  perform(() => updateTask(documentState, drag.id, patch), '任务日期已更新');
}
function fillEditor(task) {
  $('editor-title').textContent = task ? '编辑任务' : '新建任务';
  $('task-name').value = task?.name ?? '';
  $('task-group').value = task?.group ?? '';
  $('task-start').value = task?.start ?? dateToday();
  $('task-end').value = task?.end ?? dateToday();
  $('task-locked').checked = task?.locked ?? false;
}
function openEditor(id = null) {
  hideBanner();
  $('form-error').hidden = true;
  formDirty = false;
  editingId = id;
  const task = documentState.tasks.find((item) => item.id === id);
  fillEditor(task);
  const deps = $('deps-list');
  deps.replaceChildren();
  for (const candidate of documentState.tasks) {
    if (candidate.id === id) continue;
    const label = el('label');
    const input = el('input');
    input.type = 'checkbox';
    input.value = candidate.id;
    input.checked = task?.dependencies.includes(candidate.id) ?? false;
    input.dataset.testid = 'dependency-checkbox';
    label.append(input, document.createTextNode(candidate.name));
    deps.append(label);
  }
  if (!deps.children.length) deps.textContent = '暂无其他任务';
  $('editor').showModal();
  $('task-name').focus();
}
function closeEditor() {
  $('editor').close();
  formDirty = false;
  editingId = null;
  $('form-error').hidden = true;
}
function submitTask(event) {
  event.preventDefault();
  hideBanner();
  $('form-error').hidden = true;
  const form = $('task-form');
  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }
  const name = $('task-name').value.trim();
  const group = $('task-group').value.trim();
  const start = $('task-start').value;
  const end = $('task-end').value;
  const dependencies = [
    ...$('deps-list').querySelectorAll('input:checked'),
  ].map((input) => input.value);
  const saveButton = $('save-task');
  saveButton.disabled = true;
  try {
    if (!name) throw new Error('任务名称不能为空');
    const next = editingId
      ? updateTask(documentState, editingId, {
          name,
          group,
          start,
          end,
          locked: $('task-locked').checked,
          dependencies,
        })
      : addTask(documentState, {
          id: crypto.randomUUID(),
          name,
          group,
          start,
          end,
          locked: $('task-locked').checked,
          dependencies,
          order:
            Math.max(-1, ...documentState.tasks.map((task) => task.order)) + 1,
        });
    commit(next, editingId ? '任务已更新' : '任务已创建');
    closeEditor();
  } catch (error) {
    $('form-error').textContent = error.message;
    $('form-error').hidden = false;
  } finally {
    saveButton.disabled = false;
  }
}
function openDelete(ids) {
  hideBanner();
  $('confirm-text').textContent =
    `确定删除 ${ids.length} 项任务？其余任务对它们的依赖将一并移除。`;
  $('confirm-delete').dataset.ids = JSON.stringify(ids);
  $('confirm').showModal();
}
function deleteTasks() {
  const ids = new Set(JSON.parse($('confirm-delete').dataset.ids));
  $('confirm').close();
  perform(() => {
    const next = clone(documentState);
    next.tasks = next.tasks.filter((task) => !ids.has(task.id));
    next.tasks.forEach((task) => {
      task.dependencies = task.dependencies.filter((dep) => !ids.has(dep));
    });
    return validateDocument(next);
  }, `已删除 ${ids.size} 项任务`);
}
async function importFile(event) {
  hideBanner();
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const raw = await file.text();
    const next = validateDocument(JSON.parse(raw));
    commit(next, `已导入 ${next.tasks.length} 项任务`);
  } catch (error) {
    showBanner(`导入失败：${error.message}`, true);
  } finally {
    event.target.value = '';
  }
}
function resetStorage() {
  hideBanner();
  try {
    localStorage.removeItem(KEY);
    localStorage.removeItem('tasks');
    documentState = { schemaVersion: SCHEMA_VERSION, tasks: [] };
    undoStack = [];
    redoStack = [];
    selected.clear();
    setDirty(false);
    $('storage-dialog').close();
    render();
    showBanner('本地数据已重置');
  } catch {
    showStorage('重置失败：浏览器无法访问本地存储。请检查浏览器设置。');
  }
}

$('new-task').addEventListener('click', () => openEditor());
$('empty-add').addEventListener('click', () => openEditor());
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('export').addEventListener('click', exportData);
$('import-file').addEventListener('change', importFile);
$('search').addEventListener('input', () => {
  hideBanner();
  render();
});
$('group-filter').addEventListener('change', render);
$('sort').addEventListener('change', render);
$('select-all').addEventListener('change', (event) => {
  for (const task of visibleTasks())
    event.target.checked ? selected.add(task.id) : selected.delete(task.id);
  render();
});
$('delete-selected').addEventListener('click', () =>
  openDelete(
    visibleTasks()
      .filter((task) => selected.has(task.id))
      .map((task) => task.id),
  ),
);
$('task-form').addEventListener('submit', submitTask);
$('task-form').addEventListener('input', () => {
  formDirty = true;
  $('form-error').hidden = true;
});
$('task-form').addEventListener(
  'invalid',
  (event) => {
    $('form-error').textContent =
      `${event.target.closest('label')?.firstChild?.textContent?.trim() || '输入项'}：请填写有效内容`;
    $('form-error').hidden = false;
  },
  true,
);
$('task-form').addEventListener('compositionstart', () => {
  composing = true;
});
$('task-form').addEventListener('compositionend', () => {
  composing = false;
});
$('task-form').addEventListener('keydown', (event) => {
  if (
    event.key === 'Enter' &&
    (event.isComposing || composing || event.keyCode === 229)
  )
    event.preventDefault();
});
document
  .querySelectorAll('.close-dialog')
  .forEach((node) => node.addEventListener('click', closeEditor));
document
  .querySelectorAll('.close-confirm')
  .forEach((node) =>
    node.addEventListener('click', () => $('confirm').close()),
  );
$('confirm-delete').addEventListener('click', deleteTasks);
$('storage-export').addEventListener('click', () =>
  download(
    corruptBackup ?? JSON.stringify(documentState, null, 2),
    corruptBackup
      ? 'project-gantt-raw-backup.json'
      : 'project-gantt-backup.json',
  ),
);
$('storage-reset').addEventListener('click', resetStorage);
$('storage-close').addEventListener('click', () => $('storage-dialog').close());
for (const dialog of document.querySelectorAll('dialog'))
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && dialog.id !== 'storage-dialog')
      dialog.id === 'editor' ? closeEditor() : dialog.close();
  });
document.addEventListener('dragend', () => {
  dragState = null;
  document
    .querySelectorAll('.drop-target,.drop-row')
    .forEach((node) => node.classList.remove('drop-target', 'drop-row'));
});
document.addEventListener('keydown', (event) => {
  if (event.isComposing || composing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    if ($('editor').open) closeEditor();
    else if ($('confirm').open) $('confirm').close();
    else if ($('storage-dialog').open) $('storage-dialog').close();
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  if (event.key.toLowerCase() === 'z') {
    event.preventDefault();
    event.shiftKey ? redo() : undo();
  }
  if (event.key.toLowerCase() === 'y') {
    event.preventDefault();
    redo();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (dirty || formDirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});
load();
render();
