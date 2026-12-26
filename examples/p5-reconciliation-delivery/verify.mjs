import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('./src/cli.mjs', import.meta.url));
assert.ok(fs.existsSync(cli));
const root = fs.mkdtempSync(path.join(tmpdir(), 'p5-blackbox-'));
const hash = (file) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const snapshot = (dir) =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((f) => [f, hash(path.join(dir, f))]),
  );
const head = 'orderId,amount,orderTime,notes\r\n';
const csv = head + 'A,10.00,2024-01-01,a\nB,5.50,2024-01-02,b\n';
const pay = (paymentId, amount, orderIds = []) => ({
  paymentId,
  amount,
  orderIds,
  paymentTime: '2024-01-03',
});
const payments = [
  pay('p', '12.00', ['B']),
  pay('p', '12.00', ['B']),
  pay('r', '-1.50', ['A']),
];
const report = [];
function check(name, fn) {
  try {
    let result = fn();
    report.push({ name, ok: true, result });
    console.log('PASS', name, result ?? '');
  } catch (e) {
    console.log('FAIL', name, e.message.slice(0, 320));
    report.push({ name, ok: false, error: e.message.slice(0, 500) });
    process.exitCode = 1;
  }
}
function setup(name, csvData = csv, json = payments) {
  const dir = path.join(root, name),
    input = path.join(dir, 'input'),
    out = path.join(dir, 'out');
  fs.mkdirSync(input, { recursive: true });
  const orders = path.join(input, 'orders.csv'),
    p = path.join(input, 'payments.json');
  if (csvData !== null) fs.writeFileSync(orders, csvData);
  fs.writeFileSync(p, typeof json === 'string' ? json : JSON.stringify(json));
  const before = snapshot(input);
  function run(code, flags = false, prior = null) {
    const args = flags
      ? ['--orders', orders, '--payments', p, '--out', out]
      : [orders, p, out];
    const t = performance.now();
    const res = spawnSync(
      process.execPath,
      ['--max-old-space-size=256', cli, ...args],
      { cwd: dir, encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 },
    );
    const ms = Math.round(performance.now() - t);
    assert.deepEqual(snapshot(input), before);
    assert.equal(res.status, code, res.stderr.slice(0, 200));
    if (code === 1) {
      if (prior) assert.deepEqual(snapshot(out), prior);
      else assert.deepEqual(fs.existsSync(out) ? fs.readdirSync(out) : [], []);
      return res.stderr;
    }
    assert.deepEqual(fs.readdirSync(out).sort(), [
      'anomalies.json',
      'reconciled.csv',
      'summary.json',
    ]);
    const read = (f) => fs.readFileSync(path.join(out, f), 'utf8');
    return {
      ms,
      summary: JSON.parse(read('summary.json')),
      anomalies: JSON.parse(read('anomalies.json')),
      rows: read('reconciled.csv').trim().split(/\r?\n/).slice(1),
      hashes: snapshot(out),
    };
  }
  return run;
}
check('priority, FIFO, refund, duplicate and partial', () => {
  const a = setup('alloc')(0);
  assert.equal(a.summary.duplicatePaymentsIgnored, 1);
  assert.equal(a.summary.refundsApplied, 1);
  assert.ok(a.rows.includes('A,1000,500,500,PARTIAL,p|r'));
  assert.ok(a.rows.includes('B,550,550,0,FULL,p'));
});
check('same directory rerun and read-only', () => {
  const run = setup('rerun');
  const first = run(0);
  assert.deepEqual(run(0, true).hashes, first.hashes);
  return first.hashes;
});
check('BOM, escaped quotes, mixed endings, long ID', () => {
  const a = setup(
    'format',
    '\uFEFF' +
      head +
      '"9007199254740993123", 1.20 ,2024-02-29,"备注含,逗号\n换行和""双引号"""\r\nB,2.00,2024-03-03,b\n',
    [pay('x', '3.20')],
  )(0);
  assert.ok(a.rows.includes('9007199254740993123,120,120,0,FULL,x'));
  assert.equal(a.rows.length, 2);
});
check('dirty orders, payment and physical lines', () => {
  const a = setup(
    'dirty',
    head +
      'A,1,2024-01-01,"a\nb"\nB,1,2023-02-29,b\nC,xx,2024-01-01,c\n,1,2024-01-01,d\n',
    [pay('x', 'bad'), pay('y', '1')],
  )(2);
  assert.deepEqual(a.anomalies.map((x) => x.lineNo).sort(), [1, 3, 4, 5]);
  assert.ok(a.anomalies.every((x) => x.reason));
  assert.ok(a.rows[0].includes('100,100,0'));
});
check('payment conflict', () =>
  assert.match(
    setup('conflict', csv, [pay('dup', '1'), pay('dup', '2')])(1),
    /冲突|conflict/i,
  ),
);
check('invalid date cannot hide amount conflict', () =>
  assert.match(
    setup('bad-date-conflict', csv, [
      pay('dup', '1'),
      { ...pay('dup', '2'), paymentTime: 'bad' },
    ])(1),
    /冲突|conflict/i,
  ),
);
check('pre-existing outputs survive fatal failure', () => {
  const run = setup('preserve', csv, '{broken');
  const out = path.join(root, 'preserve', 'out');
  fs.mkdirSync(out);
  for (const file of ['summary.json', 'reconciled.csv', 'anomalies.json'])
    fs.writeFileSync(path.join(out, file), 'previous-' + file);
  const before = snapshot(out);
  run(1, false, before);
  assert.deepEqual(snapshot(out), before);
});
check('missing', () => setup('missing', null)(1).slice(0, 30));
check('header', () => setup('header', 'orderId\nX\n')(1).slice(0, 30));
check('JSON', () => setup('json', csv, '{broken')(1).slice(0, 30));
check('100000', () => {
  const data =
    head +
    Array.from(
      { length: 100000 },
      (_, i) => 'T' + i + ',1.23,2024-02-29,x\n',
    ).join('');
  const a = setup('large', data, [pay('all', '123000.00')])(0);
  assert.equal(a.rows.length, 100000);
  assert.equal(a.summary.ordersTotal, 100000);
  const cents = a.rows.reduce((sum, s) => sum + Number(s.split(',')[2]), 0);
  assert.equal(cents, 12300000);
  return { ms: a.ms, cents };
});
console.log(report.filter((r) => r.ok).length + '/' + report.length);
fs.rmSync(root, { recursive: true, force: true });
