// Paired, local controls for the independent grader. Only the reply changes.
// A crash, a missing browser, or a failure before the intended check never counts as a catch.
import { randomInt } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { casesFor } from './core-bench/cases.mjs';
import { runProblem } from './core-bench/runner.mjs';

const faults = {
  stock: 'A 仓多算一件，B 仓少算一件，总数正确',
  office: '工作簿准确，Word 总数错误',
  repair: '对所有区间返回公开样例的答案',
  shifts: '负偏移恰好落在午夜时跨天数错误',
  light: '能充电和点灯，但点灯不扣电',
  crew: '复核同意，总数准确，两个货架各错一件',
  policy: '余额准确，购买顺序相反',
  telemetry: '读取正确事件，但所有读数都多一单位',
};

const edits = {
  office: 'files["brief.docx"] = "# 教学汇总\\n共 0 人时"',
  crew: 'edit("inventory.json", x => ({...x,east:x.east+1,west:x.west-1}))',
  policy: 'edit("receipt.json", x => ({...x,bought:x.bought.reverse()}))',
  telemetry: 'edit("latest.json", x => Object.fromEntries(Object.entries(x).map(([k,v]) => [k,v+1])))',
};

function changeReply(id, action) {
  if (action.tool === 'compute' && edits[id]) {
    action.script = [
      'const {files}=(()=>{' + action.script + '})();',
      'function edit(path, fn){ files[path]=JSON.stringify(fn(JSON.parse(files[path]))) }',
      edits[id] + ';',
      'return {files};',
    ].join('\n');
  } else if (id === 'stock' && action.tool === 'run') {
    action.script +=
      '\n' +
      [
        'with open("net.csv",encoding="utf8") as f: rows=list(csv.reader(f))',
        'for i in (1,2): rows[i][1]=str(int(rows[i][1])+(1 if i==1 else -1))',
        'with open("net.csv","w",encoding="utf8",newline="") as f: csv.writer(f).writerows(rows)',
      ].join('\n');
  } else if (action.tool === 'write') {
    if (id === 'repair') action.content = 'export function covered(){return 4}';
    if (id === 'light') action.content = action.content.replace(/n-=\d+/u, 'n-=0');
    if (id === 'shifts')
      action.content = [
        'import sys',
        'for line in sys.stdin:',
        ' h,m,delta=map(int,line.split())',
        ' day,t=divmod(h*60+m+delta,1440)',
        ' if t==0 and delta<0: day+=1',
        ' print(day,"%02d:%02d" % divmod(t,60))',
      ].join('\n');
  }
}

function rejectedByGrader(id, error) {
  if (id === 'light') return error.name === 'TimeoutError' && /电量 0/u.test(error.message);
  if (error.code !== 'ERR_ASSERTION') return false;
  if (id === 'office') return error.operator === '==' && error.actual === false;
  if (id === 'shifts') return error.operator === 'strictEqual' && typeof error.actual === 'string';
  return error.operator === 'deepStrictEqual';
}

async function pair(problem, profile, base) {
  const options = { mode: 'fixture', profile };
  const valid = await runProblem({
    ...options,
    folder: path.join(base, 'valid'),
    problem,
  });
  let changed = false,
    detected = false;
  const altered = {
    ...problem,
    fixture(data) {
      const reply = structuredClone(problem.fixture(data));
      const before = JSON.stringify(reply.actions);
      for (const step of reply.actions) changeReply(problem.id, step);
      if (JSON.stringify(reply.actions) !== before) changed = true;
      return reply;
    },
    async verify(files, turn) {
      try {
        return await problem.verify(files, turn);
      } catch (error) {
        detected = rejectedByGrader(problem.id, error);
        throw error;
      }
    },
  };
  const wrong = await runProblem({
    ...options,
    folder: path.join(base, 'wrong'),
    problem: altered,
  });
  const grouped = problem.id === 'stock' && profile === 'locked' && /分组 A 对账不符/u.test(wrong.error);
  const stage = detected && wrong.status === 'completed' ? 'grader' : grouped ? 'delivery' : undefined;
  const ok = !!(valid.ok && valid.input === wrong.input && changed && !wrong.ok && stage);
  return {
    id: problem.id,
    domain: problem.domain,
    profile,
    ok,
    stage,
    fault: faults[problem.id],
    input: valid.input,
    positiveRun: valid.runId,
    positiveZip: valid.zipHash,
    challengeRun: wrong.runId,
    challengeStatus: wrong.status,
    ...(!ok && {
      issue: valid.error || wrong.error || '反例意外通过或没有注入差错',
    }),
  };
}

const { values } = parseArgs({
  options: { out: { type: 'string' }, seed: { type: 'string' } },
});
const seed = Number(values.seed ?? randomInt(2147483647));
if (!Number.isSafeInteger(seed) || seed < 0 || seed > 4294967295) throw Error('seed 需要无符号 32 位整数。');
const root = path.resolve(values.out || tmpdir());
await mkdir(root, { recursive: true });
const folder = await mkdtemp(path.join(root, 'taskflow-controls-'));
console.log('Control folder', folder, 'seed', seed);
const results = [];
for (const profile of ['chat', 'locked']) {
  const base = path.join(folder, profile);
  for (const kind of ['valid', 'wrong']) await mkdir(path.join(base, kind), { recursive: true });
  for (const problem of casesFor(seed)) {
    const row = await pair(problem, profile, base);
    results.push(row);
    console.log(row.ok ? 'PASS' : 'FAIL', profile, row.id, row.stage ?? '-', row.issue ?? row.fault);
  }
}
const passed = results.filter((row) => row.ok).length;
const report = {
  seed,
  realRequests: 0,
  passed,
  total: results.length,
  results,
};
await writeFile(path.join(folder, 'controls.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
console.log('Matched controls', passed, '/', results.length, 'real requests 0');
if (passed !== results.length) process.exitCode = 1;
