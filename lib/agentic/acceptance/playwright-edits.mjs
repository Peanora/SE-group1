import { droppedChecks, testInventory } from '../test-inventory.mjs';
import { browserModule } from './playwright-source.mjs';

// Adapt only the model-facing writer during repair. The official MCP server
// receives the complete, validated module for the host-assigned case path.
const fields = { find: { type: 'string' }, replace: { type: 'string' } };
const parameters = {
  type: 'object', additionalProperties: false, required: ['edits'],
  properties: {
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

export function applyPlaywrightEdits(source, edits) {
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
  if (result === source) throw new Error('This edit leaves the failed test unchanged.');
  browserModule(result);
  const before = testInventory(source, { playwright: true });
  const after = testInventory(result, { playwright: true });
  const issue = droppedChecks(before, after);
  if (issue) throw new Error('Keep previous checks: ' + issue);
  if (JSON.stringify(before.names) !== JSON.stringify(after.names)) throw new Error('Keep each original Playwright test title.');
  return result;
}
