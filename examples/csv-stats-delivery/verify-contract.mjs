import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runCliVerificationEngine } from '../../lib/agentic/acceptance/engines/cli-engine.mjs';

const workspace = fileURLToPath(new URL('.', import.meta.url));
const { cases } = JSON.parse(await readFile(new URL('acceptance-plan.json', import.meta.url), 'utf8'));
const suite = await runCliVerificationEngine({
  workspace,
  profile: { effectiveRuntimeMode: 'native', commands: { cliEntry: 'node src/cli.mjs' } },
  cases,
});
console.log('CLI', suite.passed, '/', cases.length);
if (!suite.ok || suite.passed !== 21 || cases.length !== 21) {
  console.error(suite.failures);
  process.exitCode = 1;
}
