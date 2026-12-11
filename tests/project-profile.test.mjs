import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../lib/runtime/project-files.mjs';
import { validateWebDeliverySources } from '../lib/runtime/web-delivery.mjs';

function makeFiles(count, prefix = 'src/modules/mod') {
  const files = [{ path: 'src/app.mjs', content: 'export async function createApp() { return { async handle() { return { status: 200, headers: {}, body: "ok" }; }, close() {} }; }\n' }];
  for (let i = 1; i < count; i += 1) {
    files.push({ path: `${prefix}${i}.mjs`, content: `export const id${i} = ${i};\n` });
  }
  return files;
}

test('S3-1: default profile keeps legacy 60-file limit while medium-modular allows 80 modular files', async () => {
  const { resolveProjectProfile, DEFAULT_PROJECT_PROFILE_ID } = await import('../lib/runtime/project-profile.mjs');
  assert.equal(DEFAULT_PROJECT_PROFILE_ID, 'small-zero-dep');

  const files61 = makeFiles(61);
  assert.throws(() => validateProjectFiles(files61), /60/u, 'Default profile must still reject 61 files');

  const files80 = makeFiles(80, 'src/modules/entity-');
  files80[79] = { path: 'public/components/card.js', content: 'export function renderCard() { return "<div/>"; }\n' };
  const medium = resolveProjectProfile('medium-modular');
  assert.equal(medium.id, 'medium-modular');
  assert.equal(medium.allowExternalDependencies, false);

  const validated = validateProjectFiles(files80, { profile: 'medium-modular' });
  assert.equal(validated.length, 80);

  const webValidated = validateWebDeliverySources(files80, { profile: 'medium-modular' });
  assert.equal(webValidated.length, 80);

  const workspace = await mkdtemp(path.join(os.tmpdir(), 's3-medium-ws-'));
  try {
    await applyProjectFiles({ workspace, files: files80, profile: 'medium-modular' });
    const loaded = await readProjectFiles(workspace, { profile: 'medium-modular' });
    assert.equal(loaded.length, 80);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S3-2: medium-modular keeps all security and hard-cap boundaries fail-closed', async () => {
  const { resolveProjectProfile } = await import('../lib/runtime/project-profile.mjs');
  const medium = resolveProjectProfile('medium-modular');

  assert.throws(
    () => validateProjectFiles([{ path: 'src/../outside.mjs', content: 'export const x = 1;\n' }], { profile: medium }),
    /保留名称|不安全目录|相对/u,
  );
  assert.throws(
    () => validateProjectFiles([{ path: 'src/.git/config.mjs', content: 'x' }], { profile: medium }),
    /保留名称|不安全目录/u,
  );
  assert.throws(
    () => validateProjectFiles([{ path: 'src/node_modules/pkg.mjs', content: 'x' }], { profile: medium }),
    /保留名称|不安全目录/u,
  );
  assert.throws(
    () => validateProjectFiles(makeFiles(medium.maxFiles + 1), { profile: medium }),
    new RegExp(String(medium.maxFiles), 'u'),
  );
  assert.throws(
    () => validateProjectFiles([{ path: 'src/big.mjs', content: 'a'.repeat(medium.maxFileBytes + 1) }], { profile: medium }),
    /KiB|超过/u,
  );
  assert.throws(
    () => validateWebDeliverySources([
      { path: 'src/app.mjs', content: 'const api_key = "sk-1234567890abcdef123456"; export async function createApp() {}\n' },
    ], { profile: medium }),
    /凭据|绝对路径/u,
  );
});

test('S3-3: dynamic budget scales with task count and enforces profile hard caps', async () => {
  const { computeProfileBudget, resolveProjectProfile } = await import('../lib/runtime/project-profile.mjs');

  const small4 = computeProfileBudget('small-zero-dep', { taskCount: 4 });
  const small12 = computeProfileBudget('small-zero-dep', { taskCount: 12 });
  assert.equal(small4.maxCoderTurnsPerAttempt, 26);
  assert.equal(small4.maxTotalCalls, 80);
  assert.equal(small4.timeoutMs, 1_800_000);
  assert.equal(small12.maxTotalCalls, 80, 'small-zero-dep must remain capped at 80 calls');

  const medProfile = resolveProjectProfile('medium-modular');
  const med4 = computeProfileBudget('medium-modular', { taskCount: 4 });
  const med12 = computeProfileBudget('medium-modular', { taskCount: 12 });
  const medHuge = computeProfileBudget('medium-modular', {
    taskCount: 100,
    overrides: { maxTotalCalls: 9999, maxCoderTurnsPerAttempt: 999, timeoutMs: 99_999_999 },
  });

  assert.ok(med12.maxCoderTurnsPerAttempt > med4.maxCoderTurnsPerAttempt, 'turns must scale up from 4 to 12 tasks');
  assert.ok(med12.maxTotalCalls > med4.maxTotalCalls, 'total calls must scale up from 4 to 12 tasks');
  assert.ok(med12.timeoutMs > med4.timeoutMs, 'timeout must scale up from 4 to 12 tasks');

  assert.ok(med12.maxCoderTurnsPerAttempt <= medProfile.budget.hardCap.maxCoderTurnsPerAttempt);
  assert.ok(med12.maxTotalCalls <= medProfile.budget.hardCap.maxTotalCalls);
  assert.ok(med12.timeoutMs <= medProfile.budget.hardCap.timeoutMs);

  assert.equal(medHuge.maxCoderTurnsPerAttempt, medProfile.budget.hardCap.maxCoderTurnsPerAttempt);
  assert.equal(medHuge.maxTotalCalls, medProfile.budget.hardCap.maxTotalCalls);
  assert.equal(medHuge.timeoutMs, medProfile.budget.hardCap.timeoutMs);
});
