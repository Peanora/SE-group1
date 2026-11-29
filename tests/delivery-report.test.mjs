import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createZip } from '../lib/zip.mjs';
import { deliveryColdStartCommand } from '../lib/delivery-gates.mjs';
import {
  evaluateDeliveryGates,
  inspectDeliveryManifest,
  renderDeliveryReportHtml,
  renderDeliveryReportMarkdown,
} from '../lib/delivery-report.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const SPEC_HASH = hash('spec-v1');
const PLAN_HASH = hash('plan-v1');
const COMMIT_HASH = 'a'.repeat(40);
const ARCHIVE_NAME = 'planned-web-123e4567-e89b-42d3-a456-426614174000.zip';

test('cold-start copy command passes the archive path and mode to the CLI', () => {
  const sample = 'node scripts/verify-planned-delivery.mjs --archive "delivery.zip" --cold-start';
  assert.equal(deliveryColdStartCommand(), sample);
  assert.equal(deliveryColdStartCommand('other archive.zip'), sample);
  assert.equal(deliveryColdStartCommand(`${ARCHIVE_NAME}" & echo unexpected`), sample);
  assert.equal(deliveryColdStartCommand(`${ARCHIVE_NAME}\n`), sample);
  const command = deliveryColdStartCommand().replace('delivery.zip', `review case ${randomUUID()}.zip`);
  const result = spawnSync(command, {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    shell: true,
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /规划源码包未获得有效复核结论/u);
});

test('evaluateDeliveryGates fails closed until all 6 gates and backend acceptance pass', () => {
  const blocked = evaluateDeliveryGates({ specApproved: false, planApproved: false });
  assert.equal(blocked.readyForDelivery, false);
  assert.equal(blocked.passedCount, 0);
  assert.equal(blocked.totalCount, 6);

  const reviewBlocked = evaluateDeliveryGates({
    specApproved: true,
    planApproved: true,
    specRevision: SPEC_HASH,
    planRevision: PLAN_HASH,
    hasDefinition: true,
    candidateCommit: COMMIT_HASH,
    httpChecks: [{ passed: true }, { passed: true }],
    browserChecks: [{ passed: true }],
    reviewStatus: 'completed',
    openBlockers: 1,
    accepted: true,
  });
  assert.equal(reviewBlocked.readyForDelivery, false);
  assert.equal(reviewBlocked.passedCount, 5);
  assert.equal(reviewBlocked.gates.find(g => g.id === 'review_cleared').status, 'failed');

  const ready = evaluateDeliveryGates({
    specApproved: true,
    planApproved: true,
    specRevision: SPEC_HASH,
    planRevision: PLAN_HASH,
    hasDefinition: true,
    candidateCommit: COMMIT_HASH,
    httpChecks: [{ passed: true }, { passed: true }],
    browserChecks: [{ passed: true }],
    reviewStatus: 'completed',
    openBlockers: 0,
    accepted: true,
  });
  assert.equal(ready.readyForDelivery, true);
  assert.equal(ready.passedCount, 6);
  assert.ok(ready.gates.every(g => g.status === 'passed'));
});

test('inspectDeliveryManifest parses verified ZIP entries and rejects tampered content', () => {
  const appContent = 'export function handle() { return { status: 200 }; }\n';
  const serverContent = 'console.log("launcher");\n';
  const readmeContent = '# Delivered App\n';
  const files = [
    { path: 'src/app.mjs', content: appContent },
    { path: 'server.mjs', content: serverContent },
    { path: 'delivery/requirements.md', content: readmeContent },
  ];
  const manifestObj = {
    version: 1,
    profileId: 'planned-web-v1',
    sourceHash: hash(appContent),
    binding: {
      projectId: 'proj_1',
      runId: 'run_1',
      candidateCommit: COMMIT_HASH,
      specRevision: SPEC_HASH,
      planRevision: PLAN_HASH,
    },
    files: files.map(f => ({
      path: f.path,
      bytes: Buffer.byteLength(f.content, 'utf8'),
      sha256: hash(f.content),
    })),
  };
  const zip = createZip([
    ...files.map(f => ({ name: f.path, content: f.content })),
    { name: 'delivery/manifest.json', content: JSON.stringify(manifestObj, null, 2) },
  ]);

  const parsed = inspectDeliveryManifest(zip, ARCHIVE_NAME);
  assert.equal(parsed.totalFiles, 3);
  assert.deepEqual(parsed.counts, { source: 1, runtime: 1, delivery: 1 });
  assert.equal(parsed.binding.candidateCommit, COMMIT_HASH);
  assert.match(parsed.archiveHash, /^[a-f0-9]{64}$/u);
  assert.equal(parsed.verifyCommand, `node scripts/verify-planned-delivery.mjs --archive "${ARCHIVE_NAME}" --cold-start`);
  assert.ok(renderDeliveryReportMarkdown({ manifest: parsed }).includes(parsed.verifyCommand));
  assert.ok(renderDeliveryReportHtml({ manifest: parsed }).includes(parsed.verifyCommand.replaceAll('"', '&quot;')));

  const tamperedZip = createZip([
    { name: 'src/app.mjs', content: appContent + '// tampered\n' },
    { name: 'server.mjs', content: serverContent },
    { name: 'delivery/requirements.md', content: readmeContent },
    { name: 'delivery/manifest.json', content: JSON.stringify(manifestObj, null, 2) },
  ]);
  assert.throws(() => inspectDeliveryManifest(tamperedZip), /校验不一致/u);
});

test('renderDeliveryReportMarkdown and renderDeliveryReportHtml include gates, hashes, and escape XSS', () => {
  const evaluation = evaluateDeliveryGates({
    specApproved: true,
    planApproved: true,
    specRevision: SPEC_HASH,
    planRevision: PLAN_HASH,
    hasDefinition: true,
    candidateCommit: COMMIT_HASH,
    httpChecks: [{ passed: true }],
    browserChecks: [{ passed: true }],
    reviewStatus: 'completed',
    openBlockers: 0,
    accepted: true,
  });
  const snapshot = {
    projectName: '预约系统<script>alert(1)</script>',
    runId: 'run_demo_01',
    generatedAt: '2026-11-29T19:00:00Z',
    evaluation,
    versions: [{ kind: '源码候选', status: '已记录提交', reference: COMMIT_HASH }],
    evidence: [{ label: 'HTTP 接口', value: '1 / 1 项通过' }],
  };

  const md = renderDeliveryReportMarkdown(snapshot);
  assert.match(md, /已通过全部独立门禁/u);
  assert.match(md, new RegExp(COMMIT_HASH));

  const html = renderDeliveryReportHtml(snapshot);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.match(html, /Taskflow 软件交付验收报告/u);
});
