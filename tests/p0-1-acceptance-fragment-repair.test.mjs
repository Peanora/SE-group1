import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  generateAcceptanceScripts,
  hashAcceptanceScripts,
  parseFragmentRepairResponse,
  parseSingleScriptResponse,
  validateAcceptanceScript,
} from '../lib/agentic/acceptance.mjs';
import { inspectAcceptanceFragments, localizeRuntimeFailure } from '../lib/agentic/acceptance/fragments.mjs';
import { buildCandidateContext, httpGenerationBatches, mergeHttpTestChunks } from '../lib/agentic/acceptance/generation-context.mjs';
import { verificationOptions } from '../lib/agentic/nodes/verification-suites.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance/runner.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { createIterationAndCheckpointHandlers } from '../lib/agentic/delivery/iteration.mjs';
import { createLifecycleHandlers } from '../lib/agentic/delivery/lifecycle.mjs';
import { executeDeliveryTask } from '../lib/agentic/delivery/lifecycle-runner.mjs';
import { createServiceState } from '../lib/agentic/delivery/service-state.mjs';
import { normalizeSpec } from '../lib/agentic/planning.mjs';
import { createWorkflowControlHandlers } from '../lib/agentic/workflow/controls.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const PREAMBLE = [
  'import { it } from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'const readStatus = () => requestJson("/api/status");',
].join('\n');
const REQUIREMENTS = 'Each status check must observe HTTP 200 and the expected ready payload.';
const SWITCHES = { runApiTest: true, runE2eTest: false };
const APP = 'export function createApp() { return { handle: () => ({ status: 200, body: "{\\"ready\\":true}" }) }; }';
const FILES = [
  { path: 'src/app.mjs', content: APP },
  { path: 'public/index.html', content: '<!doctype html><html lang="en"><title>Status</title><main>Ready</main></html>' },
];

function id(prefix, number) {
  return prefix + '-' + String(number).padStart(3, '0');
}

function acceptanceCases(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: id('TC', index + 1), reqIds: [id('REQ', index + 1)], layer: 'api',
    expectedResult: 'Observe ready payload for scenario ' + (index + 1),
  }));
}

function testBlock(number, check = 'assert.equal((await readStatus()).status, 200);') {
  return [
    `it("[${id('REQ', number)}][${id('TC', number)}] scenario ${number}", async () => {`,
    `    ${check}`,
    '});',
  ].join('\n');
}

function script(...blocks) {
  return [PREAMBLE, ...blocks].join('\r\n\r\n');
}

function response(payload) {
  return { content: JSON.stringify(payload), finishReason: 'stop' };
}

async function temporaryRoot(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-p0-1-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10 }));
  return directory;
}

async function jsonFile(directory, name) {
  return JSON.parse(await readFile(path.join(directory, name), 'utf8'));
}

test('strict AST partitions vacuous, unconditional, and empty-test diagnostics by test range', async () => {
  const { inspectAcceptanceFragments } = await import('../lib/agentic/acceptance/fragments.mjs');
  const code = script(
    testBlock(1, 'assert.ok(true); assert.ok(1); assert.equal(1, 1);'),
    testBlock(2, 'assert.ok(false, "unconditional");'),
    testBlock(3),
  );
  const { check, fragments, preamble } = inspectAcceptanceFragments(code, 'http');
  assert.equal(check.ok, false);
  assert.deepEqual(fragments.map(fragment => fragment.passed), [false, false, true]);
  assert.deepEqual(fragments[0].diagnostics.map(item => item.rule), [
    'vacuous-assertion', 'vacuous-assertion', 'vacuous-assertion', 'empty-test',
  ]);
  assert.deepEqual(fragments[1].diagnostics.map(item => item.rule), ['unconditional-failure', 'empty-test']);
  assert.equal(fragments[1].diagnostics[0].line, fragments[1].startLine + 1);
  assert.equal(fragments[2].assertCount, 1);
  assert.equal(code.slice(fragments[2].start, fragments[2].end), testBlock(3));
  assert.match(preamble.code, /const readStatus/u);
  assert.equal(preamble.fatal, false);
  const separate = inspectAcceptanceFragments(
    `${script(testBlock(3))}\nassert.ok(true); it.skip("[REQ-004][TC-004] skipped", () => {});`, 'http',
  );
  assert.deepEqual(separate.preamble.diagnostics.map(item => item.rule), ['vacuous-assertion']);
  assert.deepEqual(separate.fragments[1].diagnostics.map(item => item.rule), ['test-modifier']);
  assert.equal(separate.preamble.fatal, true);
});

