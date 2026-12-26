import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

class FatalError extends Error {}

const HELP = [
  '账单清洗、核销与对账 CLI',
  '',
  '用法:',
  '  node src/cli.mjs --orders <orders.csv> --payments <payments.json> --out <dir>',
  '  node src/cli.mjs <orders.csv> <payments.json> <dir>',
  '  node src/cli.mjs --help',
  '',
  '参数:',
  '  --orders <csv>     订单 CSV 路径（必需）',
  '  --payments <json>  支付流水 JSON 路径（必需）',
  '  --out <dir>        输出目录（必需）',
  '  --help, -h         显示帮助并以退出码 0 结束',
  '',
  '输出文件:',
  '  summary.json       固定键序的汇总计数',
  '  reconciled.csv     逐订单核销结果',
  '  anomalies.json     异常明细（物理行号从表头之后的 1 开始计数）',
  '',
  '退出码:',
  '  0  全部成功',
  '  1  致命错误（参数、输入缺失、JSON/表头损坏、支付金额冲突等）',
  '  2  存在异常行/记录，但其余数据已完成核销',
  '',
  '金额说明:',
  '  amount 列为元（最多两位小数），amountCents 列为整数分；内部一律按整数分运算。',
  '',
  '输入文件只读，输出采用临时文件加原子重命名写入。',
  '',
].join('\n');

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseAmountToCents(
  value,
  { directCents = false, allowNegative = true } = {},
) {
  let s = String(value).trim();
  if (!s) return null;
  const digits = '(\\d+|\\d{1,3}(?:,\\d{3})+)';
  const re = new RegExp(
    directCents
      ? '^([+-]?)' + digits + '$'
      : '^([+-]?)' + digits + '(?:\\.(\\d{1,2}))?$',
  );
  const m = re.exec(s);
  if (!m) return null;
  if (!allowNegative && m[1] === '-') return null;
  const whole = Number(m[2].replace(/,/g, ''));
  if (!Number.isSafeInteger(whole)) return null;
  let cents;
  if (directCents) {
    cents = whole;
  } else {
    const frac = (m[3] || '').padEnd(2, '0');
    cents = whole * 100 + Number(frac);
  }
  if (!Number.isSafeInteger(cents)) return null;
  if (cents === 0) return 0;
  return m[1] === '-' ? -cents : cents;
}

export function parseDate(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      s,
    );
  const { y, mo, d, h, mi, se, ms } = dateParts(m);

  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59)
    return null;
  let ts = Date.UTC(y, mo - 1, d, h, mi, se, ms);
  const chk = new Date(ts);
  if (
    chk.getUTCFullYear() !== y ||
    chk.getUTCMonth() !== mo - 1 ||
    chk.getUTCDate() !== d
  )
    return null;
  return withZone(ts, m[8]);
}

export async function* readCsvRecords(filePath) {
  let fields = [];
  let field = '';
  let raw = '';
  let inQuotes = false;
  let quotePending = false;
  let skipLF = false;
  let physLine = 1;
  let recordStartLine = 1;
  let recordStarted = false;
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  let firstChunk = true;
  function consumeQuoted(ch) {
    if (skipLF) {
      skipLF = false;
      if (ch === '\n') {
        if (inQuotes) raw += ch;
        return true;
      }
    }
    if (quotePending) {
      quotePending = false;
      if (ch === '"') {
        field += '"';
        raw += ch;
        return true;
      }
      inQuotes = false;
    }
    if (inQuotes) {
      raw += ch;
      if (ch === '"') quotePending = true;
      else if (ch === '\r' || ch === '\n') {
        field += '\n';
        physLine++;
        if (ch === '\r') skipLF = true;
      } else field += ch;
      return true;
    }
    return false;
  }
  function consumeField(ch) {
    if (ch === '"' && field.trim() === '') {
      field = '';
      raw += ch;
      inQuotes = true;
      recordStarted = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
      raw += ch;
      recordStarted = true;
    } else if (ch === '\r' || ch === '\n') {
      const had =
        recordStarted ||
        fields.length > 0 ||
        field.length > 0 ||
        raw.length > 0;
      const rec = {
        fields: [...fields, field],
        raw,
        startLine: recordStartLine,
        endLine: physLine,
      };
      fields = [];
      field = '';
      raw = '';
      recordStarted = false;
      physLine++;
      recordStartLine = physLine;
      if (ch === '\r') skipLF = true;
      if (had) return rec;
    } else {
      field += ch;
      raw += ch;
      recordStarted = true;
    }
  }

  for await (let chunk of stream) {
    if (firstChunk) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      firstChunk = false;
    }
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (consumeQuoted(ch)) continue;
      const rec = consumeField(ch);
      if (rec) yield rec;
    }
  }
  if (
    recordStarted ||
    fields.length > 0 ||
    field.length > 0 ||
    raw.length > 0
  ) {
    yield {
      fields: [...fields, field],
      raw,
      startLine: recordStartLine,
      endLine: physLine,
      malformed: inQuotes && !quotePending,
    };
  }
}

