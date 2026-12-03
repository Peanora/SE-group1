import assert from 'node:assert/strict';
import test from 'node:test';
import { bindDeliveryReview } from '../lib/delivery-workflow-contract.mjs';

const file = 'src/app.mjs';
const excerpt = 'return formatTotal(cart);';
const finding = { code: 'unexpected_total', file, excerpt, message: '购物车总金额缺少折扣。', requirementIds: ['TOTAL'] };
const invalid = { code: 'review_evidence_invalid' };

function bind(content, issues, { resolutions = [], openIssues = [] } = {}) {
  return bindDeliveryReview({ issues, resolutions }, {
    files: [{ path: file, content }, { path: 'src/other.mjs', content: excerpt }],
    candidateCommit: '1'.repeat(40), sourceHash: '2'.repeat(64), requirementIds: ['TOTAL'], openIssues,
  });
}

test('review anchors a unique exact excerpt even when the reported line shifted or was omitted', () => {
  const content = `// totals\r\n\r\n  ${excerpt}\r\n`;
  for (const observation of [{ ...finding, line: 1, excerpt: ` ${excerpt} ` }, finding]) {
    const [issue] = bind(content, [observation]).issues;
    assert.deepEqual([issue.file, issue.line, issue.excerpt], [file, 3, excerpt]);
  }
});

test('review rejects stale, partial and ambiguous excerpts, keeping confirmed duplicate coordinates', () => {
  const repeated = `${excerpt}\n\n  ${excerpt}\n`;
  assert.throws(() => bind('return subtotal;', [finding]), invalid);
  assert.throws(() => bind(repeated, [{ ...finding, file: 'src/removed.mjs', line: 1 }]), invalid);
  assert.throws(() => bind(excerpt, [{ ...finding, excerpt: 'formatTotal(cart)', line: 1 }]), invalid);
  assert.throws(() => bind(repeated, [finding]), invalid);
  assert.throws(() => bind(repeated, [{ ...finding, line: 2 }]), invalid);
  assert.equal(bind(repeated, [{ ...finding, line: 3 }]).issues[0].line, 3);
});

test('a moved old excerpt carries an open finding forward but cannot close it', () => {
  const [previous] = bind(excerpt, [finding]).issues;
  const resolution = { id: previous.id, file, line: previous.line, excerpt, message: finding.message };
  const content = `// moved\n  ${excerpt}`;
  const result = bind(content, [], { openIssues: [previous], resolutions: [{ ...resolution, status: 'open' }] });
  assert.equal(result.issues[0].id, previous.id);
  assert.equal(result.issues[0].line, 2);
  assert.throws(() => bind(content, [], { openIssues: [previous], resolutions: [{ ...resolution, status: 'resolved' }] }), invalid);
  assert.throws(() => bind(content, [], { openIssues: [previous] }), invalid);
});


test('reviewer-declared placeholders are rejected as malformed reviews rather than routed to coding', () => {
  assert.throws(() => bind(excerpt, [{ ...finding,
    message: '边界处理合理，非缺陷。此条为占位不报告。' }]), invalid);
  assert.throws(() => bind(excerpt, [{ ...finding, message: 'Placeholder: do not report this entry.' }]), invalid);
  assert.equal(bind(excerpt, [finding]).status, 'failed');
  assert.equal(bind(excerpt, []).status, 'passed');
});
