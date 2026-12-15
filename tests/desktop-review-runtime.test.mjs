import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { lintGeneratedCode } from '../lib/agentic/review/eslint.mjs';

test('the desktop production dependency set includes the mandatory review engine', async () => {
  const require = createRequire(import.meta.url);
  const manifest = require('../package.json');
  const lock = require('../package-lock.json').packages;
  assert.ok(manifest.dependencies.eslint, 'The portable build omits development dependencies');
  assert.equal(lock[''].dependencies.eslint, manifest.dependencies.eslint);
  assert.ok(!lock['node_modules/eslint'].dev && !lock['node_modules/eslint'].optional);
  const result = await lintGeneratedCode([{ path: 'src/fixture.mjs', content: 'const unused = 1;' }]);
  assert.equal(result.status, 'completed');
  assert.ok(result.findings.some(item => item.ruleId === 'no-unused-vars'));
});
