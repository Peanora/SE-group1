import test from 'node:test';
import assert from 'node:assert/strict';
import { canCompleteOnVerifiedHash } from '../lib/agentic/coder/stage-loop.mjs';
import { buildPlanRepairPrompt } from '../lib/agentic/acceptance/playwright-direct.mjs';

test('canCompleteOnVerifiedHash allows intermediate layers with matching passing incremental check', () => {
  const verifiedCtx = {
    pendingProbeError: null,
    lastIncrementalCheck: { ok: true, sourceHash: 'hash-abc' },
  };
  const verifiedStage = {
    before: null,
    requireFullSelfCheck: false,
    writtenFiles: ['public/categories.js'],
  };
  assert.equal(canCompleteOnVerifiedHash(verifiedCtx, verifiedStage, 'hash-abc'), true);

  // Must refuse if workspace changed after incremental check
  assert.equal(canCompleteOnVerifiedHash(verifiedCtx, verifiedStage, 'hash-mutated'), false);

  // Must refuse if nothing was written in this layer
  assert.equal(canCompleteOnVerifiedHash(verifiedCtx, { ...verifiedStage, writtenFiles: [] }, 'hash-abc'), false);

  // Must refuse if incremental check failed
  assert.equal(
    canCompleteOnVerifiedHash({ pendingProbeError: null, lastIncrementalCheck: { ok: false, sourceHash: 'hash-abc' } }, verifiedStage, 'hash-abc'),
    false,
  );

  // Final layer still requires full self-check hash match
  assert.equal(
    canCompleteOnVerifiedHash(
      { pendingProbeError: null, lastSelfCheckPassed: true, lastSelfCheckHash: 'hash-final', lastIncrementalCheck: { ok: true, sourceHash: 'hash-abc' } },
      { ...verifiedStage, requireFullSelfCheck: true },
      'hash-final',
    ),
    true,
  );
  assert.equal(
    canCompleteOnVerifiedHash(
      { pendingProbeError: null, lastSelfCheckPassed: false, lastSelfCheckHash: 'hash-final', lastIncrementalCheck: { ok: true, sourceHash: 'hash-final' } },
      { ...verifiedStage, requireFullSelfCheck: true },
      'hash-final',
    ),
    false,
  );
});

test('buildPlanRepairPrompt includes exact missing TM IDs and scenario descriptions', () => {
  const prompt = buildPlanRepairPrompt(
    new Error('Missing assigned UI case IDs: TM-005, TM-009'),
    [
      { id: 'TM-005', scenario: 'Invalid negative input shows inline error' },
      { id: 'TM-009', dimension: 'Filter by category updates summary chart' },
    ],
  );
  assert.match(prompt, /\[TM-005\] Invalid negative input shows inline error/u);
  assert.match(prompt, /\[TM-009\] Filter by category updates summary chart/u);
  assert.match(prompt, /appear verbatim in brackets/u);

  const generic = buildPlanRepairPrompt(new Error('Empty Playwright plan.'), []);
  assert.match(generic, /Empty Playwright plan/u);
});
