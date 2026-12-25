import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseAmountToCents } from '../src/cli.mjs';

const exec = promisify(execFile);
const cli = path.resolve('src/cli.mjs');

async function fixture(fn) {
  const dir = await mkdtemp(path.resolve('tests/.cli-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

async function run(args) {
  try {
    const result = await exec(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return { code: 0, ...result };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test('整数分解析与合法账单核销、退款、去重及重复运行', async () => {
  assert.equal(parseAmountToCents('0.29'), 29);
  assert.equal(parseAmountToCents('1,000.29'), 100029);
  assert.equal(parseAmountToCents('1,2,3'), null);
  assert.equal(parseAmountToCents('1.234'), null);
  await fixture(async (dir) => {
    const orders = path.join(dir, 'orders.csv');
    const payments = path.join(dir, 'payments.json');
    const out = path.join(dir, 'out');
    const longId = '000900719925474099312345';
    const otherId = 'x,"y\nz';
    const csv = '\ufefforderId,amount,orderTime\r\n"' + longId + '",10.00,2024-01-01\n"x,""y\nz",5.00,2024-01-02\r\n';
    await writeFile(orders, csv);
    const items = [
      { paymentId: 'p1', amountCents: 800, paymentTime: '2024-01-03', orderIds: [otherId, longId] },
      { paymentId: 'p1', amountCents: 800, paymentTime: '2024-01-03', orderIds: [otherId, longId] },
      { paymentId: 'p2', amountCents: 500, paymentTime: '2024-01-03' },
      { paymentId: 'refund', amountCents: -200, paymentTime: '2024-01-04', orderIds: [otherId] }
    ];
    await writeFile(payments, JSON.stringify(items));
    const before = [await readFile(orders), await readFile(payments)];
    const first = await run(['--orders', orders, '--payments', payments, '--out', out]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^SUCCESS/m);
    const summary1 = await readFile(path.join(out, 'summary.json'));
    const reconciled1 = await readFile(path.join(out, 'reconciled.csv'));
    assert.deepEqual(JSON.parse(summary1), {
      ordersTotal: 2, ordersReconciled: 0, ordersPartial: 2, ordersUnmatched: 0,
      paymentsTotal: 4, paymentsApplied: 3, duplicatePaymentsIgnored: 1,
      refundsApplied: 1, anomalyCount: 0
    });
    assert.match(reconciled1.toString(), /000900719925474099312345,1000,800,200,PARTIAL,p1\|p2/);
    assert.match(reconciled1.toString(), /500,300,200,PARTIAL,p1\|refund/);
    const second = await run([orders, payments, out]);
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(await readFile(path.join(out, 'summary.json')), summary1);
    assert.deepEqual(await readFile(path.join(out, 'reconciled.csv')), reconciled1);
    assert.deepEqual(await readFile(orders), before[0]);
    assert.deepEqual(await readFile(payments), before[1]);
  });
});

test('跨行 CSV 记录之后的物理行号与脏支付保留', async () => {
  await fixture(async (dir) => {
    const orders = path.join(dir, 'orders.csv');
    const payments = path.join(dir, 'payments.json');
    const out = path.join(dir, 'out');
    await writeFile(orders, 'orderId,amount,orderTime\n"a\nb",1.00,2024-01-01\r\nmissing,,2024-01-01\ninvalid,1.00,2024-02-30\r\namount,xyz,2024-01-01\n');
    await writeFile(payments, JSON.stringify([
      { paymentId: 'p1', amount: '1.00', paymentTime: '2024-01-02', orderIds: ['a\nb'] },
      { paymentId: 'bad', amount: 'oops', paymentTime: '2024-01-02' }
    ]));
    const result = await run([orders, payments, out]);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stdout, /^ANOMALIES/m);
    const anomalies = JSON.parse(await readFile(path.join(out, 'anomalies.json')));
    assert.deepEqual(anomalies.map((a) => [a.file, a.lineNo, a.reasonCode]), [
      ['orders', 3, 'MISSING_REQUIRED_FIELD'],
      ['orders', 4, 'INVALID_DATE'],
      ['orders', 5, 'INVALID_AMOUNT'],
      ['payments', 2, 'INVALID_AMOUNT']
    ]);
    assert.equal(anomalies[0].raw, 'missing,,2024-01-01');
    assert.equal(JSON.parse(await readFile(path.join(out, 'summary.json'))).ordersReconciled, 1);
  });
});

test('致命输入不发布半截文件，已有完整结果保持原样', async () => {
  await fixture(async (dir) => {
    const orders = path.join(dir, 'orders.csv');
    const payments = path.join(dir, 'payments.json');
    const out = path.join(dir, 'out');
    await mkdir(out);
    await writeFile(path.join(out, 'summary.json'), 'previous');
    await writeFile(orders, 'orderId,amount,orderTime\na,1.00,2024-01-01\n');
    const cases = [
      { data: '{broken', error: /JSON 顶层损坏/ },
      { data: JSON.stringify([{ paymentId: 'p', amount: '1.00', paymentTime: '2024-01-01' }, { paymentId: 'p', amount: '2.00', paymentTime: '2024-01-01' }]), error: /支付金额冲突/ }
    ];
    for (const item of cases) {
      await writeFile(payments, item.data);
      const result = await run([orders, payments, out]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, item.error);
      assert.deepEqual(await readdir(out), ['summary.json']);
      assert.equal(await readFile(path.join(out, 'summary.json'), 'utf8'), 'previous');
    }
    await writeFile(payments, '[]');
    await writeFile(orders, 'wrong,amount,orderTime\na,1.00,2024-01-01\n');
    const missingHeader = await run([orders, payments, out]);
    assert.equal(missingHeader.code, 1);
    assert.match(missingHeader.stderr, /表头缺失/);
    const missingInput = await run([path.join(dir, 'missing.csv'), payments, out]);
    assert.equal(missingInput.code, 1);
    assert.match(missingInput.stderr, /输入文件不存在/);
    assert.deepEqual(await readdir(out), ['summary.json']);
  });
});

test('帮助和参数错误退出码', async () => {
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--orders/);
  const invalid = await run(['--unknown']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /^FATAL:/);
});

test('支付日期无效或缺失时仍检测同 ID 金额冲突', async () => {
  await fixture(async (dir) => {
    const orders = path.join(dir, 'orders.csv');
    const payments = path.join(dir, 'payments.json');
    const out = path.join(dir, 'out');
    await writeFile(orders, 'orderId,amount,orderTime\na,1.00,2024-01-01\n');
    await mkdir(out);
    await writeFile(path.join(out, 'summary.json'), 'previous');
    const valid = { paymentId: 'p', amountCents: 100, paymentTime: '2024-01-02' };
    const invalidDate = { paymentId: 'p', amountCents: 200, paymentTime: '2024-02-30' };
    const missingDate = { paymentId: 'p', amountCents: 200 };
    for (const records of [[valid, invalidDate], [valid, missingDate], [invalidDate, valid]]) {
      await writeFile(payments, JSON.stringify(records));
      const result = await run([orders, payments, out]);
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /支付金额冲突: paymentId=p/);
      assert.deepEqual(await readdir(out), ['summary.json']);
      assert.equal(await readFile(path.join(out, 'summary.json'), 'utf8'), 'previous');
    }

    await writeFile(payments, JSON.stringify([valid, { ...valid, paymentTime: '2024-02-30' }, valid]));
    const partial = await run([orders, payments, out]);
    assert.equal(partial.code, 2, partial.stderr);
    assert.deepEqual(JSON.parse(await readFile(path.join(out, 'anomalies.json'))).map((a) => [a.file, a.lineNo, a.reasonCode]), [
      ['payments', 2, 'INVALID_DATE']
    ]);
    const summary = JSON.parse(await readFile(path.join(out, 'summary.json')));
    assert.equal(summary.ordersReconciled, 1);
    assert.equal(summary.duplicatePaymentsIgnored, 1);
  });
});

test('十万行订单在受限堆内存下完成', async () => {
  await fixture(async (dir) => {
    const orders = path.join(dir, 'orders.csv');
    const payments = path.join(dir, 'payments.json');
    const out = path.join(dir, 'out');
    const rows = ['orderId,amountCents,orderTime'];
    for (let i = 0; i < 100000; i++) rows.push(`o${i},1,2024-01-01`);
    await writeFile(orders, rows.join('\n') + '\n');
    await writeFile(payments, JSON.stringify([{ paymentId: 'bulk', amountCents: 100000, paymentTime: '2024-01-02' }]));
    const result = await exec(process.execPath,
      ['--max-old-space-size=256', cli, orders, payments, out],
      { encoding: 'utf8', maxBuffer: 1024 * 1024 });
    assert.match(result.stdout, /^SUCCESS/m);
    const summary = JSON.parse(await readFile(path.join(out, 'summary.json')));
    assert.equal(summary.ordersReconciled, 100000);
    assert.equal(summary.anomalyCount, 0);
  });
});