function normHeader(s) {
  return s.replace(/[\s_-]/g, '').toLowerCase();
}

function truncateForReason(s, max = 80) {
  const t = String(s);
  return t.length > max ? t.slice(0, max) + '...' : t;
}

export async function processOrders(filePath) {
  const it = readCsvRecords(filePath)[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) throw new FatalError('订单 CSV 表头缺失: 文件为空');
  const headerRec = first.value;
  const { orderIdIdx, timeIdx, amountIdx, directCents } =
    orderColumns(headerRec);

  const orders = [];
  const anomalies = [];
  while (true) {
    const nx = await it.next();
    if (nx.done) break;
    const rec = nx.value;
    const lineNo = rec.startLine - headerRec.endLine;
    if (rec.malformed || rec.fields.length !== headerRec.fields.length) {
      anomalies.push({
        file: 'orders',
        lineNo,
        reasonCode: 'MISSING_REQUIRED_FIELD',
        reason: rec.malformed
          ? 'CSV 引号未闭合'
          : '列数与表头不一致: 期望 ' +
            headerRec.fields.length +
            ' 列，实际 ' +
            rec.fields.length +
            ' 列',
        raw: rec.raw,
      });
      continue;
    }
    const val = (i) =>
      i >= 0 && i < rec.fields.length ? rec.fields[i].trim() : '';
    const orderId = val(orderIdIdx);
    const amountStr = val(amountIdx);
    const timeStr = val(timeIdx);
    const missing = [];
    missingOrderFields(orderId, amountStr, timeStr, missing);
    if (missing.length > 0) {
      anomalies.push({
        file: 'orders',
        lineNo,
        reasonCode: 'MISSING_REQUIRED_FIELD',
        reason: '缺少必填字段: ' + missing.join(', '),
        raw: rec.raw,
      });
      continue;
    }
    const ts = parseDate(timeStr);
    const amountCents = parseAmountToCents(amountStr, {
      directCents,
      allowNegative: false,
    });
    if (ts === null || amountCents === null) {
      const reasons = [];
      if (ts === null) reasons.push('非法日期: ' + truncateForReason(timeStr));
      if (amountCents === null)
        reasons.push('无法解析金额: ' + truncateForReason(amountStr));
      anomalies.push({
        file: 'orders',
        lineNo,
        reasonCode: ts === null ? 'INVALID_DATE' : 'INVALID_AMOUNT',
        reason: reasons.join('; '),
        raw: rec.raw,
      });
      continue;
    }
    orders.push({
      orderId,
      amountCents,
      orderTimeTs: ts,
      lineNo,
      status: 'UNMATCHED',
      reconciledCents: 0,
      remainingCents: amountCents,
      paymentIds: [],
    });
  }
  return { orders, anomalies };
}

