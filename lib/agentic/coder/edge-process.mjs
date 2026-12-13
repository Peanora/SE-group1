import { fileURLToPath } from 'node:url';
import { runProcess } from '../../runtime/managed-process.mjs';

const worker = fileURLToPath(new URL('./browser-worker.mjs', import.meta.url));

// Navigation timeouts do not cover a hung driver, context creation or exit.
// Keep a hard deadline around the whole process tree, including cleanup.
export async function inspectEdge(request, signal) {
  const result = await runProcess(process.execPath, [worker], {
    input: JSON.stringify(request), signal, timeoutMs: request.timeoutMs + 7_000,
    maxOutputBytes: 524_288,
  });
  if (!result.terminationConfirmed) throw new Error('Edge worker termination unconfirmed after ' + result.stopReason);
  if (result.stopReason) throw new Error('Edge worker stopped: ' + result.stopReason);
  if (result.exitCode !== 0) throw new Error('Edge worker exited without a report (code ' + result.exitCode + ').');
  let report;
  try { report = JSON.parse(result.stdout); }
  catch { throw new Error('Invalid Edge worker report.'); }
  if (typeof report?.ok !== 'boolean') throw new Error('Missing Edge worker verdict.');
  return report;
}
