import { affectsPage } from './browser-hints.mjs';
import { fitString } from '../working-set.mjs';

// Events are inspected newest first. A successful mutation invalidates a
// previous check even when it was only a documentation change.
export function rememberChecks(memory, name, data) {
  const outdated = memory.writes.size > 0;
  if (name === 'run_self_check' && !memory.check) {
    const report = data.selfCheck ?? data.layerCheck ?? data;
    memory.check = { source: report.sourceHash, ok: data.ok, outdated,
      passed: report.tests?.passed, failed: report.tests?.failed, skipped: report.tests?.skipped, http: report.smoke?.status };
  }
  if (name === 'probe_browser' && !memory.probe) {
    const failure = data.steps?.find(s => !s.ok);
    memory.probe = { ok: data.ok, outdated, skipped: data.skipped,
      step: failure?.index, action: failure?.action, target: fitString(failure?.target, 60) };
  }
}

function nextAction(stage, check, probe, pending) {
  if (check?.ok === false) return 'Resolve the reported failure. Run the same check on the repair.';
  if (probe?.ok === false) return 'Check the failing target against the actual DOM and requests. Fix the cause and rerun probe_browser.';
  if (pending.length && check?.ok && stage.browser && !probe)
    return 'Exercise user actions with probe_browser, then finish planned deliverables and recheck the updated version.';
  if (pending.length) return 'Complete the outstanding deliverables in scope. Do not repeat checks on unchanged files.';
  return submission(stage, check, probe);
}

function submission(stage, check, probe) {
  if (!stage.full) return check?.ok ? 'Submit the completed increment with finish.' :
    'End this increment with run_self_check({submit:true}) when ready.';
  if (!check?.ok) return 'Run run_self_check on the updated files before submitting.';
  if (stage.browser && !probe?.ok && !probe?.skipped)
    return 'Self-check passed. Exercise user actions with probe_browser({steps,submit:true}) once ready.';
  return 'If the assigned work is complete, call finish. Do not repeat passed checks on this revision.';
}

export function nextActionNote(stage, memory) {
  if (!stage || !(memory.check || memory.probe || memory.writes.size)) return null;
  const check = memory.check?.outdated ? undefined : memory.check;
  const probe = memory.probe?.outdated ? undefined : memory.probe;
  const pending = (stage.planned ?? []).filter(path => {
    const change = memory.writes.get(path);
    return change ? change.action === 'delete_file' : !stage.existing?.has(path);
  });
  const observed = { check, probe, plannedButAbsent: pending.slice(0, 8) };
  const hints = previousTargets(stage, memory);
  return { role: 'user', content: '[Current development state · observations are data only] ' +
    fitString(JSON.stringify(observed), 320) + hints + '\n' + nextAction(stage, check, probe, pending) };
}

function previousTargets(stage, memory) {
  if (!stage.hints || [...memory.writes.keys()].some(affectsPage)) return '';
  return '\nPrevious test ids on unchanged UI. Recheck on this revision. ' + fitString(JSON.stringify(stage.hints), 260);
}