export async function loadPayments(filePath) {
  const list = await paymentList(filePath);

  const payments = [];
  const anomalies = [];
  const seen = new Map();
  const conflictAmounts = new Map();
  let paymentsTotal = 0;
  let duplicatePaymentsIgnored = 0;

  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    const lineNo = i + 1;
    const checked = checkPayment(rec, lineNo, anomalies, conflictAmounts);
    if (!checked) continue;
    const { paymentId, amountCents, ts } = checked;

    paymentsTotal++;
    if (seen.has(paymentId)) {
      duplicatePaymentsIgnored++;
      continue;
    }
    seen.set(paymentId, amountCents);
    let orderIds = [];
    if (Array.isArray(rec.orderIds)) {
      orderIds = rec.orderIds
        .map((x) => (x === undefined || x === null ? '' : String(x).trim()))
        .filter((x) => x !== '');
    }
    payments.push({
      paymentId,
      amountCents,
      paymentTimeTs: ts,
      orderIds,
      recordIndex: i + 1,
    });
  }
  return { payments, anomalies, paymentsTotal, duplicatePaymentsIgnored };
}

export function reconcileOrders(orders, payments) {
  const fifo = [...orders].sort(
    (a, b) => a.orderTimeTs - b.orderTimeTs || a.lineNo - b.lineNo,
  );
  const fifoIndex = new Map(fifo.map((o, i) => [o, i]));
  let nextPositive = 0;
  const byId = new Map();
  for (const o of orders) {
    if (!byId.has(o.orderId)) byId.set(o.orderId, o);
  }
  let paymentsApplied = 0;
  let refundsApplied = 0;

  for (const p of payments) {
    let remaining = p.amountCents;
    let appliedAny = false;
    const used = new Set();
    const addId = (o) => {
      if (
        o.paymentIds.length === 0 ||
        o.paymentIds[o.paymentIds.length - 1] !== p.paymentId
      ) {
        o.paymentIds.push(p.paymentId);
      }
    };
    const applyPositive = (o) => {
      if (o.remainingCents <= 0 || remaining <= 0) return;
      const take = Math.min(remaining, o.remainingCents);
      if (take <= 0) return;
      o.reconciledCents += take;
      o.remainingCents -= take;
      remaining -= take;
      addId(o);
      appliedAny = true;
    };
    const applyNegative = (o) => {
      const need = -remaining;
      if (need <= 0 || o.reconciledCents <= 0) return;
      const take = Math.min(need, o.reconciledCents);
      if (take <= 0) return;
      o.reconciledCents -= take;
      o.remainingCents += take;
      nextPositive = Math.min(nextPositive, fifoIndex.get(o));
      remaining += take;
      addId(o);
      appliedAny = true;
    };
    const apply = remaining > 0 ? applyPositive : applyNegative;

    for (const id of p.orderIds) {
      const o = byId.get(id);
      if (!o || used.has(o)) continue;
      used.add(o);
      apply(o);
      if (remaining === 0) break;
    }
    function distributeBalance() {
      if (remaining !== 0) {
        for (let i = remaining > 0 ? nextPositive : 0; i < fifo.length; i++) {
          const o = fifo[i];
          if (used.has(o)) continue;
          if (remaining > 0) {
            if (o.remainingCents <= 0) continue;
            used.add(o);
            applyPositive(o);
          } else {
            if (o.reconciledCents <= 0) continue;
            used.add(o);
            applyNegative(o);
          }
          if (remaining === 0) break;
        }
      }
    }
    distributeBalance();

    while (nextPositive < fifo.length && fifo[nextPositive].remainingCents <= 0)
      nextPositive++;
    if (appliedAny) {
      paymentsApplied++;
      if (p.amountCents < 0) refundsApplied++;
    }
  }

  setStatuses(orders);

  return { orders, paymentsApplied, refundsApplied };
}

