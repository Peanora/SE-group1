import { randomInt } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { casesFor } from './core-bench/cases.mjs';
import { runProblem } from './core-bench/runner.mjs';
import { selectedModel } from './core-bench/models.mjs';

const { values } = parseArgs({
  options: Object.fromEntries(
    ['out', 'case', 'engine', 'seed', 'limit', 'model', 'effort', 'profile'].map((name) => [
      name,
      { type: 'string' },
    ]),
  ),
});
const mode = values.engine ?? 'fixture';
const profile = values.profile ?? 'chat';
if (!['chat', 'locked'].includes(profile)) throw Error('profile 仅支持普通聊天 chat 或预设验收 locked。');
const live = mode !== 'fixture';
if (!['fixture', 'api', 'native'].includes(mode)) throw Error('engine 可选 fixture、native 或 api。');
const seed = Number(values.seed ?? randomInt(2147483647));
if (!Number.isSafeInteger(seed) || seed < 0 || seed > 4294967295) throw Error('seed 需要无符号 32 位整数。');
const problems = casesFor(seed).filter((p) => !values.case || p.id === values.case);
if (!problems.length)
  throw Error(
    '未知题目。可选 ' +
      casesFor(seed)
        .map((p) => p.id)
        .join('、'),
  );
const limit = live ? Number(values.limit) : 6;
if (live && (!values.case || !Number.isInteger(limit) || limit < 1 || limit > 100))
  throw Error('真实模型运行需要明确授权，使用 --case 选择一道题并使用 --limit 指定本轮最多请求数。');
const parent = path.resolve(values.out || tmpdir());
await mkdir(parent, { recursive: true });
const folder = await mkdtemp(path.join(parent, 'taskflow-core-'));
const invoiced = path.join(folder, 'requests.jsonl');
const connection = live ? await selectedModel(mode, values) : {};
let calls = 0;
if (live) {
  const invoke = connection.provider.invoke;
  connection.provider.invoke = async (p) => {
    if (calls >= limit) throw Error('已达本次真实调用授权上限。');
    appendFileSync(
      invoiced,
      JSON.stringify({
        number: ++calls,
        time: new Date().toISOString(),
        run: p.turn.id,
        model: p.binding.model,
        agent: p.agent.key,
      }) + '\n',
    );
    return invoke(p);
  };
}
const results = [];
console.log('Report folder', folder, 'seed', seed, 'engine', mode);
for (const problem of problems) {
  const row = await runProblem({ problem, folder, mode, profile, limit, ...connection });
  results.push(row);
  console.log(row.ok ? 'PASS' : 'FAIL', row.id, row.runId, row.assessment ?? row.error);
}
const passed = results.filter((r) => r.ok).length;
const report = { seed, mode, profile, realRequests: calls, passed, total: results.length, results };
const rows = results.map(
  (r) =>
    '| ' +
    [r.domain, r.ok ? '通过' : '未通过', r.runId ?? '未启动', r.zipHash ?? '未通过独立评测'].join(' | ') +
    ' |',
);
const md = [
  '# Taskflow 跨领域评测',
  '',
  profile === 'chat'
    ? '普通聊天，仅给任务目标与原始文件，预期结果由交付后的独立检查保留。'
    : '预设验收，启动时附上公开验收条件，交付后独立追加检查。',
  '',
  live
    ? '真实模型，按托管请求或原生回合计数。原生回合内部推理次数未知。'
    : '离线回归使用预先编写的模型响应，执行与验收走真实工具。此结果不能代表模型解题率。',
  '',
  '运行方式 ' +
    mode +
    '，随机种子 ' +
    seed +
    '。通过 ' +
    passed +
    ' / ' +
    results.length +
    '，真实模型请求 ' +
    calls +
    ' 次。',
  '',
  '| 任务 | 结果 | 运行编号 | 交付 ZIP SHA-256 |',
  '|---|---|---|---|',
  ...rows,
  '',
  ...results.map((r) => '- ' + r.domain + '　' + (r.assessment ?? '未通过，详见对应目录的 assessment.json')),
  '',
].join('\n');
await writeFile(path.join(folder, 'summary.json'), JSON.stringify(report, null, 2));
await writeFile(path.join(folder, 'summary.md'), md);
console.log('Passed', passed, '/', results.length, 'actual requests', calls);
if (passed !== results.length) process.exitCode = 1;
