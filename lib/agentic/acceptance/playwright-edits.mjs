import { droppedChecks, testInventory } from '../test-inventory.mjs';
import { browserModule } from './playwright-source.mjs';

// Adapt only the model-facing writer during repair. The official MCP server
// receives the complete, validated module for the host-assigned case path.
const fields = { find: { type: 'string' }, replace: { type: 'string' } };
const causes = ['locator', 'setup', 'readiness', 'assertion', 'script'];
const parameters = {
  type: 'object', additionalProperties: false, required: ['cause', 'evidence', 'edits'],
  properties: {
    cause: { type: 'string', enum: causes, description: 'Which part of the test is contradicted by the evidence?' },
    evidence: { type: 'string', description: 'Short exact excerpt from test_run, test_debug or the current browser observation that supports this correction. No credentials.' },
    contract: { type: 'string', description: 'Only for correcting an expected value. Quote the governing requirement or approved design exactly, including the correct value.' },
    edits: {
      type: 'array', description: 'One or more non-overlapping literal replacements against the original module in this turn.',
      items: { type: 'object', additionalProperties: false, required: ['find', 'replace'], properties: fields },
    },
  },
};

export function repairTool(tool) {
  if (tool.function.name !== 'generator_write_test') return tool;
  return { type: 'function', function: {
    name: tool.function.name, parameters,
    description: 'Repair the current case. Each find must match exactly once, including whitespace. Submit edits together. The host sends the validated file to Playwright for a full rerun.',
  } };
}

function replacement(source, edit) {
  if (typeof edit?.find !== 'string' || !edit.find.trim() || typeof edit.replace !== 'string') {
    throw new Error('Each edit needs a nonempty find and a literal replace string.');
  }
  const start = source.indexOf(edit.find);
  if (start < 0 || source.lastIndexOf(edit.find) !== start) {
    throw new Error('Expected a unique exact match. Check whitespace and include enough nearby text: ' + edit.find.slice(0, 120));
  }
  return { start, end: start + edit.find.length, text: edit.replace };
}

export function applyPlaywrightEdits(source, edits, contract = '', runtimeTitle) {
  if (!Array.isArray(edits) || !edits.length) throw new Error('Submit edits for this case.');
  const ranges = edits.map(item => replacement(source, item)).sort((a, b) => a.start - b.start);
  const parts = [];
  let at = 0;
  for (const { start, end, text } of ranges) {
    if (start < at) throw new Error('Edits overlap. Merge them into one replacement for that location.');
    parts.push(source.slice(at, start), text);
    at = end;
  }
  const result = parts.join('') + source.slice(at);
  return validateRepair(source, result, contract, runtimeTitle);
}

export function validateRepair(source, result, contract = '', runtimeTitle) {
  const proposed = browserModule(result).statements;
  const original = browserModule(source).statements;
  if (structure(original) === structure(proposed)) throw new Error('This edit leaves the executable test unchanged.');
  const before = testInventory(source, { playwright: true });
  const after = testInventory(result, { playwright: true });
  const issue = droppedChecks(before, after);
  if (issue) throw new Error('Keep previous checks: ' + issue);
  // A checkpoint may declare test(title, ...) with a local constant. Only its
  // actual discovered title can substitute for the non-literal argument.
  if (before.names.length !== after.names.length || before.names.some((name, i) =>
    name !== after.names[i] && !(name === null && after.names[i] === runtimeTitle))) {
    throw new Error('Keep each original Playwright test title.');
  }
  preserveOutcomes(original, proposed, contract);
  return result;
}

function structure(tree) {
  return JSON.stringify(tree, (key, value) => {
    if (['loc', 'start', 'end', 'raw'].includes(key)) return undefined;
    return typeof value === 'bigint' ? String(value) : value;
  });
}

