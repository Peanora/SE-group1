import path from 'node:path';
import { parseArgs } from 'node:util';
import { verifyLightweightArchive } from '../lib/lightweight-archive-verification.mjs';

const usage = 'node scripts/verify-lightweight-archive.mjs --archive delivery.zip [--run run.json] [--output 目录] [--env-file .env]';

async function main() {
  const { values } = parseArgs({ options: {
    archive: { type: 'string' }, run: { type: 'string' }, output: { type: 'string' },
    'env-file': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.archive) throw new Error(usage);
  if (values['env-file']) process.loadEnvFile(path.resolve(values['env-file']));
  const archiveFile = path.resolve(values.archive);
  const outputDir = path.resolve(values.output ?? path.join(path.dirname(archiveFile), 'verification'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const report = await verifyLightweightArchive({ archiveFile, runFile: values.run, outputDir, signal: controller.signal });
    const checks = report.acceptance?.groups.flatMap(group => group.report.checks) ?? [];
    console.log(JSON.stringify({ status: report.status, archiveHash: report.archiveHash, runId: report.binding.runId,
      candidateCommit: report.binding.candidateCommit, sourceHash: report.sourceHash,
      requirementHash: report.binding.specRevision, planHash: report.planHash,
      coldStart: report.coldStart, checks: { passed: checks.filter(check => check.passed).length, total: checks.length },
      error: report.error ?? report.acceptance?.failure?.message ?? null, report: report.reportPath,
      modelCalls: 0, historicalAcceptanceVerified: false, taskAccepted: false }, null, 2));
    if (report.status !== 'checks_passed') process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

try { await main(); }
catch (error) { console.error(error.message); process.exitCode = 2; }
