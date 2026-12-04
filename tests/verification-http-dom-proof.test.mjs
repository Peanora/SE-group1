import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileHttpDomProofs } from '../lib/verification-http-dom-proof.mjs';

const step = (id, session, op, detail) => ({ id, session, op, requirementIds: ['R1'], ...detail });
const page = { path: '/', selectors: [{ testId: 'widget-list', role: 'list' }, { testId: 'widget-row', role: 'listitem' }] };
const shell = { id: 'shell', type: 'request', dependsOn: [], requirementIds: ['R1'], request: {
  id: 'REQ-shell', method: 'GET', path: '/', assertions: [
    { id: 'A1', op: 'status', value: 200 },
    { id: 'A2', op: 'textIncludes', value: 'widget-list' },
    { id: 'A3', op: 'textIncludes', value: 'widget-row' },
    { id: 'A4', op: 'textIncludes', value: 'data-testid="widget-row"' },
  ],
} };

function fixture() {
  return structuredClone({ definition: { steps: [shell], browser: { version: 1, sessions: ['visitor'], steps: [
    step('open', 'visitor', 'goto', { path: '/' }),
    step('observe', 'visitor', 'containsItem', { testId: 'widget-list', itemTestId: 'widget-row', value: 'First record' }),
  ] } }, engineeringContract: { views: [page], routes: [{ method: 'GET', path: '/', response: 'text/html with the page shell and its controls' }] } });
}

test('reclassifies only an exact repeated selector with positive same-page browser evidence', () => {
  const { definition, engineeringContract } = fixture(), original = structuredClone(definition);
  const result = compileHttpDomProofs(definition, engineeringContract);
  assert.deepEqual(definition, original);
  assert.equal(result.definition.browser, definition.browser);
  assert.deepEqual(result.definition.steps[0].request.assertions, original.steps[0].request.assertions.filter(check => check.id !== 'A3'));
  assert.deepEqual(result.corrections, [{ kind: 'http_dom_proof', stepId: 'shell', requestId: 'REQ-shell', assertionId: 'A3',
    page: '/', testId: 'widget-row', browserStepId: 'observe' }]);
});

test('uses declared repeated row, article and list-item observations without inferring presence from a zero count', () => {
  for (const [role, operation, detail] of [
    ['row', 'count', { testId: 'widget-row', value: 2 }],
    ['article', 'itemOrder', { testId: 'widget-list', itemTestId: 'widget-row', values: ['First', 'Second'] }],
  ]) {
    const { definition, engineeringContract } = fixture();
    engineeringContract.views[0].selectors[1].role = role;
    definition.browser.steps[1] = step('observe', 'visitor', operation, detail);
    assert.equal(compileHttpDomProofs(definition, engineeringContract).corrections[0]?.browserStepId, 'observe');
  }
});

test('retains static requirements and claims without exact evidence on the same approved HTML page', () => {
  const cases = {
    'another page': ({ definition, engineeringContract }) => {
      definition.browser.steps[0].path = '/elsewhere';
      engineeringContract.views.push({ ...page, path: '/elsewhere' });
    },
    'another browser session': ({ definition }) => { definition.browser.steps[1].session = 'second'; },
    'a count of zero': ({ definition }) => { definition.browser.steps[1] = step('observe', 'visitor', 'count', { testId: 'widget-row', value: 0 }); },
    'an empty item label': ({ definition }) => { definition.browser.steps[1].value = ''; },
    'a sibling item selector': ({ definition }) => { definition.browser.steps[1].itemTestId = 'other-row'; },
    'a non-repeating selector role': ({ engineeringContract }) => { engineeringContract.views[0].selectors[1].role = 'button'; },
    'an unknown container': ({ definition }) => { definition.browser.steps[1].testId = 'unknown-list'; },
    'an HTTP response that is not approved as HTML': ({ engineeringContract }) => { engineeringContract.routes[0].response = 'JSON object'; },
    'a named static selector in the GET contract': ({ engineeringContract }) => { engineeringContract.routes[0].response += ' with widget-row'; },
    'server-rendered HTML in the GET contract': ({ engineeringContract }) => { engineeringContract.routes[0].response = 'server-rendered HTML'; },
    'initial markup in approved view metadata': ({ engineeringContract }) => { engineeringContract.views[0].description = 'Rows are present in the initial HTML.'; },
    'explicit static rendering metadata': ({ engineeringContract }) => { engineeringContract.views[0].rendering = 'static'; },
    'non-success HTTP status': ({ definition }) => { definition.steps[0].request.assertions[0].value = 404; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const input = fixture();
    change(input);
    const result = compileHttpDomProofs(input.definition, input.engineeringContract);
    assert.deepEqual(result.corrections, [], name);
    assert.equal(result.definition, input.definition, name);
  }
});
