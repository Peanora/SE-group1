import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAgenticLlm, summarizeReceipts } from '../lib/agentic/llm.mjs';
import { archives, loadSample, prepareSite, revision } from './webtestbench/dataset.mjs';
import { runBrowser } from './webtestbench/browser.mjs';
import { evaluate, matchIntents, renderResults, summary } from './webtestbench/report.mjs';

const help = `npm run benchmark:webtest -- --case 0049 [--smoke | --live [--judge]]
  --case 0049    单题，内置自动构建 0049 / 0040 / 0042
  --smoke        默认运行固定用例，不调用模型。首次运行需下载题库和安装样本依赖
  --live         使用 LLM_BASE_URL、LLM_MODEL、LLM_API_KEY 调用测试模型
  --judge        额外调用模型匹配检查项，仅与 --live 一起使用
  --root <dir>   独立缓存和报告目录，默认 D:\\Codex\\Taskflow-WebTestBench
  --dist <dir>   使用该题已构建的静态网站，可用于其他题目
  --offline      仅用本机缓存运行固定用例`;

export function parseOptions(args) {
  const flag = { type: 'boolean', default: false };
  const value = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    case: value, root: value, dist: value, live: flag, judge: flag, smoke: flag, offline: flag, help: flag,
  } });
  if (values.help) return { help: true };
  const id = values.case ?? '0049';
  if (!/^\d{4}$/u.test(id) || Number(id) < 1 || Number(id) > 100) throw new Error('请提供 0001 至 0100 的四位题号。');
  if (values.live && (values.offline || values.smoke)) throw new Error('--live 与 --offline、--smoke 互斥。');
  if (values.judge && !values.live) throw new Error('--judge 需要显式指定 --live。');
  const fallback = process.platform === 'win32' ? 'D:\\Codex\\Taskflow-WebTestBench' : 'output/webtestbench';
  const root = path.resolve(values.root || fallback);
  return { id, root, dist: values.dist && path.resolve(values.dist), live: values.live, judge: values.judge,
    offline: values.offline, cache: path.join(root, 'work', 'cache') };
}

function runStatus(rows, reservations) {
  if (!rows.length || rows.some(r => r.status === 'unknown')) return 'incomplete';
  if (reservations && (rows.map(r => r.status).join(',') !== 'fail,pass,pass'
      || !rows[0].detail.includes('Overlapping meeting') || !rows[0].detail.includes('Received: 1'))) return 'unexpected';
  return 'completed';
}

async function execute(options, output, scratch, report, receipts) {
  const { signal, id, live, judge } = options;
  const llm = live ? createAgenticLlm({ onReceipt: receipt => receipts.push(receipt) }) : null;
  const chat = llm && (args => llm.chat({ ...args, role: 'verification', signal }));
  report.model = llm?.model || null;
  const { instruction } = await loadSample(options);
  const { site, siteHash } = await prepareSite(options, scratch);
  report.siteHash = siteHash;
  const sampleId = options.dist ? null : id;
  const browser = await runBrowser({ scratch, output, site, instruction, sampleId, chat, signal });
  Object.assign(report, browser);
  const text = renderResults(report.rows);
  if (live && text) await writeFile(path.join(output, 'result_extracted.md'), text);
  if (judge && text) {
    // Load reference results only after writing predictions and closing the browser.
    const { checklist } = await loadSample(options);
    report.links = await matchIntents(chat, report.rows, checklist);
    report.score = evaluate(checklist, report.rows, report.links);
  }
  report.status = runStatus(report.rows, !live && sampleId === '0049');
  if (!live && sampleId !== '0049' && report.rows.some(row => row.status === 'fail')) report.status = 'unexpected';
}

export async function runBenchmark(options, signal = new AbortController().signal) {
  const { root, id, live } = options;
  const index = 'WebTestBench_' + id;
  const mode = live ? 'live' : 'smoke';
  const work = path.join(root, 'work');
  const outputs = path.join(root, 'outputs');
  await mkdir(work, { recursive: true });
  await mkdir(outputs, { recursive: true });
  const started = Date.now();
  const run = await mkdtemp(path.join(outputs, mode + '-' + started + '-'));
  const output = path.join(run, index);
  await mkdir(output);
  console.log('WebTestBench ' + mode + ' → ' + output);
  const scratch = await mkdtemp(path.join(work, id + '-'));
  const receipts = [];
  const report = { index, revision, mode, startedAt: new Date(started).toISOString(),
    archiveHash: options.dist ? null : archives[id], status: 'error' };
  try {
    await execute({ ...options, signal }, output, scratch, report, receipts);
  } catch (err) {
    report.error = err.message;
    throw err;
  } finally {
    report.durationMs = Date.now() - started;
    report.usage = summarizeReceipts(receipts);
    try {
      await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
      await writeFile(path.join(output, 'report.md'), summary(report));
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    }
  }
  return report;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) return console.log(help);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const report = await runBenchmark(options, controller.signal);
    console.log(summary(report));
    if (report.status !== 'completed') process.exitCode = 1;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
