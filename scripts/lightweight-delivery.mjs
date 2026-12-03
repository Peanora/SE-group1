import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MAX_DOCX_BYTES, MAX_DOCUMENT_CHARS, parseDocument } from '../lib/documents.mjs';
import { readLightweightRun, startLightweightDelivery } from '../lib/lightweight-delivery.mjs';
import { readDeliveryJournal } from '../lib/delivery-run-journal.mjs';
import { WORKFLOW_BUDGET, startDeliveryWorkflow } from '../lib/delivery-workflow.mjs';

const usage = `研发流程交付\n  node scripts/lightweight-delivery.mjs start --requirements 原始需求.md --confirm-model-usage [--output 目录] [--env-file .env] [--acceptance-plan 独立验收.json] [--design-plan 固定设计.json] [--contract 公开实现契约.md] [--legacy]\n  node scripts/lightweight-delivery.mjs status --run 运行目录\n  可下调的单次预算 --timeout-ms ${WORKFLOW_BUDGET.timeoutMs} --max-calls ${WORKFLOW_BUDGET.maxCalls} --max-input-bytes ${WORKFLOW_BUDGET.maxInputBytes} --max-output-tokens ${WORKFLOW_BUDGET.maxOutputTokens}\n`;

function printSummary(record, directory) {
  const calls = record.calls;
  const tokens = field => calls.every(call => Number.isSafeInteger(call.receipt?.[field]))
    ? calls.reduce((total, call) => total + call.receipt[field], 0) : null;
  console.log(JSON.stringify({ runId: record.runId, status: record.status, phase: record.phase,
    reservedRequests: calls.length, dispatchedRequests: calls.some(call => !call.receipt) ? null
      : calls.filter(call => call.receipt.dispatched).length,
    inputTokens: tokens('inputTokens'), outputTokens: tokens('outputTokens'),
    startedAt: record.startedAt, finishedAt: record.finishedAt ?? null,
    failure: record.failures.at(-1)?.code ?? null, record: path.join(directory, 'run.json'),
    archive: record.status === 'delivered' ? path.join(directory, record.delivery.archive) : null }, null, 2));
}

async function readLimitedText(filename, limit, label) {
  const file = await stat(filename);
  if (!file.isFile() || file.size > limit) throw new Error(label + '超出大小限制或不是普通文件。');
  const bytes = await readFile(filename);
  if (bytes.length > limit) throw new Error(label + '超出大小限制。');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === '--help' || args.includes('--help')) { console.log(usage); return; }
  if (command === 'status') {
    const { values } = parseArgs({ args, options: { run: { type: 'string' } } });
    if (!values.run) throw new Error('请传入 --run 运行目录。');
    const directory = path.resolve(values.run);
    printSummary(readDeliveryJournal(directory) ?? await readLightweightRun(directory), directory);
    return;
  }
  if (command !== 'start') throw new Error('请使用 start 或 status，运行 --help 查看用法。');
  const budgetFlags = { 'timeout-ms': 'timeoutMs', 'max-calls': 'maxCalls', 'max-input-bytes': 'maxInputBytes', 'max-output-tokens': 'maxOutputTokens' };
  const { values } = parseArgs({ args, options: { requirements: { type: 'string' }, output: { type: 'string' },
    'env-file': { type: 'string' }, 'confirm-model-usage': { type: 'boolean' },
    'acceptance-plan': { type: 'string' }, 'design-plan': { type: 'string' }, contract: { type: 'string' }, legacy: { type: 'boolean' },
    ...Object.fromEntries(Object.keys(budgetFlags).map(flag => [flag, { type: 'string' }])) } });
  if (!values.requirements || !values['confirm-model-usage']) throw new Error('启动需要 --requirements 和 --confirm-model-usage。');
  if (values['env-file']) process.loadEnvFile(path.resolve(values['env-file']));
  const filename = path.resolve(values.requirements);
  const isDocx = path.extname(filename).toLowerCase() === '.docx';
  const info = await stat(filename);
  if (!info.isFile() || info.size > (isDocx ? MAX_DOCX_BYTES : 4 * MAX_DOCUMENT_CHARS)) throw new Error('需求文件超出导入大小限制或类型无效。');
  const bytes = await readFile(filename);
  const { name, source } = parseDocument({ filename, ...(isDocx ? { fileBase64: bytes.toString('base64') }
    : { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }) });
  const input = { filename: source.filename, sha256: createHash('sha256').update(bytes).digest('hex') };
  const budget = Object.fromEntries(Object.entries(budgetFlags).filter(([flag]) => flag in values).map(([flag, key]) => [key, Number(values[flag])]));
  const acceptancePlan = values['acceptance-plan'] === undefined ? undefined
    : JSON.parse(await readLimitedText(values['acceptance-plan'], 256 * 1024, '独立验收清单'));
  if (values.legacy && values['design-plan']) throw new Error('固定设计需使用新版交付流程。');
  const designPlan = values['design-plan'] === undefined ? undefined
    : JSON.parse(await readLimitedText(values['design-plan'], 96 * 1024, '固定设计'));
  const implementationContract = values.contract === undefined ? undefined
    : await readLimitedText(values.contract, 16 * 1024, '公开实现契约');
  const outputDir = path.resolve(values.output ?? path.join(process.env.DATA_DIR || 'data', 'lightweight'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const start = values.legacy ? startLightweightDelivery : startDeliveryWorkflow;
    const result = await start({ requirements: source.content, projectName: name, input, outputDir, budget,
      acceptancePlan, designPlan, implementationContract, signal: controller.signal, onState: state => console.error(`[Taskflow] ${state.phase} ${state.detail} ${state.rootDir}`) });
    printSummary(result.record, result.rootDir);
    if (result.record.status !== 'delivered') process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

try { await main(); }
catch (error) { console.error(`[Taskflow] ${error.message}`); process.exitCode = 2; }