test('only the failing fragment is prompted and spliced, with passing source bytes and case mappings preserved', async t => {
  const rootDir = await temporaryRoot(t);
  const testCases = acceptanceCases(3);
  const coverageBaseline = { minHttpTests: 3, httpReqIds: ['REQ-001', 'REQ-002', 'REQ-003'] };
  const bad = testBlock(2, 'assert.ok(true);');
  const locked = [testBlock(1), testBlock(3, 'assert.equal((await readStatus()).json.ready, true);')];
  const prompts = [];
  const generated = await generateAcceptanceScripts({
    requirements: REQUIREMENTS, candidateFiles: FILES, testCases, coverageBaseline, rootDir, testSwitches: SWITCHES,
    llm: { async chat({ purpose, messages }) {
      prompts.push(purpose);
      if (purpose === 'generate_tests_1') return response({ httpTestCode: script(locked[0], bad, locked[1]) });
      const snapshot = await jsonFile(rootDir, 'acceptance-fragments.json');
      assert.deepEqual(snapshot.persistedFragments.map(item => item.code), locked);
      assert.deepEqual(snapshot.persistedFragments.map(item => item.expectedCases[0]), [testCases[0], testCases[2]]);
      const prompt = messages.at(-1).content;
      assert.match(prompt, /readStatus[\s\S]*Locked passing tests[\s\S]*scenario 1[\s\S]*scenario 3/u);
      assert.match(prompt, /assert\.ok\(true\);[\s\S]*Vacuous assertion.*line \d+:/u);
      assert.ok(prompt.includes(testCases[1].expectedResult));
      assert.ok(!prompt.includes('json.ready'));
      assert.ok(!prompt.includes(REQUIREMENTS));
      assert.ok(!prompt.includes(APP));
      return response({ fragmentCode: testBlock(2) });
    } },
  });
  assert.deepEqual(prompts, ['generate_tests_1', 'generate_http_fragment_repair']);
  assert.equal(generated.httpTestCode, script(locked[0], testBlock(2), locked[1]));
  assert.deepEqual(generated.persistedFragments.map(item => item.code), [locked[0], testBlock(2), locked[1]]);
  assert.deepEqual(generated.persistedFragments[0].coverageContract, {
    tcIds: ['TC-001', 'TC-002', 'TC-003'], reqIds: coverageBaseline.httpReqIds,
    baseline: { minTests: 3, reqIds: coverageBaseline.httpReqIds, tcIds: undefined },
  });
  assert.equal(validateAcceptanceScript(generated.httpTestCode).ok, true);
});

test('a fragment repaired during a partial retry is locked before the next repair prompt', async () => {
  const purposes = [];
  const generated = await generateAcceptanceScripts({
    requirements: REQUIREMENTS, candidateFiles: FILES, testCases: acceptanceCases(3), testSwitches: SWITCHES,
    llm: { async chat({ purpose, messages }) {
      purposes.push(purpose);
      if (purpose === 'generate_tests_1') {
        return response({ httpTestCode: script(testBlock(1), testBlock(2, 'assert.ok(true);'), testBlock(3, '')) });
      }
      const prompt = messages.at(-1).content;
      if (purposes.length === 2) return response({ fragmentCode: testBlock(2) + '\n' + testBlock(3, 'assert.ok(1);') });
      assert.match(prompt, /Locked passing tests[\s\S]*scenario 2[\s\S]*Failing fragments[\s\S]*scenario 3/u);
      assert.ok(!prompt.includes('assert.equal'));
      return response({ fragmentCode: testBlock(3) });
    } },
  });
  assert.deepEqual(purposes, ['generate_tests_1', 'generate_http_fragment_repair', 'generate_http_fragment_repair']);
  assert.equal(generated.httpTestCode, script(testBlock(1), testBlock(2), testBlock(3)));
});

