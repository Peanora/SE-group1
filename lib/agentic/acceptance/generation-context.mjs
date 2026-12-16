import { clipTextHeadTail, estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { contextOverflow, measureWindow } from '../working-set.mjs';
import { rankedScenarioUi } from './playwright-whitebox.mjs';

const header = '## Frontend UI Source (exact data-testid, control types, handlers, and copy)';
const hardLimit = 48_000;
const sourceAllowance = 6200;

export function scenarioContext(files, scenario) {
  const { sections, shell, featureFiles, apiFiles } = rankedScenarioUi(files, scenario);
  const [feature, ...others] = featureFiles;
  const ui = [feature, ...shell, ...others].filter(Boolean);
  const references = JSON.stringify(scenario ?? '').toLowerCase();
  const sources = ui.map(file => file.content);
  // Omit transport-only helpers when they have no UI, scenario reference
  // or import from a frontend module. Spare context is not a reason to add them.
  const relevant = apiFiles.filter(file => {
    const name = file.path.split('/').at(-1);
    return !ui.length || references.includes(name.toLowerCase()) || sources.some(text => text.includes(name))
      || /data-testid|document\.|addEventListener|<button|<input/iu.test(file.content);
  });
  return { inventory: sections.join('\n\n'), files: ui.concat(relevant), ignored: apiFiles.filter(file => !relevant.includes(file)) };
}

function prepend(messages, context, ui) {
  const [system, task, ...feedback] = messages;
  const content = [context.head, ui && header + '\n' + ui, task.content].filter(Boolean).join('\n\n');
  return [system, { ...task, content }, ...feedback];
}

function sourceBlock(file) {
  return '### File: ' + file.path + '\n' + file.content;
}

// Keep complete, ranked modules when possible. The first relevant module
// gets a labelled head/tail excerpt only when it cannot fit on its own.
function excerpt(text, allowance) {
  let lo = 0, hi = Math.min(text.length, Math.ceil(allowance / 0.28));
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (estimateTokens(clipTextHeadTail(text, mid, 'ui_source')) <= allowance) lo = mid;
    else hi = mid;
  }
  return lo < 128 ? '' : clipTextHeadTail(text, lo, 'ui_source');
}

function focusFiles(files, allowance, ignored) {
  const selected = [], omitted = ignored.map(file => file.path);
  let remaining = allowance, truncated = false;
  for (const file of files) {
    const block = sourceBlock(file);
    const size = estimateTokens(block) + 2;
    if (size <= remaining) {
      selected.push(block);
      remaining -= size;
    } else if (!selected.length && remaining > 160) {
      truncated = true;
      const part = excerpt(block, remaining - 2);
      if (part) selected.push(part);
      remaining -= estimateTokens(part) + 2;
    } else {
      omitted.push(file.path);
    }
  }
  if (omitted.length) {
    const label = '### Omitted modules (' + omitted.length + ')\n' + omitted.slice(0, 12).join(', ');
    selected.push(clipTextHeadTail(label, 380, 'paths'));
  }
  return { text: selected.join('\n\n'), trimmed: truncated || omitted.length > 0 };
}

export function plannerWindow(messages, limit = hardLimit) {
  const before = estimateMessagesTokens(messages);
  if (before > limit) throw contextOverflow('浏览器测试计划与验收依据', before, limit);
  return measureWindow(before, messages, [], limit);
}

// Never clip the tail as a single string. It can contain the only copy of
// the test to preserve, review findings, live evidence and retry feedback.
export function generationWindow(messages, context, limit = hardLimit) {
  const { inventory = '', files = [], ignored = [] } = context.ui;
  const bare = prepend(messages, context, inventory);
  const fixed = estimateMessagesTokens(bare);
  const budget = Math.min(limit, fixed + sourceAllowance);
  if (fixed > budget) throw contextOverflow('浏览器场景与验收依据', fixed, budget);
  if (!files.length) return measureWindow(fixed, bare, [], budget);
  // Reserve room for omitted paths and the section header. If the task fills
  // the window, the inventory and live controls still stay intact.
  const room = budget - fixed - 440;
  const ui = room > 0 ? focusFiles(files, room, ignored) : { text: '', trimmed: true };
  const final = prepend(messages, context, [inventory, ui.text].filter(Boolean).join('\n\n'));
  const before = ui.trimmed
    ? fixed + files.concat(ignored).reduce((n, file) => n + estimateTokens(sourceBlock(file)) + 2, 0)
    : estimateMessagesTokens(final);
  return measureWindow(before, final, [], budget);
}
