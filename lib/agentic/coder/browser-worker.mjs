import { performEdgeInspection } from './browser-probe.mjs';

// Only trusted controller code runs here. The candidate stays in the runtime
// owned by the parent. The worker has no model credentials or workspace input.
process.stdin.setEncoding('utf8');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const result = await performEdgeInspection(JSON.parse(input));
process.stdout.write(JSON.stringify(result));