for (const [label, replacement, error] of [
  ['deletes a test', '', /exactly 1 top-level test/u],
  ['drops TC', testBlock(2).replace('[TC-002]', ''), /dropped covered tags: TC-002/u],
  ['drops REQ', testBlock(2).replace('[REQ-002]', ''), /dropped covered tags: REQ-002/u],
  ['removes a real assertion', testBlock(2, 'assert.ok(true);'), /dropped a test or assertions/u],
  ['adds a vacuous assertion', testBlock(2, 'assert.equal((await readStatus()).status, 200); assert.ok(true);'), /Vacuous assertion/u],
]) {
  test(`localized repair rejects a response that ${label}`, async () => {
    const purposes = [];
    const bad = testBlock(2, 'assert.equal((await readStatus()).status, 200); assert.ok(false);');
    await assert.rejects(generateAcceptanceScripts({
      requirements: REQUIREMENTS, candidateFiles: FILES, testCases: acceptanceCases(2), testSwitches: SWITCHES,
      llm: { async chat({ purpose }) {
        purposes.push(purpose);
        return response(purpose === 'generate_tests_1'
          ? { httpTestCode: script(testBlock(1), bad) } : { fragmentCode: replacement });
      } },
    }), cause => {
      assert.equal(cause.code, 'acceptance_generation_blocked');
      assert.equal(cause.blockedState.failedFragments[0].attempts, 3);
      assert.match(cause.message, error);
      assert.deepEqual(cause.blockedState.persistedFragments.map(item => item.code), [testBlock(1)]);
      return true;
    });
    assert.deepEqual(purposes, ['generate_tests_1', 'generate_http_fragment_repair', 'generate_http_fragment_repair']);
  });
}

test('optional TC batching keeps all cases in order and respects the requested batch size', () => {
  const testCases = acceptanceCases(15);
  const spec = { requirements: testCases.map(item => ({ id: item.reqIds[0] })) };
  const batches = httpGenerationBatches({ testCases, spec, testSwitches: SWITCHES, maxCasesPerBatch: 2 });
  assert.deepEqual(batches.map(batch => batch.testCases.length), [2, 2, 2, 2, 2, 2, 2, 1]);
  assert.deepEqual(batches.flatMap(batch => batch.testCases), testCases);
});

function repairFixture(previous, testCases, failures, repair, scriptHash = previous.httpHash) {
  return generateAcceptanceScripts({
    requirements: REQUIREMENTS, candidateFiles: FILES, testCases, testSwitches: SWITCHES, previousScripts: previous,
    feedback: {
      localizedOnly: true, httpFailures: failures,
      triage: { classification: 'test_defect', scriptHash, failure: failures[0] },
    },
    llm: { async chat({ purpose, messages }) {
      assert.equal(purpose, 'generate_http_fragment_repair');
      return response({ fragmentCode: repair(messages.at(-1).content) });
    } },
  });
}

async function executeRepaired(t, code) {
  const workspace = await temporaryRoot(t);
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: FILES });
  return runAcceptanceSuiteOnWorkspace({
    workspace, httpTestCode: code, browserTestCode: '', executable: null, startRuntime: localRuntime, runBrowser: false,
  });
}

test('single HTTP chunk retains exact source and does not treat a user async IIFE as a repair scope', async t => {
  const iife = 'void (async () => { const value = await readStatus(); assert.strictEqual(value.status, 200); })();';
  const original = script(iife, testBlock(1, 'assert.strictEqual((await readStatus()).status, 500);'), testBlock(2));
  assert.equal(mergeHttpTestChunks([original]), original);
  const previous = hashAcceptanceScripts(original, '');
  const before = await executeRepaired(t, original);
  assert.equal(before.http.failed, 1);
  const repaired = testBlock(1, 'const result = await readStatus(); assert.strictEqual(result.status, 200);');
  const result = await repairFixture(previous, acceptanceCases(2), before.http.failures, () => repaired);
  assert.equal(result.httpTestCode, original.replace(testBlock(1, 'assert.strictEqual((await readStatus()).status, 500);'), repaired));
  assert.equal((await executeRepaired(t, result.httpTestCode)).http.passed, 2);
  assert.deepEqual(inspectAcceptanceFragments(result.httpTestCode, 'http').chunks, []);
});

