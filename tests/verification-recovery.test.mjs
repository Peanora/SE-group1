import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestVerificationDraft } from '../lib/verification-recovery.mjs';

const ids = { projectId: 'proj-1', runId: 'run-1', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };

function makeContext({ requirements, views, routes }) {
  return {
    binding: { ...ids },
    task: { tasks: [] },
    requirements: requirements.map(id => ({ id, text: `${id} 需求` })),
    engineeringContract: { views, routes },
  };
}

function baseDraft() {
  return {
    version: 1,
    id: 'ticket-acceptance',
    name: '工单协作验收',
    sessions: ['member'],
    steps: [
      {
        id: 'login',
        type: 'request',
        dependsOn: [],
        requirementIds: ['R-001'],
        request: {
          id: 'req-login',
          method: 'POST',
          path: '/api/session',
          session: 'member',
          body: { email: 'member@example.com', password: 'secret' },
          assertions: [{ id: 'a-login', op: 'status', value: 200 }],
        },
      },
    ],
    browser: {
      version: 1,
      sessions: ['browser-member'],
      steps: [
        { id: 'b-open', session: 'browser-member', requirementIds: ['R-001', 'R-007'], op: 'goto', path: '/tickets.html' },
        { id: 'b-list', session: 'browser-member', requirementIds: ['R-001'], op: 'visible', testId: 'ticket-list', value: true },
      ],
    },
    limits: { timeoutMs: 60000, requestTimeoutMs: 5000 },
  };
}

test('relocates top-level browserLimits into browser.limits and preserves budget', () => {
  const draft = baseDraft();
  draft.browser.steps[0].requirementIds = ['R-001'];
  draft.browserLimits = { timeoutMs: 45000, actionTimeoutMs: 4000 };
  const context = makeContext({
    requirements: ['R-001'],
    views: [{ path: '/tickets.html', requirementIds: ['R-001'], selectors: [{ testId: 'ticket-list' }] }],
    routes: [{ method: 'POST', path: '/api/session', requirementIds: ['R-001'] }],
  });
  const saved = structuredClone(draft);
  const repaired = suggestVerificationDraft(draft, context);
  assert.ok(repaired);
  assert.deepEqual(draft, saved, 'input proposal is never mutated');
  assert.equal(Object.hasOwn(repaired.draft, 'browserLimits'), false);
  assert.deepEqual(repaired.draft.browser.limits, { timeoutMs: 45000, actionTimeoutMs: 4000 });
  assert.equal(repaired.relocatedBrowserLimits, true);
  assert.match(repaired.summary, /browserLimits/);
  assert.equal(suggestVerificationDraft(repaired.draft, context), null, 'repair is idempotent');
});

test('rejects invalid relocated browserLimits values fail-closed', () => {
  const draft = baseDraft();
  draft.browser.steps[0].requirementIds = ['R-001'];
  draft.browserLimits = { timeoutMs: 99999999, unknownKey: true };
  const context = makeContext({
    requirements: ['R-001'],
    views: [{ path: '/tickets.html', requirementIds: ['R-001'], selectors: [{ testId: 'ticket-list' }] }],
    routes: [{ method: 'POST', path: '/api/session', requirementIds: ['R-001'] }],
  });
  assert.equal(suggestVerificationDraft(draft, context), null);
});

test('combines browserLimits relocation with multi-page UI-only coverage repair', () => {
  const draft = baseDraft();
  draft.browserLimits = { timeoutMs: 60000, actionTimeoutMs: 5000 };
  const context = makeContext({
    requirements: ['R-001', 'R-007'],
    views: [
      { path: '/login.html', requirementIds: ['R-001'], selectors: [{ testId: 'login-email' }] },
      { path: '/tickets.html', requirementIds: ['R-001', 'R-007'], selectors: [{ testId: 'ticket-list' }] },
    ],
    routes: [{ method: 'POST', path: '/api/session', requirementIds: ['R-001'] }],
  });
  const repaired = suggestVerificationDraft(draft, context);
  assert.ok(repaired);
  assert.equal(Object.hasOwn(repaired.draft, 'browserLimits'), false);
  assert.deepEqual(repaired.draft.browser.limits, { timeoutMs: 60000, actionTimeoutMs: 5000 });
  assert.equal(repaired.draft.steps.length, 2);
  const added = repaired.draft.steps[1];
  assert.equal(added.request.method, 'GET');
  assert.equal(added.request.path, '/tickets.html');
  assert.deepEqual(added.requirementIds, ['R-007']);
  assert.deepEqual(added.request.assertions, [{ id: 'entry-page-check-1-ok', op: 'statusIn', value: [200, 302] }]);
  assert.equal(suggestVerificationDraft(repaired.draft, context), null);
});

test('fails closed when missing requirement is on an API route, redirected, or only negatively asserted', () => {
  const context = makeContext({
    requirements: ['R-001', 'R-007'],
    views: [{ path: '/tickets.html', requirementIds: ['R-001', 'R-007'], selectors: [{ testId: 'ticket-list' }] }],
    routes: [{ method: 'POST', path: '/api/session', requirementIds: ['R-001', 'R-007'] }],
  });
  assert.equal(suggestVerificationDraft(baseDraft(), context), null, 'API-bound requirement cannot use page check');

  context.engineeringContract.routes[0].requirementIds = ['R-001'];
  const negative = baseDraft();
  negative.browser.steps[1].value = false;
  assert.equal(suggestVerificationDraft(negative, context), null, 'visible:false cannot prove view usability');

  const redirected = baseDraft();
  redirected.browser.steps[0].expectedPath = '/login.html';
  assert.equal(suggestVerificationDraft(redirected, context), null, 'redirected goto cannot prove target view coverage');
});
