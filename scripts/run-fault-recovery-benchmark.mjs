#!/usr/bin/env node
import { runFaultRecoveryBenchmark } from '../lib/agentic/benchmarks/fault-recovery-suite.mjs';

const args = new Set(process.argv.slice(2));
const mode = args.has('--live') ? 'live' : 'offline';

if (mode === 'live' && !args.has('--authorize-live-model')) {
  console.error('拒绝执行真实模型基准：请先获得明确用量授权并传入 --authorize-live-model。');
  process.exit(2);
}

const report = await runFaultRecoveryBenchmark({ mode });
console.log(JSON.stringify(report, null, 2));
if (report.scenariosPassed !== report.scenariosTotal || report.falsePassRate > 0) {
  process.exit(1);
}