test('merged CRLF script repairs multiple failures in source order using only their owning preambles', async t => {
  const first = script(testBlock(1, 'assert.strictEqual((await readStatus()).status, 500);'), testBlock(2),
    testBlock(3, 'assert.strictEqual((await readStatus()).status, 500);')).replace('"/api/status"', '"/api/status?one"');
  const second = script(testBlock(4, 'assert.strictEqual((await readStatus()).status, 500);'), testBlock(5))
    .replace('"/api/status"', '"/api/status?two"');
  // The same helper name is deliberately declared in both batch preambles.
  const original = mergeHttpTestChunks([first, second]).replace(/\r?\n/gu, '\r\n');
  const previous = hashAcceptanceScripts(original, '');
  const before = await executeRepaired(t, original);
  assert.equal(before.http.failed, 3);
  const replacements = [1, 3, 4].map(number => testBlock(number, [
    'const status = await readStatus();', 'assert.strictEqual(status.status, 200);',
  ].join(' ')));
  const result = await repairFixture(previous, acceptanceCases(5), before.http.failures.toReversed(), prompt => {
    const firstPreamble = prompt.slice(prompt.indexOf('http-chunk-1'), prompt.indexOf('http-chunk-2'));
    assert.match(firstPreamble, /const readStatus = \(\) => requestJson\("\/api\/status\?one"\)/u);
    assert.doesNotMatch(firstPreamble, /status\?two/u);
    assert.match(prompt, /http-chunk-2[\s\S]*const readStatus = \(\) => requestJson\("\/api\/status\?two"\)/u);
    const entries = prompt.slice(prompt.indexOf('## Failing fragments'));
    assert.match(entries, /scenario 1[\s\S]*scenario 3[\s\S]*scenario 4/u);
    return replacements;
  });
  const originalFragments = inspectAcceptanceFragments(original, 'http').fragments;
  const fragments = inspectAcceptanceFragments(result.httpTestCode, 'http').fragments;
  assert.deepEqual(fragments.map(fragment => fragment.chunkId), ['http-chunk-1', 'http-chunk-1', 'http-chunk-1', 'http-chunk-2', 'http-chunk-2']);
  assert.equal(fragments[1].code, originalFragments[1].code);
  assert.equal(fragments[4].code, originalFragments[4].code);
  assert.deepEqual([fragments[0].code, fragments[2].code, fragments[3].code], replacements);
  assert.equal((await executeRepaired(t, result.httpTestCode)).http.passed, 5);
});

test('duplicate titles require exact stack position or a unique TC, including legacy merged snapshots', async () => {
  const block = 'it("duplicate", async () => { assert.strictEqual((await readStatus()).status, 200); });';
  const marked = mergeHttpTestChunks([script(block), script(block, testBlock(3))]);
  const legacy = marked.replace(/^\/\* taskflow-http-chunk:[^\n]*\*\/\n/gmu, '');
  const inspection = inspectAcceptanceFragments(legacy, 'http');
  assert.equal(inspection.chunks.length, 2);
  const [first, second] = inspection.fragments;
  assert.equal(localizeRuntimeFailure(inspection, {}, [{ name: 'duplicate' }]), null);
  const position = { name: 'duplicate', stack: `at TestContext.run (http.test.mjs:${second.startLine}:35)` };
  assert.deepEqual(localizeRuntimeFailure(inspection, {}, [position]).runtimeFailures, [second]);
  assert.deepEqual(localizeRuntimeFailure(inspection, {}, [{ name: 'abbreviated [TC-003]' }]).runtimeFailures, [inspection.fragments[2]]);
  assert.notEqual(first.chunkId, second.chunkId);
  const previous = hashAcceptanceScripts(marked, '');
  await assert.rejects(repairFixture(previous, [], [{ name: 'duplicate' }], () => assert.fail('must not call the model')),
    error => error.code === 'acceptance_generation_blocked' && error.blockedState.reason === 'unlocalized_runtime_failure'
      && error.blockedState.baselineScripts.httpTestCode === marked);
  await assert.rejects(repairFixture(previous, [], [position], () => assert.fail('must not call the model'), 'stale'),
    error => error.blockedState.reason === 'stale_script_hash');
});

test('a failing test in a user IIFE is never selected as a merged chunk fragment', async t => {
  const nested = '(async () => {\n' + testBlock(2, 'assert.strictEqual((await readStatus()).status, 500);') + '\n})();';
  const original = mergeHttpTestChunks([script(testBlock(1), nested), script(testBlock(3))]);
  const before = await executeRepaired(t, original);
  assert.equal(before.http.failed, 1);
  assert.deepEqual(inspectAcceptanceFragments(original, 'http').fragments.map(item => item.tcIds[0]), ['TC-001', 'TC-003']);
  await assert.rejects(repairFixture(hashAcceptanceScripts(original, ''), acceptanceCases(3), before.http.failures,
    () => assert.fail('unowned test must not reach the model')),
  error => error.blockedState.reason === 'unlocalized_runtime_failure' && error.blockedState.baselineScripts.httpTestCode === original);
});

