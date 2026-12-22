import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_ARCHETYPES,
  DEFAULT_ARCHETYPE_ID,
  DEFAULT_STACK_ID,
  STACK_CATALOG,
  VERIFICATION_ENGINES,
  getCatalogSnapshot,
  normalizeAppProfile,
  resolveProjectProfile,
} from '../lib/stacks/registry.mjs';
import { validateProjectFiles } from '../lib/runtime/project-files.mjs';
import { validateFilePathForTool } from '../lib/agentic/coder/workspace.mjs';
import { runStaticAudit } from '../lib/agentic/static-audit.mjs';
import { hasVerifiedArchive } from '../lib/agentic/delivery/release-policy.mjs';

test('registry exposes 9 archetypes, 20 stacks, and 4 verification engines', () => {
  assert.equal(APP_ARCHETYPES.length, 9);
  assert.equal(STACK_CATALOG.length, 20);
  assert.equal(Object.keys(VERIFICATION_ENGINES).length, 4);
  const snap = getCatalogSnapshot();
  assert.equal(snap.defaultArchetypeId, DEFAULT_ARCHETYPE_ID);
  assert.equal(snap.defaultStackId, DEFAULT_STACK_ID);
  assert.equal(snap.dockerBaseImages.length, 4);
});

test('normalizeAppProfile preserves legacy default and validates compatibility fail-closed', () => {
  const def = normalizeAppProfile(null);
  assert.deepEqual(def, {
    archetypeId: 'web-fullstack',
    stackId: 'node-zero-dep-web',
    runtimeMode: 'auto',
    effectiveRuntimeMode: 'native',
  });

  const pyApi = normalizeAppProfile({ archetypeId: 'api-service', stackId: 'python-fastapi-api' });
  assert.equal(pyApi.effectiveRuntimeMode, 'docker');

  const ext = normalizeAppProfile({ archetypeId: 'browser-extension' });
  assert.equal(ext.stackId, 'edge-chrome-extension');
  assert.equal(ext.effectiveRuntimeMode, 'native');

  assert.throws(() => normalizeAppProfile({ archetypeId: 'cli-tool', stackId: 'node-zero-dep-web' }), /不兼容/u);
  assert.throws(() => normalizeAppProfile({ archetypeId: 'api-service', stackId: 'python-fastapi-api', runtimeMode: 'native' }), /依赖 Docker/u);
  assert.throws(() => normalizeAppProfile({ stackId: 'unknown-stack' }), /不支持的技术栈/u);
});

test('file policy & workspace path guard adapt per stack while keeping legacy strict', () => {
  assert.throws(() => validateProjectFiles([{ path: 'src/main.py', content: 'print(1)\n' }]), /扩展名/u);
  assert.equal(validateFilePathForTool('package.json').ok, false);

  const pyProfile = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'python-fastapi-api' });
  const validated = validateProjectFiles([
    { path: 'requirements.txt', content: 'fastapi\n' },
    { path: 'src/main.py', content: 'from fastapi import FastAPI\napp = FastAPI()\n' },
    { path: 'tests/test_api.py', content: 'def test_ok(): assert True\n' },
  ], pyProfile.filePolicy);
  assert.equal(validated.length, 3);
  assert.equal(validateFilePathForTool('requirements.txt', pyProfile.filePolicy).ok, true);
  assert.equal(validateFilePathForTool('.platform/secret', pyProfile.filePolicy).ok, false);
});

test('static audit adapts third-party imports and catches Python/Go injection flaws', () => {
  const legacyRes = runStaticAudit([{ path: 'src/app.mjs', content: "import express from 'express';\n" }]);
  assert.equal(legacyRes.passed, false);
  assert.ok(legacyRes.findings.some(f => f.ruleId === 'THIRD_PARTY_IMPORT'));

  const modernProfile = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'node-express-api' });
  const modernRes = runStaticAudit([{ path: 'src/app.ts', content: "import express from 'express';\nexport const app = express();\n" }], { stackProfile: modernProfile });
  assert.equal(modernRes.passed, true);

  const pyProfile = resolveProjectProfile({ archetypeId: 'cli-tool', stackId: 'python-cli' });
  const pyBad = runStaticAudit([
    { path: 'src/cli.py', content: 'import subprocess\nsubprocess.run("ls", shell=True)\ncur.execute(f"SELECT * FROM u WHERE id={uid}")\n' },
  ], { stackProfile: pyProfile });
  assert.equal(pyBad.passed, false);
  assert.ok(pyBad.findings.some(f => f.ruleId === 'PY_DANGEROUS_CALL'));
  assert.ok(pyBad.findings.some(f => f.ruleId === 'SQL_TEMPLATE_CONCAT'));

  const goProfile = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'go-gin-api' });
  const goBad = runStaticAudit([
    { path: 'src/main.go', content: 'package main\nfunc q() { db.Query(fmt.Sprintf("SELECT %s", x)) }\n' },
  ], { stackProfile: goProfile });
  assert.equal(goBad.passed, false);
  assert.ok(goBad.findings.some(f => f.ruleId === 'SQL_TEMPLATE_CONCAT'));
});

test('hasVerifiedArchive enforces archetype-specific release gates', () => {
  const commit = 'a'.repeat(40);
  const srcHash = 'b'.repeat(64);
  const zipHash = 'c'.repeat(64);
  const delivery = { sha256: zipHash, candidateCommit: commit, sourceHash: srcHash, manifest: { candidateCommit: commit, sourceHash: srcHash } };
  const passSuite = { ok: true, passed: 3, failed: 0, skipped: 0, notRun: 0 };

  // Legacy fullstack requires both http and browser
  const httpOnlyVerification = {
    status: 'checks_passed', archiveHash: zipHash, candidateCommit: commit, sourceHash: srcHash,
    sourceUnchanged: true, terminationConfirmed: true,
    coldStart: { passed: true, skipped: false, terminationConfirmed: true, httpStatus: 200 },
    http: passSuite,
    browserSuite: { ok: false, passed: 0, failed: 0, skipped: 1, notRun: 0 },
  };
  assert.equal(hasVerifiedArchive(delivery, httpOnlyVerification), false);
  // API-service archetype passes with HTTP suite only
  assert.equal(hasVerifiedArchive(delivery, httpOnlyVerification, { archetypeId: 'api-service', stackId: 'python-fastapi-api' }), true);

  // CLI archetype passes with contractSuite and non-HTTP coldStart
  const cliVerification = {
    status: 'checks_passed', archiveHash: zipHash, candidateCommit: commit, sourceHash: srcHash,
    sourceUnchanged: true, terminationConfirmed: true,
    coldStart: { passed: true, skipped: false, terminationConfirmed: true, httpStatus: null },
    contractSuite: passSuite,
  };
  assert.equal(hasVerifiedArchive(delivery, cliVerification, { archetypeId: 'cli-tool', stackId: 'node-ts-cli' }), true);
  assert.equal(hasVerifiedArchive(delivery, cliVerification, { archetypeId: 'web-fullstack', stackId: 'node-zero-dep-web' }), false);
});
