import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';

const pass = { verdict: 'pass', summary: 'Reviewed', issues: [] };
const read = { name: 'read', file: 'RULES.md' };
const quote = 'Keep API stable';

async function fixture(t) {
  const repoPath = await mkdtemp(path.join(os.tmpdir(), 'review-reader-'));
  t.after(() => rm(repoPath, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', args, { cwd: repoPath, input, encoding: 'utf8', windowsHide: true }).trim();
  git(['init', '-q']);
  const files = { 'RULES.md': '# Rules\r\n' + quote, '.env': 'Keep hidden', 'binary.bin': 'Keep binary\0' };
  const tree = Object.entries(files).map(([file, content]) =>
    '100644 blob ' + git(['hash-object', '-w', '--stdin'], content) + '\t' + file + '\n').join('');
  const commit = git(['-c','user.name=QA','-c','user.email=test@example.invalid','commit-tree',git(['mktree'],tree),'-m','fixture']);
  await writeFile(path.join(repoPath, 'RULES.md'), 'Keep dirty');
  return { repoPath, commit };
}

async function review(revision, ...answers) {
  const prompts = [];
  const llm = { async chat({ messages }) {
    prompts.push(messages.at(-1).content);
    assert.ok(prompts.length <= answers.length);
    return { content: JSON.stringify(answers[prompts.length - 1]), receipt: { model: 'mock' } };
  } };
  const result = await reviewCandidateAndTests({
    llm, requirements: 'Check API', candidateFiles: [{ path: 'api.mjs', content: 'export const api = 1;' }],
    httpTestCode: '', browserTestCode: '', executionResult: { allPassed: true, http: {ok:true}, browserSuite: {ok:true} },
    reviewRevision: revision, candidateCommit: revision.commit,
  });
  assert.equal(result.receipts.length, answers.length);
  return { prompts, result };
}

test('missing rules can be read from the pinned commit before passing', async t => {
  const { prompts, result } = await review(await fixture(t), { tools: [read] }, pass);
  assert.match(prompts[1], /Keep API stable/u);
  assert.equal(result.verdict, 'pass');
});

test('exact citation on second line of fetched CRLF file verifies', async t => {
  const issue = { category: 'code_defect', title: 'Compatibility', severity: 'advisory',
    evidence: { path: read.file, startLine: 2, endLine: 2, quote } };
  const { result } = await review(await fixture(t), { tools: [read] }, { ...pass, issues: [issue] });
  assert.equal(result.issues[0].evidenceStatus, 'verified');
});

test('list, search and read exclude secrets, binaries and dirty bytes', async t => {
  const { prompts } = await review(await fixture(t), { tools: [{ name:'list' }, { name:'search', text:'Keep' },
    { name:'read', file:'.env' }, { ...read, line:2 }, { name:'shell' }] }, pass);
  assert.doesNotMatch(prompts[1], /hidden|binary|dirty|\.env|未授权工具/u);
  const { results } = JSON.parse(prompts[1]);
  assert.deepEqual(results[0], { total:1, files:[read.file] });
  assert.deepEqual(results[1].hits, [{ file:read.file, line:2, text:quote }]);
  assert.ok(results[2].error);
  assert.equal(results[3].content, quote);
});

test('unsupported, duplicate and excess requests terminate', async t => {
  const revision = await fixture(t);
  const request = { tools:[read] };
  const denied = await review(revision, { tools:[{ name:'shell' }] }, pass);
  assert.match(denied.prompts[1], /未授权工具.*\n.*最终/u);
  const repeat = await review(revision, request, request, pass);
  assert.match(repeat.prompts[2], /重复请求/u);
  const excess = await review(revision, request, { tools:[{name:'list'}] }, request);
  assert.equal(excess.result.verdict, 'incomplete');
});

test('direct verdict needs one chat and no snapshot access', async () => {
  const { prompts } = await review({ repoPath:'unused', commit:'a'.repeat(40) }, pass);
  assert.equal(prompts.length, 1);
});
import { reviewTestSources } from '../lib/agentic/workflow/brownfield-nodes.mjs';

test('review reads pinned Unity, Python and Go tests', async t => {
  const { repoPath } = await fixture(t);
  const git = (args, input) => execFileSync('git', args, { cwd: repoPath, input, encoding: 'utf8', windowsHide: true }).trim();
  const paths = ['Assets/Tests/EditMode/BootstrapEditMode.cs', 'Assets/Tests/PlayMode/BootstrapPlayMode.cs',
    'checks/test_api.py', 'service_test.go'];
  const blob = git(['hash-object', '-w', '--stdin'], 'pinned');
  git(['update-index', '--index-info'], paths.map(file => '100644 ' + blob + '\t' + file + '\n').join(''));
  const headCommitSha = git(['-c','user.name=QA','-c','user.email=test@example.invalid','commit-tree',git(['write-tree']),'-m','tests']);
  const sources = await reviewTestSources({ worktreePath: repoPath, headCommitSha, inspection: { existingPaths: paths } }, []);
  assert.deepEqual(sources.map(f => f.path).sort(), paths.sort());
  assert.ok(sources.every(f => f.content === 'pinned'));
});