function calls(nodes, visit) {
  const pending = [...nodes];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'CallExpression') visit(node, node.callee.property?.name ?? node.callee.property?.value);
    for (const item of Object.values(node)) {
      if (item?.type) pending.push(item);
      if (Array.isArray(item)) pending.push(...item.filter(v => v?.type));
    }
  }
}

export function validateDraft(source) {
  const { statements } = browserModule(source);
  calls(statements, guardAction);
}

function guardAction(call, method) {
  if (method === 'waitForTimeout' || (method === 'waitForLoadState' && call.arguments[0]?.value === 'networkidle')) {
    throw new Error('Do not add a sleep or networkidle wait. Check the expected visible state.');
  }
  if (call.arguments.some(arg => arg.properties?.some(p => (p.key?.name ?? p.key?.value) === 'force' && p.value?.value === true))) {
    throw new Error('Do not force a blocked action. Inspect the prerequisite or report the defect.');
  }
  if (['skip', 'fixme', 'only', 'fail'].includes(method) && call.callee.object?.name === 'test') {
    throw new Error('Keep the case active and its original expected outcome.');
  }
}

// Keep literal outcomes separate from locators. Renaming a target should not
// permit adopting its current value as the new expected result.
function outcomes(tree, checkActions) {
  const result = new Map();
  calls(tree, (call, method) => {
    if (checkActions) guardAction(call, method);
    const negated = call.callee.object?.property?.name === 'not';
    const base = negated ? call.callee.object.object : call.callee.object;
    if (!/^to[A-Z]/u.test(method) || base?.callee?.name !== 'expect') return;
    const arg = call.arguments[method === 'toHaveAttribute' ? 1 : 0];
    if (arg?.type !== 'Literal') return;
    const name = (negated ? 'not.' : '') + method;
    if (!result.has(name)) result.set(name, []);
    result.get(name).push(arg.regex ? '/' + arg.regex.pattern + '/' + arg.regex.flags : String(arg.value));
  });
  return result;
}

function quotedValue(contract, value) {
  if (!value.trim()) return false;
  if (!Number.isFinite(Number(value))) return contract.includes(value);
  return contract.match(/-?\d+(?:\.\d+)?/gu)?.includes(value);
}

function preserveOutcomes(original, proposed, contract) {
  const actual = outcomes(proposed, true);
  for (const [matcher, prior] of outcomes(original, false)) {
    const remaining = [...(actual.get(matcher) ?? [])];
    for (const value of prior) {
      const index = remaining.indexOf(value);
      if (index >= 0) remaining.splice(index, 1);
    }
    const lost = prior.length - ((actual.get(matcher)?.length ?? 0) - remaining.length);
    if (lost && (!contract || remaining.filter(v => quotedValue(contract, v)).length < lost)) {
      throw new Error('Preserve the exact ' + matcher + ' expectation. A value correction requires a matching contract quote. Never copy the observed result to make a test pass.');
    }
  }
}

// This is shared by the edit tool and older clients returning a full module.
export function repairSubmission(context, args) {
  const { code, observation, contractText } = context;
  const excerpt = typeof args.evidence === 'string' ? args.evidence.trim() : '';
  const evidenceSource = Object.keys(observation).find(key => observation[key]?.includes(excerpt));
  if (!causes.includes(args.cause) || excerpt.length < 4 || excerpt.length > 300 || !evidenceSource) {
    throw new Error('Supply a cause and a short exact evidence excerpt from the observed failure or live page.');
  }
  const contract = args.contract?.trim() || '';
  if (contract && (args.cause !== 'assertion' || contract.length < 4 || !contractText.includes(contract))) {
    throw new Error('The contract quote must come directly from the original requirement or confirmed design.');
  }
  const next = Object.hasOwn(args, 'edits') ? applyPlaywrightEdits(code, args.edits, contract, context.runtimeTitle)
    : validateRepair(code, args.code, contract, context.runtimeTitle);
  return { code: next, cause: args.cause, evidenceSource };
}