test('missing coverage is inserted in the owning earlier chunk without moving existing tests', async t => {
  const cases = acceptanceCases(3);
  const original = mergeHttpTestChunks([script(testBlock(1)), script(testBlock(3))],
    [{ testCases: cases.slice(0, 2) }, { testCases: cases.slice(2) }]);
  const previous = hashAcceptanceScripts(original, '');
  const generated = await repairFixture(previous, cases, [], prompt => {
    assert.match(prompt, /"chunkId": "http-chunk-1"[\s\S]*"id": "TC-002"/u);
    assert.doesNotMatch(prompt, /"chunkId": "http-chunk-2"/u);
    return testBlock(2);
  });
  const inspection = inspectAcceptanceFragments(generated.httpTestCode, 'http');
  assert.deepEqual(inspection.fragments.map(item => [item.chunkId, item.tcIds[0]]),
    [['http-chunk-1', 'TC-001'], ['http-chunk-1', 'TC-002'], ['http-chunk-2', 'TC-003']]);
  assert.equal((await executeRepaired(t, generated.httpTestCode)).http.passed, 3);
});

test('missing-coverage repair accepts multiple top-level test statements in both single-script and chunked modes', async t => {
  const cases = acceptanceCases(4);
  const singleGenerated = await generateAcceptanceScripts({
    requirements: REQUIREMENTS, candidateFiles: FILES, testCases: cases, testSwitches: SWITCHES,
    llm: { async chat({ purpose, messages }) {
      if (purpose === 'generate_tests_1') return response({ httpTestCode: script(testBlock(1)) });
      assert.equal(purpose, 'generate_http_fragment_repair');
      const prompt = messages.at(-1).content;
      assert.match(prompt, /TC-002[\s\S]*TC-003[\s\S]*TC-004/u);
      return response({ fragmentCode: [testBlock(2), testBlock(3), testBlock(4)].join('\n\n') });
    } },
  });
  const singleCheck = inspectAcceptanceFragments(singleGenerated.httpTestCode, 'http');
  assert.deepEqual(singleCheck.fragments.map(item => item.tcIds[0]), ['TC-001', 'TC-002', 'TC-003', 'TC-004']);
  assert.equal(singleCheck.fragments[0].code, testBlock(1));
  assert.equal((await executeRepaired(t, singleGenerated.httpTestCode)).http.passed, 4);

  const chunkedOriginal = mergeHttpTestChunks([script(testBlock(1)), script(testBlock(4))],
    [{ testCases: cases.slice(0, 3) }, { testCases: cases.slice(3) }]);
  const chunkedPrevious = hashAcceptanceScripts(chunkedOriginal, '');
  const chunkedGenerated = await repairFixture(chunkedPrevious, cases, [], prompt => {
    assert.match(prompt, /"chunkId": "http-chunk-1"[\s\S]*"TC-002"[\s\S]*"TC-003"/u);
    return [testBlock(2), testBlock(3)].join('\n\n');
  });
  const chunkedCheck = inspectAcceptanceFragments(chunkedGenerated.httpTestCode, 'http');
  assert.deepEqual(chunkedCheck.fragments.map(item => [item.chunkId, item.tcIds[0]]), [
    ['http-chunk-1', 'TC-001'], ['http-chunk-1', 'TC-002'], ['http-chunk-1', 'TC-003'], ['http-chunk-2', 'TC-004'],
  ]);
  assert.equal((await executeRepaired(t, chunkedGenerated.httpTestCode)).http.passed, 4);
});