function escapeCsv(value) {
  const s = String(value);
  if (
    s.includes(',') ||
    s.includes('"') ||
    s.includes('\n') ||
    s.includes('\r')
  ) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function compareAnomalies(a, b) {
  return (
    cmpStr(a.file, b.file) ||
    a.lineNo - b.lineNo ||
    cmpStr(a.reasonCode, b.reasonCode) ||
    cmpStr(a.raw, b.raw)
  );
}

async function writeReconciledCsv(handle, orders) {
  const sorted = [...orders].sort(
    (a, b) => cmpStr(a.orderId, b.orderId) || a.lineNo - b.lineNo,
  );
  let batch =
    'orderId,orderAmountCents,reconciledCents,remainingCents,status,paymentIds\n';
  for (const o of sorted) {
    batch +=
      [
        escapeCsv(o.orderId),
        o.amountCents,
        o.reconciledCents,
        o.remainingCents,
        o.status,
        escapeCsv(o.paymentIds.join('|')),
      ].join(',') + '\n';
    if (batch.length >= 65536) {
      await handle.writeFile(batch, 'utf8');
      batch = '';
    }
  }
  if (batch) await handle.writeFile(batch, 'utf8');
}

async function writeOutputs(outDir, summary, anomalies, orders) {
  await mkdir(outDir, { recursive: true });
  const files = [
    ['summary.json', JSON.stringify(summary, null, 2) + '\n'],
    ['reconciled.csv', null],
    ['anomalies.json', JSON.stringify(anomalies, null, 2) + '\n'],
  ];
  const staged = [];
  const backups = [];
  const published = [];
  try {
    for (const [name, data] of files) {
      const tmp = path.join(
        outDir,
        '.' +
          name +
          '.' +
          process.pid +
          '.' +
          Math.random().toString(36).slice(2) +
          '.tmp',
      );
      const fh = await open(tmp, 'wx');
      staged.push({ tmp, final: path.join(outDir, name) });
      try {
        if (data === null) await writeReconciledCsv(fh, orders);
        else await fh.writeFile(data, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
    for (const s of staged) {
      try {
        await stat(s.final);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      const backup = s.tmp + '.bak';
      await rename(s.final, backup);
      backups.push({ backup, final: s.final });
    }
    for (const s of staged) {
      await rename(s.tmp, s.final);
      published.push(s.final);
    }
    for (const b of backups) {
      try {
        await rm(b.backup, { force: true });
      } catch {
        /* 已发布全部结果，清理失败时保留备份。 */
      }
    }
    backups.length = 0;
  } catch (err) {
    for (const final of published) await rm(final, { force: true });
    for (const b of backups) await rename(b.backup, b.final);
    throw err;
  } finally {
    for (const s of staged) {
      try {
        await rm(s.tmp, { force: true });
      } catch {
        /* 保留原始写入异常。 */
      }
    }
  }
}

function parseArgs(argv) {
  const opts = { orders: null, payments: null, out: null, help: false };
  const map = {
    '--orders': 'orders',
    '--payments': 'payments',
    '--out': 'out',
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
      continue;
    }
    let key = a;
    let val = null;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      key = a.slice(0, eq);
      val = a.slice(eq + 1);
    }
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      if (!a.startsWith('-')) {
        positional.push(a);
        continue;
      }
      throw new FatalError('未知参数: ' + a);
    }
    if (val === null) {
      val = argv[++i];
      if (val === undefined) throw new FatalError('参数 ' + key + ' 缺少值');
    }
    opts[map[key]] = val;
  }
  if (positional.length > 3) throw new FatalError('位置参数过多');
  for (const [i, key] of ['orders', 'payments', 'out'].entries()) {
    if (positional[i]) {
      if (opts[key]) throw new FatalError('参数重复: ' + key);
      opts[key] = positional[i];
    }
  }
  return opts;
}

export async function main(argv) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(HELP);
      process.exitCode = 0;
      return 0;
    }
    const { outDir, ordersPath, paymentsPath } = resolveInputs(opts);

    const pay = await loadPayments(paymentsPath);
    const ord = await processOrders(ordersPath);
    const rec = reconcileOrders(ord.orders, pay.payments);
    const anomalies = [...ord.anomalies, ...pay.anomalies].sort(
      compareAnomalies,
    );
    let ordersReconciled = 0;
    let ordersPartial = 0;
    let ordersUnmatched = 0;
    for (const o of ord.orders) {
      if (o.status === 'FULL') ordersReconciled++;
      else if (o.status === 'PARTIAL') ordersPartial++;
      else ordersUnmatched++;
    }
    const summary = {
      ordersTotal: ord.orders.length,
      ordersReconciled,
      ordersPartial,
      ordersUnmatched,
      paymentsTotal: pay.paymentsTotal,
      paymentsApplied: rec.paymentsApplied,
      duplicatePaymentsIgnored: pay.duplicatePaymentsIgnored,
      refundsApplied: rec.refundsApplied,
      anomalyCount: anomalies.length,
    };
    await writeOutputs(outDir, summary, anomalies, rec.orders);
    const code = anomalies.length > 0 ? 2 : 0;
    const lines = [
      code === 0 ? 'SUCCESS' : 'ANOMALIES',
      'ordersTotal=' + summary.ordersTotal,
      'ordersReconciled=' + summary.ordersReconciled,
      'ordersPartial=' + summary.ordersPartial,
      'ordersUnmatched=' + summary.ordersUnmatched,
      'paymentsTotal=' + summary.paymentsTotal,
      'paymentsApplied=' + summary.paymentsApplied,
      'duplicatePaymentsIgnored=' + summary.duplicatePaymentsIgnored,
      'refundsApplied=' + summary.refundsApplied,
      'anomalyCount=' + summary.anomalyCount,
      'summary=' + path.join(outDir, 'summary.json'),
      'reconciled=' + path.join(outDir, 'reconciled.csv'),
      'anomalies=' + path.join(outDir, 'anomalies.json'),
    ];
    process.stdout.write(lines.join('\n') + '\n');
    if (code === 2) {
      process.stderr.write(
        'WARN: 发现 ' +
          anomalies.length +
          ' 条异常记录，详见 ' +
          path.join(outDir, 'anomalies.json') +
          '\n',
      );
    }
    process.exitCode = code;
    return code;
  } catch (err) {
    let msg;
    if (err instanceof FatalError) msg = err.message;
    else if (err && err.code === 'ENOENT')
      msg = '输入文件不存在: ' + (err.path || '');
    else msg = err && err.message ? err.message : String(err);
    process.stderr.write('FATAL: ' + msg + '\n');
    process.exitCode = 1;
    return 1;
  }
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main(process.argv.slice(2));
}

