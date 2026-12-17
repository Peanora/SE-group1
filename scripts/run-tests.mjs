import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(ROOT, 'tests');

const E2E_TESTS = new Set([
  'agentic-workbench-browser.test.mjs',
  'final-integration-e2e.test.mjs',
  'se-l-defect-replay.test.mjs',
  'stage-delivery.test.mjs',
  'test-report-browser.test.mjs',
]);

const INTEGRATION_TESTS = new Set([
  'acceptance-batches.test.mjs',
  'acceptance-lifecycle.test.mjs',
  'agentic-acceptance.test.mjs',
  'agentic-coder.test.mjs',
  'agentic-delivery-http.test.mjs',
  'agentic-risk-integration.test.mjs',
  'browser-handoff.test.mjs',
  'chat-first.test.mjs',
  'coder-self-check.test.mjs',
  'desktop-changes.test.mjs',
  'desktop-antigravity.test.mjs',
  'desktop-cli.test.mjs',
  'desktop-lead.test.mjs',
  'desktop-run-binding-http.test.mjs',
  'git-worktree-brownfield.test.mjs',
  'http-authoring.test.mjs',
  'macos-sandbox.test.mjs',
  'managed-reply-recovery.test.mjs',
  'parallel-worktree-coder.test.mjs',
  'playwright-adapter.test.mjs',
  'playwright-agents.test.mjs',
  'playwright-direct.test.mjs',
  'playwright-native.test.mjs',
  'progressive-multi-dev-coder.test.mjs',
  'release-parent-delivery-handoff.test.mjs',
  'release-rtm-handoff.test.mjs',
  'se-b-workflow-consistency.test.mjs',
  'se-b2-approval-integrity-and-recovery.test.mjs',
  'se-c-brownfield-rollback-persistence.test.mjs',
  'se-e3-report-delivery-version-binding.test.mjs',
  'se-g-cross-os-delivery.test.mjs',
  'se-integration-evidence.test.mjs',
  'se-m-human-approval-binding.test.mjs',
  'se-o-matrix-reverify.test.mjs',
  'session-switch.test.mjs',
  'sqlite-store-and-sse.test.mjs',
  'stage-correction.test.mjs',
  'stage-release.test.mjs',
  'stage-restart.test.mjs',
  'start-local.test.mjs',
  'agent-core.test.mjs',
  'unified-agent.test.mjs',
  'web-runtime.test.mjs',
  'windows-sandbox.test.mjs',
  'workflow-driven-delivery.test.mjs',
  'workflow-engine.test.mjs',
  'workflow-resume.test.mjs',
  'workspace-delivery.test.mjs',
]);

function selectLayer(layer, allFiles) {
  if (layer === 'all') return allFiles;
  if (layer === 'e2e') return allFiles.filter(f => E2E_TESTS.has(f));
  if (layer === 'integration') return allFiles.filter(f => INTEGRATION_TESTS.has(f));
  if (layer === 'unit') return allFiles.filter(f => !E2E_TESTS.has(f) && !INTEGRATION_TESTS.has(f));
  throw new Error(`Unknown test layer: ${layer}. Expected unit | integration | e2e | all.`);
}

const args = process.argv.slice(2);
const layerIdx = args.indexOf('--layer');
const layer = layerIdx >= 0 ? args[layerIdx + 1] : 'all';
const reporter = args.includes('--dot') ? 'dot' : 'tap';
// Limit simultaneous test files independently of the workers inside Taskflow.
// Browser and sandbox tests can compete for process startup time on a busy host.
const limits = args.filter(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='));
if (limits.length > 1 || (limits.length && !/^--test-concurrency=[1-9]\d*$/u.test(limits[0]))) {
  throw new Error('Pass --test-concurrency=N once, with a positive integer.');
}
const concurrency = limits[0]?.slice('--test-concurrency='.length) ?? (layer === 'e2e' ? '2' : '4');

const allFiles = readdirSync(TESTS_DIR).filter(f => f.endsWith('.test.mjs')).sort();
const selected = selectLayer(layer, allFiles).map(f => path.join('tests', f));

if (!selected.length) {
  console.error(`No test files matched layer "${layer}".`);
  process.exit(1);
}

console.error(`[run-tests] layer=${layer} files=${selected.length} concurrency=${concurrency}`);
const res = spawnSync(
  process.execPath,
  ['--test', `--test-reporter=${reporter}`, `--test-concurrency=${concurrency}`, ...selected],
  { cwd: ROOT, stdio: 'inherit' },
);
process.exit(res.status ?? 1);
