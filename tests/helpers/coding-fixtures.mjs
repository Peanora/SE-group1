import { buildValidCodingChecklist } from './b-review-fixtures.mjs';

export function writeCodingFile(receipt, file, content) {
  const checklistSelfCheck = buildValidCodingChecklist(file, content, 1);
  return {
    content: '',
    toolCalls: [
      { id: 'w1', name: 'write_file', arguments: { path: file, content }, argumentsText: '{}', parseError: null },
      { id: 'w2', name: 'finish', arguments: { summary: file, checklistSelfCheck }, argumentsText: '{}', parseError: null },
    ],
    finishReason: 'tool_calls', receipt,
  };
}

export function writeHomeTest(receipt) {
  return writeCodingFile(receipt, 'tests/app.test.mjs', [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { createApp } from "../src/app.mjs";',
    'test("renders the homepage", async () => {',
    '  const app = await createApp({ databasePath: ":memory:" });',
    '  try {',
    '    const res = await app.handle({ method: "GET", path: "/", headers: {}, body: "" });',
    '    assert.equal(res.status, 200);',
    '    assert.ok(res.body.length);',
    '  } finally { await app.close(); }',
    '});',
  ].join('\n'));
}

// The standard fallback plan has four tasks, with the API and UI in the same layer.
export function writeFallbackPage(receipt, appSource, html) {
  const { purpose } = receipt;
  if (purpose.startsWith('coding_layer_0_')) return writeCodingFile(receipt, 'src/model.mjs', 'export const title = "Home";');
  if (purpose === 'coding_layer_1_turn_3') return writeCodingFile(receipt, 'public/index.html', html);
  if (purpose.startsWith('coding_layer_2_')) return writeHomeTest(receipt);
  return writeCodingFile(receipt, 'src/app.mjs', appSource);
}