function resolveInputs(opts) {
  for (const k of ['orders', 'payments', 'out']) {
    if (!opts[k]) throw new FatalError('缺少必需参数 --' + k);
  }
  const outDir = path.resolve(opts.out);
  const ordersPath = path.resolve(opts.orders);
  const paymentsPath = path.resolve(opts.payments);
  if (
    outDir === path.dirname(ordersPath) ||
    outDir === path.dirname(paymentsPath)
  ) {
    throw new FatalError('输出目录不得与输入文件所在目录相同（输入目录只读）');
  }
  return { outDir, ordersPath, paymentsPath };
}
function setStatuses(orders) {
  for (const o of orders) {
    if (o.remainingCents === 0) o.status = 'FULL';
    else if (o.reconciledCents > 0) o.status = 'PARTIAL';
    else o.status = 'UNMATCHED';
  }
}
function paymentFields(rec) {
  let paymentId = '';
  if (typeof rec.paymentId === 'string') paymentId = rec.paymentId.trim();
  else if (typeof rec.paymentId === 'number' && Number.isFinite(rec.paymentId))
    paymentId = String(rec.paymentId).trim();
  const hasCents =
    Object.prototype.hasOwnProperty.call(rec, 'amountCents') &&
    rec.amountCents !== undefined &&
    rec.amountCents !== null;
  const amtRaw = hasCents ? rec.amountCents : rec.amount;
  const amtStr =
    amtRaw === undefined || amtRaw === null ? '' : String(amtRaw).trim();
  const timeStr =
    typeof rec.paymentTime === 'string'
      ? rec.paymentTime.trim()
      : rec.paymentTime === undefined || rec.paymentTime === null
        ? ''
        : String(rec.paymentTime).trim();
  return { paymentId, hasCents, amtStr, timeStr };
}
async function paymentList(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT')
      throw new FatalError('输入文件不存在: ' + filePath);
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let root;
  try {
    root = JSON.parse(text);
  } catch (err) {
    throw new FatalError('支付 JSON 顶层损坏: ' + err.message);
  }
  let list;
  if (Array.isArray(root)) list = root;
  else if (root && typeof root === 'object' && Array.isArray(root.payments))
    list = root.payments;
  else
    throw new FatalError('支付 JSON 顶层结构非法: 需要数组或 { payments: [] }');
  return list;
}
function checkPayment(rec, lineNo, anomalies, conflictAmounts) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    anomalies.push({
      file: 'payments',
      lineNo,
      reasonCode: 'MISSING_REQUIRED_FIELD',
      reason: '支付记录必须为对象',
      raw: JSON.stringify(rec),
    });
    return null;
  }
  const { paymentId, hasCents, amtStr, timeStr } = paymentFields(rec);

  const missing = [];
  if (!paymentId) missing.push('paymentId');
  if (!amtStr) missing.push('amount');
  if (!timeStr) missing.push('paymentTime');
  const amountCents = amtStr
    ? parseAmountToCents(amtStr, { directCents: hasCents, allowNegative: true })
    : null;
  checkConflict(paymentId, amountCents, conflictAmounts);
  if (missing.length > 0) {
    anomalies.push({
      file: 'payments',
      lineNo,
      reasonCode: 'MISSING_REQUIRED_FIELD',
      reason: '缺少必填字段: ' + missing.join(', '),
      raw: JSON.stringify(rec),
    });
    return null;
  }
  const ts = parseDate(timeStr);
  if (ts === null || amountCents === null) {
    const reasons = [];
    if (ts === null) reasons.push('非法日期: ' + truncateForReason(timeStr));
    if (amountCents === null)
      reasons.push('无法解析金额: ' + truncateForReason(amtStr));
    anomalies.push({
      file: 'payments',
      lineNo,
      reasonCode: ts === null ? 'INVALID_DATE' : 'INVALID_AMOUNT',
      reason: reasons.join('; '),
      raw: JSON.stringify(rec),
    });
    return null;
  }
  return { paymentId, amountCents, ts };
}
function orderColumns(headerRec) {
  const rawHeaders = headerRec.fields.map((x) => x.trim());
  const hs = rawHeaders.map(normHeader);
  const orderIdIdx = hs.indexOf('orderid');
  const timeIdx = hs.findIndex(
    (h) => h === 'ordertime' || h === 'time' || h === 'orderdate',
  );
  let amountIdx = hs.findIndex(
    (h) =>
      h === 'amountcents' || h === 'amountcent' || h === 'orderamountcents',
  );
  let directCents = amountIdx >= 0;
  if (amountIdx < 0)
    amountIdx = hs.findIndex((h) => h === 'amount' || h === 'orderamount');
  const missingHeaders = [];
  if (orderIdIdx < 0) missingHeaders.push('orderId');
  if (amountIdx < 0) missingHeaders.push('amount');
  if (timeIdx < 0) missingHeaders.push('orderTime');
  if (missingHeaders.length > 0) {
    throw new FatalError(
      '订单 CSV 表头缺失: 缺少列 ' + missingHeaders.join(', '),
    );
  }
  return { orderIdIdx, timeIdx, amountIdx, directCents };
}
function dateParts(m) {
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = m[4] === undefined ? 0 : Number(m[4]);
  const mi = m[5] === undefined ? 0 : Number(m[5]);
  const se = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number(m[7].padEnd(3, '0'));
  return { y, mo, d, h, mi, se, ms };
}
function withZone(ts, tz) {
  if (tz && tz !== 'Z') {
    const sign = tz[0] === '+' ? 1 : -1;
    const digits = tz.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2, 4));
    if (oh > 23 || om > 59) return null;
    ts -= sign * (oh * 60 + om) * 60000;
  }
  return ts;
}

function checkConflict(paymentId, amountCents, conflictAmounts) {
  if (paymentId && amountCents !== null) {
    if (
      conflictAmounts.has(paymentId) &&
      conflictAmounts.get(paymentId) !== amountCents
    ) {
      throw new FatalError(
        '支付金额冲突: paymentId=' +
          paymentId +
          ' 先前金额=' +
          conflictAmounts.get(paymentId) +
          ' 分，当前金额=' +
          amountCents +
          ' 分',
      );
    }
    conflictAmounts.set(paymentId, amountCents);
  }
}

function missingOrderFields(orderId, amountStr, timeStr, missing) {
  if (!orderId) missing.push('orderId');
  if (!amountStr) missing.push('amount');
  if (!timeStr) missing.push('orderTime');
}
