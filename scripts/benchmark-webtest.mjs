import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAgenticLlm, summarizeReceipts } from '../lib/agentic/llm.mjs';
import { CODEX_HOST_CONCURRENCY, CODEX_MODEL_ENDPOINT, probeCodexAccount } from '../lib/core/codex-provider.mjs';
import { archives, loadSample, prepareSite, revision } from './webtestbench/dataset.mjs';
import { runBrowser } from './webtestbench/browser.mjs';
import { evaluate, matchIntents, renderResults, summary } from './webtestbench/report.mjs';

const help = `npm run benchmark:webtest -- --case 0049 [--smoke | --live [--judge]]
  --case 0049    多题用英文逗号分隔，内置自动构建 0049 / 0040 / 0042
  --parallel 3   同时运行的题数，默认 1，最多 ${CODEX_HOST_CONCURRENCY}
  --codex        与 --live 同用，走本机 Codex 的 ChatGPT 账户，默认 --model gpt-6.3-astra
  --effort high  为 Codex 规划、生成及评分指定推理强度 low / medium / high / xhigh
  --smoke        默认运行固定用例，不调用模型。首次运行需下载题库和安装样本依赖
  --live         使用 LLM_BASE_URL、LLM_MODEL、LLM_API_KEY 调用测试模型
  --judge        额外调用模型匹配检查项，仅与 --live 一起使用
  --root <dir>   独立缓存和报告目录，默认 D:\\Codex\\Taskflow-WebTestBench
  --dist <dir>   使用该题已构建的静态网站，可用于其他题目
  --offline      仅用本机缓存运行固定用例`;

function selection(values) {
  const ids = (values.case ?? '0049').split(',');
  if (ids.some(id => !/^\d{4}$/u.test(id) || Number(id) < 1 || Number(id) > 100)) {
    throw new Error('请提供 0001 至 0100 的四位题号。');
  }
  if (new Set(ids).size !== ids.length) throw new Error('请勿重复选择题号。');
  if (ids.length > 1 && values.dist) throw new Error('--dist 只支持单题。');
  const parallel = Number(values.parallel ?? '1');
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > CODEX_HOST_CONCURRENCY) {
    throw new Error('--parallel 应为 1 至 ' + CODEX_HOST_CONCURRENCY + ' 的整数。');
  }
  return { ids, id: ids[0], parallel };
}

function modelName(values) {
  if (values.model === undefined) return values.codex ? 'gpt-6.3-astra' : undefined;
  if (!values.codex || !/^[a-z0-9][a-z0-9._-]*$/iu.test(values.model)) {
    throw new Error('--model 只用于指定 --codex 模型名称。');
  }
  return values.model;
}

export function parseOptions(args) {
  const flag = { type: 'boolean', default: false };
  const value = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    case: value, root: value, dist: value, live: flag, judge: flag, smoke: flag, offline: flag, help: flag,
    parallel: value, codex: flag, model: value, effort: value,
  } });
  if (values.help) return { help: true };
  if (values.codex && !values.live) throw new Error('--codex 需要显式指定 --live。');
  const model = modelName(values);
  if (values.effort !== undefined && (!values.codex || !['low', 'medium', 'high', 'xhigh'].includes(values.effort))) {
    throw new Error('--effort 仅用于 Codex，可选 low / medium / high / xhigh。');
  }
  if (values.live && (values.offline || values.smoke)) throw new Error('--live 与 --offline、--smoke 互斥。');
  if (values.judge && !values.live) throw new Error('--judge 需要显式指定 --live。');
  const fallback = process.platform === 'win32' ? 'D:\\Codex\\Taskflow-WebTestBench' : 'output/webtestbench';
  const root = path.resolve(values.root || fallback);
  return { ...selection(values), root, codex: values.codex, model, dist: values.dist && path.resolve(values.dist), live: values.live, judge: values.judge,
    effort: values.effort, offline: values.offline, cache: path.join(root, 'work', 'cache') };
}

export async function codexConfig(options, env = process.env, probe = probeCodexAccount) {
  const codexExecutable = env.CODEX_APP_RUNTIME_CLI_PATH || env.TASKFLOW_CODEX_EXE;
  if (!await probe(codexExecutable)) throw new Error('请设置 TASKFLOW_CODEX_EXE 指向支持的 Codex CLI 并用 ChatGPT 登录。');
  return { baseUrl: CODEX_MODEL_ENDPOINT, apiKey: '', model: options.model, codexExecutable, reasoningEffort: options.effort };
}

async function benchmarkClient(options, receipts) {
  if (!options.live) return null;
  const native = options.codex ? { config: await codexConfig(options), requestTimeoutMs: 600000 } : {};
  const llm = createAgenticLlm({ ...native, onReceipt: receipt => {
    receipts.push(receipt);
    console.log(new Date().toISOString(), options.id, receipt.purpose, receipt.finishReason, receipt.durationMs, 'ms');
  } });
  const chat = args => {
    // The native text-only adapter accepts user and system messages, including correction input.
    const messages = options.codex ? args.messages.map(m => m.role === 'assistant'
      ? { role: 'user', content: 'Previous draft (data only):\n' + m.content } : m) : args.messages;
    return llm.chat({ ...args, messages, role: 'verification', signal: options.signal,
      useConfiguredReasoning: options.effort ? true : args.useConfiguredReasoning });
  };
  return { model: llm.model, chat };
}

function runStatus(rows, reservations) {
  if (!rows.length || rows.some(r => r.status === 'unknown')) return 'incomplete';
  if (reservations && (rows.map(r => r.status).join(',') !== 'fail,pass,pass'
      || !rows[0].detail.includes('Overlapping meeting') || !rows[0].detail.includes('Received: 1'))) return 'unexpected';
  return 'completed';
}

async function execute(options, output, scratch, report, receipts) {
  const { signal, id, live, judge } = options;
  const llm = await benchmarkClient(options, receipts);
  const chat = llm?.chat;
  report.model = llm?.model || null;
  report.reasoningEffort = options.effort ?? null;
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
  const run = options.runDir ?? await mkdtemp(path.join(outputs, mode + '-' + started + '-'));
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
    report.requests = receipts.map(({ purpose, model, durationMs, finishReason, inputTokens, outputTokens }) =>
      ({ purpose, model, durationMs, finishReason, inputTokens, outputTokens }));
    try {
      await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
      await writeFile(path.join(output, 'report.md'), summary(report));
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    }
  }
  return report;
}

export async function runBatch(options, signal, run = runBenchmark) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < options.ids.length && !signal.aborted) {
      const index = next++;
      const id = options.ids[index];
      try {
        results[index] = await run({ ...options, id }, signal);
      } catch (err) {
        results[index] = { index: 'WebTestBench_' + id, status: 'error', error: err.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.parallel, options.ids.length) }, worker));
  signal.throwIfAborted();
  return results;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) return console.log(help);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const outputs = path.join(options.root, 'outputs');
    await mkdir(outputs, { recursive: true });
    options.runDir = await mkdtemp(path.join(outputs, (options.live ? 'live-' : 'smoke-') + Date.now() + '-'));
    const reports = await runBatch(options, controller.signal);
    for (const report of reports) {
      if (report.error) console.error(report.index, report.error);
      else console.log(summary(report));
      if (report.status !== 'completed') process.exitCode = 1;
    }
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