async function localRuntime({ workspace }) {
  const { createApp } = await import(`${pathToFileURL(path.join(workspace, 'src/app.mjs')).href}?run=${Math.random()}`);
  const candidate = await createApp();
  const html = await readFile(path.join(workspace, 'public/index.html'), 'utf8');
  const server = createServer(async (req, res) => {
    const route = req.url.split('?')[0];
    const result = route === '/api/status'
      ? await candidate.handle(route)
      : { status: 200, body: html };
    res.writeHead(result.status, { 'content-type': req.url === '/api/status' ? 'application/json' : 'text/html' });
    res.end(result.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

function codingResponse() {
  return {
    content: '', finishReason: 'tool_calls',
    toolCalls: [
      ...FILES.map((file, index) => ({ id: String(index), name: 'write_file', arguments: file })),
      { id: 'done', name: 'finish', arguments: { summary: 'Candidate ready', checklistSelfCheck: buildValidCodingChecklist(FILES[0].path, APP) } },
    ],
  };
}

function deliveryFixture(dataDir) {
  const testCases = acceptanceCases(10);
  const requirements = testCases.map(item => ({ id: item.reqIds[0], title: item.id, description: item.expectedResult }));
  const snapshot = {
    specResult: normalizeSpec({ title: 'Status', requirements }, REQUIREMENTS),
    designReview: { verdict: 'pass', testPlan: { testCases, testMatrix: [], exitCriteria: [] } },
  };
  const projectId = 'p0-1-project';
  const runId = 'p0-1-run';
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  for (const node of workflowGraph.nodes) node.enabled = !['meeting', 'design_review', 'e2e_test', 'review'].includes(node.id);
  const run = { id: runId, status: 'running', automaticDelivery: { status: 'running' }, stages: [], events: [] };
  const project = { id: projectId, runs: [run] };
  const store = { getRun: () => ({ project, run }), async save() {} };
  const calls = [];
  let resuming = false;
  const state = createServiceState({
    store, dataDir, executable: null, useSandbox: false, runBrowser: false, verifyArchive: false, coldStartCheck: false,
    startRuntime: localRuntime,
    runDelivery: options => runAgenticDelivery({ ...options, rootDir: dataDir,
      resumeFrom: options.resumeFrom ?? { mode: 'resume_greenfield_gate', greenfieldSnapshot: snapshot } }),
    llmForRole: role => ({
      async chat({ purpose, messages }) {
        calls.push({ role, purpose });
        if (role === 'coding') return codingResponse();
        assert.equal(role, 'verification');
        if (purpose === 'generate_http_fragment_repair') {
          assert.match(messages.at(-1).content, /scenario 7/u);
          assert.ok(!messages.at(-1).content.includes('candidate source'));
          return response({ fragmentCode: testBlock(7, resuming ? undefined : 'assert.ok(false);') });
        }
        assert.equal(purpose, 'generate_http_script');
        const firstBatch = messages.at(-1).content.includes('Mandatory Test Case Tags in httpTestCode (EVERY tag MUST appear in at least one test(...) name): [TC-001]');
        return response({ httpTestCode: firstBatch ? script(...[1, 2, 3, 4, 5, 6].map(number => testBlock(number)))
          : script(testBlock(7, 'assert.ok(true);'), ...[8, 9, 10].map(number => testBlock(number))) });
      },
    }),
  });
  const checkpoints = createIterationAndCheckpointHandlers(state);
  const controls = createWorkflowControlHandlers({
    store, pauseRequested: new Set(), deliveryController: { available: true, resumeFromCheckpoint: checkpoints.resumeFromCheckpoint },
  });
  return {
    state, project, run, calls,
    start: () => executeDeliveryTask(state, { projectId, runId, requirements: REQUIREMENTS, workflowTemplate: 'fast', workflowGraph }),
    resume: () => {
      resuming = true;
      return controls.resumeRun(projectId, runId);
    },
  };
}

test('a later batch blocks, checkpoints both batches, and resumes only the missing fragment against the same candidate', async t => {
  const fixture = deliveryFixture(await temporaryRoot(t));
  const { state, project, run, calls } = fixture;
  fixture.start();
  await Promise.all([...state.inFlightTasks]);
  const status = await createLifecycleHandlers(state).status(project, run);
  assert.equal(run.status, 'blocked', status.error);
  assert.equal(status.routing, 'verification_blocked');
  assert.equal(status.resumable, true);
  assert.equal(status.nodeTraces.api_test.status, 'blocked');
  const { dir } = state.archivePaths(run.id);
  const cp = await jsonFile(dir, 'greenfield-gate-checkpoint.json');
  const blocked = await jsonFile(dir, 'acceptance-blocked-state.json');
  assert.deepEqual(status.blockedState, blocked);
  assert.deepEqual(cp.greenfieldSnapshot.acceptanceBlockedState, blocked);
  assert.deepEqual(cp.greenfieldSnapshot.persistedFragments, blocked.persistedFragments);
  assert.deepEqual(blocked.persistedFragments.map(item => item.code), [1, 2, 3, 4, 5, 6, 8, 9, 10].map(number => testBlock(number)));
  assert.deepEqual(blocked.coverageContract.tcIds, acceptanceCases(10).map(item => item.id));
  assert.deepEqual(blocked.failedFragments[0].expectedCases, [acceptanceCases(10)[6]]);
  assert.equal(blocked.failedFragments[0].attempts, 3);
  assert.equal(cp.greenfieldSnapshot.codingSnapshot.candidateCommit, blocked.candidateCommit);
  assert.equal(cp.greenfieldSnapshot.codingSnapshot.sourceHash, blocked.sourceHash);
  assert.deepEqual(status.attempts.map(item => item.routing), ['verification_blocked']);
  const artifact = cp.priorArtifacts.find(item => item.name === 'acceptance-blocked-state.json');
  assert.deepEqual(JSON.parse(artifact.content), blocked);

  await fixture.resume();
  await Promise.all([...state.inFlightTasks]);
  const result = await jsonFile(dir, 'report.json');
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.attempts.map(item => item.routing), ['accepted']);
  assert.equal(result.attempts[0].http.passed, 10);
  assert.equal(result.attempts[0].candidateCommit, blocked.candidateCommit);
  assert.equal(result.attempts[0].sourceHash, blocked.sourceHash);
  assert.equal(calls.filter(call => call.role === 'coding').length, 1);
  assert.deepEqual(calls.filter(call => call.role === 'verification').map(call => call.purpose), [
    'generate_http_script', 'generate_http_script', 'generate_http_fragment_repair',
    'generate_http_fragment_repair', 'generate_http_fragment_repair',
  ]);
});

test('single-script and fragment-repair parsers accept fenced JS blocks, raw JS, and legacy JSON', () => {
  const sampleJs = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { openPage, resetApp } from "./harness.mjs";',
    'test(\'[TC-001][REQ-001] quotes "and" `backticks`\\nwork\', async () => {',
    '  await resetApp();',
    '  const session = await openPage({ viewport: "desktop", path: "/" });',
    '  assert.ok((await session.page.title()).length > 0);',
    '  await session.close();',
    '});',
  ].join('\n');
  const fenced = parseSingleScriptResponse({
    finishReason: 'stop',
    content: `Coverage: Covers TC-001 desktop flow\n\n\`\`\`js\n${sampleJs}\n\`\`\``,
  }, 'browser');
  assert.equal(fenced.code, sampleJs);
  assert.equal(fenced.coverageSummary, 'Covers TC-001 desktop flow');

  const raw = parseSingleScriptResponse({ finishReason: 'stop', content: sampleJs }, 'browser');
  assert.equal(raw.code, sampleJs);

  const legacyJson = parseSingleScriptResponse({
    finishReason: 'stop',
    content: JSON.stringify({ coverageSummary: 'legacy', browserTestCode: sampleJs }),
  }, 'browser');
  assert.equal(legacyJson.code, sampleJs);
  assert.equal(legacyJson.coverageSummary, 'legacy');

  const repairFenced = parseFragmentRepairResponse({
    finishReason: 'stop',
    content: `Here is the repaired test:\n\`\`\`javascript\n${testBlock(2)}\n\`\`\``,
  }, 'http');
  assert.equal(repairFenced, testBlock(2));

  assert.throws(
    () => parseSingleScriptResponse({ finishReason: 'length', content: `\`\`\`js\n${sampleJs}\n\`\`\`` }, 'browser'),
    /Truncated acceptance script response/u,
  );
  assert.throws(
    () => parseSingleScriptResponse({ finishReason: 'stop', content: 'No code returned here.' }, 'browser'),
    /did not contain valid JavaScript code/u,
  );
});

test('chunked acceptance generation disables jsonMode for single-script & repair calls and injects browserObservation into e2e only', async () => {
  const e2eCases = [
    { id: 'TC-011', layer: 'e2e', reqIds: ['REQ-001'], expectedResult: 'Desktop and mobile render ready status' },
  ];
  const allCases = [...acceptanceCases(11), ...e2eCases];
  const browserCode = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { openPage, resetApp } from "./harness.mjs";',
    'test("[TC-011][REQ-001] desktop & mobile check", async () => {',
    '  await resetApp();',
    '  for (const viewport of ["desktop", "mobile"]) {',
    '    const session = await openPage({ viewport, path: "/" });',
    '    assert.match(await session.page.locator("body").textContent(), /ready/iu);',
    '    await session.assertNoOverflow();',
    '    session.assertClean();',
    '    await session.close();',
    '  }',
    '});',
  ].join('\n');
  const observedCalls = [];
  const browserObservation = {
    title: 'Status Workbench',
    visibleTestIds: ['login-form', 'login-submit'],
    hiddenTestIds: ['workbench-panel'],
    interactiveControls: 4,
    ariaSnapshot: '- heading "Sign In"\n- textbox "Username"\n- button "Log In"',
  };
  const generated = await generateAcceptanceScripts({
    requirements: REQUIREMENTS,
    candidateFiles: FILES,
    testCases: allCases,
    maxCasesPerBatch: 11,
    browserObservation,
    testSwitches: { runApiTest: true, runE2eTest: true },
    llm: {
      async chat(req) {
        observedCalls.push(req);
        if (req.purpose === 'generate_http_script') {
          const batchNums = [...req.messages[1].content.matchAll(/\[TC-(\d{3})\]/gu)].map(m => Number(m[1]));
          const uniqueNums = [...new Set(batchNums)];
          const batchHttp = script(...uniqueNums.map(num => testBlock(num)));
          return { content: `Coverage: HTTP batch\n\`\`\`js\n${batchHttp}\n\`\`\``, finishReason: 'stop' };
        }
        return { content: `Coverage: E2E desktop+mobile\n\`\`\`js\n${browserCode}\n\`\`\``, finishReason: 'stop' };
      },
    },
  });
  const httpCalls = observedCalls.filter(call => call.purpose === 'generate_http_script');
  const browserCalls = observedCalls.filter(call => call.purpose === 'generate_browser_script');
  assert.equal(httpCalls.length, 2);
  assert.equal(browserCalls.length, 1);
  for (const call of [...httpCalls, ...browserCalls]) assert.equal(call.jsonMode, false);
  for (const call of httpCalls) assert.doesNotMatch(call.messages[1].content, /Playwright ARIA accessibility snapshot/u);
  assert.match(browserCalls[0].messages[1].content, /Initially visible data-testid values: login-form, login-submit/u);
  assert.match(browserCalls[0].messages[1].content, /Initially hidden data-testid values.*workbench-panel/u);
  assert.match(browserCalls[0].messages[1].content, /- button "Log In"/u);
  assert.match(generated.browserTestCode, /TC-011/u);
});

test('verificationOptions extracts browserObservation and e2e candidate context preserves expanded public file excerpts', () => {
  const opts = verificationOptions({
    effectiveRequirements: REQUIREMENTS,
    specResult: { spec: null },
    designReview: null,
    lastCoding: { candidateCommit: 'abc1234', sourceHash: 'hash1234', selfChecks: [] },
    lastSelf: {
      smoke: {
        browserSmoke: {
          ok: true,
          skipped: false,
          title: 'Ticket App',
          visibleTestIds: ['auth-panel'],
          hiddenTestIds: ['ticket-board'],
          interactiveControls: 3,
          ariaSnapshot: '- heading "Ticket App"',
        },
      },
    },
    runApiTest: true,
    runE2eTest: true,
    onProgress: () => {},
  }, null);
  assert.deepEqual(opts.browserObservation, {
    title: 'Ticket App',
    visibleTestIds: ['auth-panel'],
    hiddenTestIds: ['ticket-board'],
    interactiveControls: 3,
    ariaSnapshot: '- heading "Ticket App"',
  });

  const longPublicHtml = `<main data-testid="root">${'<div class="pad">content</div>'.repeat(60)}<button data-testid="final-submit">Save</button></main>`;
  const largeFiles = [
    { path: 'public/index.html', content: longPublicHtml },
    ...Array.from({ length: 7 }, (_, i) => ({ path: `src/mod-${i}.mjs`, content: `export const x${i} = ${i};\n`.repeat(120) })),
  ];
  const e2eContext = buildCandidateContext(largeFiles, { layer: 'e2e' });
  assert.match(e2eContext.text, /final-submit/u);
});
