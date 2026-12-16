import { computeSourceHash } from './workspace.mjs';

export function affectsPage(file) {
  return file === 'src/app.mjs' || file.startsWith('public/');
}

function pageVersion(files) {
  const page = files.filter(f => affectsPage(f.path));
  return page.length && computeSourceHash(page);
}

function safeId(value) {
  return typeof value === 'string' && /^[a-z][\w.-]{0,63}$/iu.test(value)
    && !/password|token|credentials|cookie|secret|authorization|^sk-|^gh[pousr]_/iu.test(value);
}

function bounded(items) {
  return [...new Set((items ?? []).filter(safeId))].slice(-14);
}

// A previous browser interaction can help locate a control. It is never an
// acceptance result. No selectors, field values, DOM text or URLs are stored.
export function browserHints(saved, files) {
  if (!saved?.page || saved.page !== pageVersion(files)) return;
  return { observed: bounded(saved.observed), timedOut: bounded(saved.timedOut).slice(-4) };
}

function recordStep(observed, timeouts, step, arg) {
  const id = step.target;
  if (!safeId(id) || arg?.testId !== id || arg.state === 'hidden') return;
  if (step.ok && ['waitFor', 'select', 'click', 'fill', 'assertText', 'hover', 'check'].includes(step.action)) {
    timeouts.delete(id);
    observed.delete(id);
    observed.add(id);
  } else if (!step.ok && /timeout/iu.test(step.error)) timeouts.add(id);
}

export function updateBrowserHints(saved, files, args, report) {
  const prior = browserHints(saved, files);
  const observed = new Set(prior?.observed), timeouts = new Set(prior?.timedOut);
  for (const step of report.steps ?? []) recordStep(observed, timeouts, step, args.steps?.[step.index - 1]);
  return { page: pageVersion(files), observed: bounded([...observed]), timedOut: bounded([...timeouts]).slice(-4) };
}
