import { execFileSync } from 'node:child_process';
import { devices } from 'playwright-core';

// The expectations are derived independently of Taskflow's readers and summarizers.
// The suite is opt-in so that the development cases can be run without evaluating it.
function deviceProfiles() {
  const profiles = Object.entries(devices).map(([name, d]) => ({
    label: name,
    engine: d.defaultBrowserType,
    width: d.viewport.width,
    height: d.viewport.height,
    scale: d.deviceScaleFactor,
  }));
  const total = profiles.reduce((sum, p) => sum + p.width, 0);
  const groups = new Map();
  for (const p of profiles) groups.set(p.engine, (groups.get(p.engine) || 0) + p.height);
  return {
    id: 'device-registry',
    name: '设备视口清单',
    request: '帮我比较这些资料的数值和明细。',
    files: { 'descriptors.jsonl': profiles.map((item) => JSON.stringify(item)).join('\n') },
    expect: {
      format: 'report',
      rows: profiles.length,
      order: profiles.map((p) => p.label),
      metric: ['width', total],
      groups: ['height', Object.fromEntries(groups)],
    },
  };
}

function historyFixture() {
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const base = process.env.TF_MATERIALS_BENCH_REF || 'HEAD';
  if (!/^(?:HEAD|[a-f0-9]{7,40})$/iu.test(base)) throw Error('请用 Git 提交哈希指定统计基线。');
  const log = git('log', '-48', '--no-merges', '--no-renames', '--format=@@%h|%cs', '--numstat', base, '--');
  const entries = [];
  for (const line of log.split(/\r?\n/u)) {
    if (line.startsWith('@@')) {
      const [key, day] = line.slice(2).split('|');
      entries.push({ key, day, files: 0, delta: 0 });
    }
    const match = /^(\d+)\t(\d+)\t/u.exec(line);
    if (!match) continue;
    const current = entries.at(-1);
    current.files++;
    current.delta += Number(match[1]) - Number(match[2]);
  }
  if (!entries.length) throw Error('缺少 Git 历史，不能执行此项。');
  const table = [
    'revision\tdate\tchanged_files\tnet_lines',
    ...entries.map((e) => [e.key, e.day, e.files, e.delta].join('\t')),
  ];
  return {
    id: 'repository-history',
    name: '版本变更记录',
    request: '汇总各次变更的文件数量，保留可检索的记录。',
    files: { 'changes.tsv': '\ufeff' + table.join('\r\n') },
    expect: {
      format: 'report',
      rows: entries.length,
      order: entries.map((e) => e.key),
      metric: ['net_lines', entries.reduce((s, r) => s + r.delta, 0)],
    },
  };
}

function documents() {
  const paths = Intl.supportedValuesOf('timeZone')
    .filter((n) => n.includes('/'))
    .sort();
  const sample = paths.filter((_, i) => i % 7 === 2);
  return {
    id: 'runtime-index',
    name: '时区名称索引',
    request: '整理为便于分段检索的文献，显示每条的出处。',
    files: { 'catalog.txt': sample.join('\r\n') },
    expect: {
      format: 'reader',
      rows: sample.length,
      order: sample.map((n) => n.slice(0, 42)),
      quotes: sample.length,
    },
  };
}
export function heldOutCases() {
  return [deviceProfiles(), historyFixture(), documents()];
}
