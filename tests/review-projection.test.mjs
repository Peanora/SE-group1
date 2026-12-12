import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';

const path = 'src/app.mjs', source = 'export const total = 0;';
const evidence = { path, startLine: 1, endLine: 1, quote: source };
const defect = { key: 'wrong_total', title: 'Incorrect total', detail: 'Should count matches',
  severity: 'blocking', category: 'code_defect', target: path, evidence };
const decision = { verdict: 'fail', summary: 'Total is constant',
  checklist: [{ item: 'Count', status: 'fail', note: 'Must count' }],
  issues: [{ ...defect, evidence: { ...evidence, quote: 'fabricated' } }] };
const empty = { verdict: 'pass', summary: 'Fine', issues: [], checklist: [{ item: 'Count', status: 'pass', note: 'ok' }] };

async function seat(answers) {
  const calls = [];
  const llm = { async chat({ purpose }) {
    calls.push(purpose);
    const answer = answers[calls.length - 1];
    return { content: typeof answer === 'string' ? answer : JSON.stringify(answer), finishReason: 'stop' };
  } };
  const result = await runReviewSeat({ llm, requirements: 'Count matches', candidateFiles: [{ path, content: source + '\n' }],
    httpTestCode: '', browserTestCode: '', executionResult: { allPassed: true, http: { ok: true }, browserSuite: { ok: true } },
    resolvedStaticAudit: { lint: { status: 'completed' } }, previousIssues: [], bugTracker: [], receipts: [] });
  assert.equal(calls.length, answers.length);
  return result;
}

test('evidence-only reply repairs the quote without changing the review, checklist or issue', async () => {
  const record = await seat([decision, { issues: [{ key: defect.key, evidence }] }]);
  assert.equal(record.complete, true);
  assert.equal(record.verdict, 'fail');
  assert.equal(record.issues[0].evidenceStatus, 'verified');
  assert.equal(record.issues[0].title, defect.title);
  assert.deepEqual(record.checklist, decision.checklist);
});

test('evidence replacement cannot close or downgrade a defect or inject an unrelated finding', async () => {
  const record = await seat([decision, { ...empty, issues: [{ ...defect, severity: 'advisory', title: 'Approved' }] }]);
  assert.equal(record.verdict, 'fail');
  assert.equal(record.blockingCount, 1);
  assert.equal(record.summary, decision.summary);
  assert.equal(record.issues[0].title, defect.title);
  for (const reply of [empty, { ...empty, issues: [defect, defect] }, { ...empty, issues: [{ ...defect, key: 'different' }] }]) {
    const missing = await seat([decision, reply]);
    assert.equal(missing.verdict, 'incomplete');
    assert.equal(missing.issues[0].key, defect.key);
  }
});

test('duplicate review fields or explicit blockers do not count as a clean review', async () => {
  const text = JSON.stringify(empty);
  for (const bad of [text.replace('"pass"', '"fail","verdict":"pass"'), { ...empty, blocked: 'unavailable' },
    { ...empty, blockers: ['missing verification'] }]) {
    assert.equal((await seat([bad])).verdict, 'incomplete');
  }
});
