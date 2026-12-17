import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import * as backendContracts from '../lib/core/contracts.mjs';

async function loadFrontendContracts() {
  const tsPath = path.resolve('frontend/studio/contracts.ts');
  const source = await readFile(tsPath, 'utf8');
  const jsSource = stripTypeScriptTypes(source, { mode: 'strip' });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(jsSource, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('frontend/studio/contracts.ts matches lib/core/contracts.mjs runtime enums and constants 1:1', async () => {
  const frontendContracts = await loadFrontendContracts();
  const sharedConstants = [
    'CONTRACT_VERSION',
    'RUN_STATUSES',
    'NODE_STATUSES',
    'SSE_EVENT_TYPES',
    'SSE_HEARTBEAT_MS',
    'EXECUTION_MODES',
    'WORKFLOW_NODE_KINDS',
    'WORKFLOW_ROLES',
    'VALIDATION_LEVELS',
    'VALIDATION_LAYERS',
    'HUMAN_DECISION_ACTIONS',
    'REQUIRED_CORE_NODE_IDS',
    'RESCUE_REF_PREFIX',
    'CRITIQUE_SEVERITIES',
    'PARALLEL_WORKER_STATUSES',
    'LOG_LEVELS',
    'VERIFICATION_LEVELS',
    'ASSERTION_SCOPES',
    'TOPOLOGY_MODES',
    'WORKFLOW_PRESETS',
  ];

  for (const key of sharedConstants) {
    assert.ok(key in backendContracts, `backend contracts.mjs missing export: ${key}`);
    assert.ok(key in frontendContracts, `frontend contracts.ts missing export: ${key}`);
    assert.deepEqual(
      frontendContracts[key],
      backendContracts[key],
      `Contract mismatch for ${key}`,
    );
  }

  assert.ok(backendContracts.WORKFLOW_API_ROUTES, 'backend missing WORKFLOW_API_ROUTES');
  assert.ok(frontendContracts.WORKFLOW_API_ROUTES, 'frontend missing WORKFLOW_API_ROUTES');
  assert.deepEqual(
    Object.keys(frontendContracts.WORKFLOW_API_ROUTES).sort(),
    Object.keys(backendContracts.WORKFLOW_API_ROUTES).sort(),
    'WORKFLOW_API_ROUTES keys must match between backend and frontend',
  );
  for (const routeKey of Object.keys(backendContracts.WORKFLOW_API_ROUTES)) {
    assert.equal(
      frontendContracts.WORKFLOW_API_ROUTES[routeKey]('proj-1', 'run-2'),
      backendContracts.WORKFLOW_API_ROUTES[routeKey]('proj-1', 'run-2'),
      `WORKFLOW_API_ROUTES.${routeKey} URL builder output must match`,
    );
  }
});
