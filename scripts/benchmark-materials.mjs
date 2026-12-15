import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { readFile, writeFile, mkdtemp, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkspaceHub } from '../lib/agentic/workspace/hub.mjs';
import { digest, inventory, folderIdentity, within } from '../lib/agentic/workspace/library.mjs';
import { zipEntries } from '../lib/agentic/workspace/office.mjs';
import { createZip } from '../lib/core/zip.mjs';

const cases = () => {
  const ledger = [
    '名称,类别,日期,借阅册次,读书会场次,意见,内部电话',
    '晨光馆一月,晨光馆,2025-01-01,210,7,增加创意写作,88812345',
    '松林馆一月,松林馆,2025-01-01,175,3,周末延时,88812345',
    '临河馆一月,临河馆,2025-01-01,140,4,地方口述史,88812345',
    '晨光馆二月,晨光馆,2025-02-01,330,8,绘本导读,88812345',
    '松林馆二月,松林馆,2025-02-01,205,,临时闭馆,88812345',
    '临河馆二月,临河馆,2025-02-01,290,7,亲子共读,88812345',
    '晨光馆三月,晨光馆,2025-03-01,260,5,创意写作,88812345',
    '松林馆三月,松林馆,2025-03-01,240,4,周末延时,88812345',
    '临河馆三月,临河馆,2025-03-01,215,6,读书交流,88812345',
  ].join('\r\n');
  const memo = [
    '《末班车》',
    '2023 年 4 月。车站背后开了家面包房，候车的人总爱在亮着的窗口前停一停。',
    '车来了。刚出炉的面包跟着第一位乘客走上台阶。',
    '2024 年 1 月。车站向东迁了五十米，面包房多了一排长椅。',
  ];
  const xml =
    '<w:document><w:body><w:p><w:r><w:t>沿江夜行</w:t></w:r></w:p><w:p><w:r><w:t>江面升起一层雾。路灯照到桥下，光沿着水流向前走。</w:t></w:r></w:p></w:body></w:document>';
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const rollup = {
    id: 'library',
    name: '三间图书馆 · 模拟数据',
    request: '制作一份数据报告，按类别比较数量，点开后可以查看每个月的明细。',
    files: { 'borrow.csv': ledger },
    expect: {
      format: 'report',
      rows: 9,
      metric: ['借阅册次', 2065],
      groups: ['读书会场次', { 晨光馆: 20, 松林馆: 7, 临河馆: 17 }],
      excluded: '88812345',
    },
  };
  return [
    rollup,
    { ...rollup, id: 'library-sequential', options: { serial: true } },
    {
      id: 'notes',
      name: '夜车手记 · 虚构随笔',
      request: '把这些笔记做成能逐段阅读的文集。',
      files: {
        '01.txt': memo.join('\n'),
        '02.docx': createZip([{ name: 'word/document.xml', content: xml }]),
      },
      expect: { format: 'reader', rows: 6, quotes: 6 },
    },
    {
      id: 'traces',
      name: '旧信片段 · 虚构资料',
      request: '整理人物与原文线索，保留缺页的说明。',
      files: {
        'brief.txt': '为林南作《林间》。\n与林南书：“新雨。”',
        'README.md': '原稿见 omitted.doc。',
        'archive/final.csv': '记录,备注\n误用,ref-forbidden',
        'finished.html': 'ref-forbidden',
      },
      expect: {
        format: 'reader',
        rows: 2,
        term: '林南',
        issue: 'missing',
        excluded: 'ref-forbidden',
      },
    },
    {
      id: 'pictures',
      name: '单图收藏',
      request: '整理这个目录。',
      files: { '图.png': png },
      expect: { format: 'gallery', images: 1, rows: 0 },
    },
    {
      id: 'repeated-headers',
      name: '站点核对',
      request: '做一份统计。',
      files: {
        'events.json': JSON.stringify([
          { name: 'A', event_id: 'item01', date: '2025', amount: -1 },
          { name: 'B', event_id: 'item01', date: '2024', amount: 3 },
        ]),
      },
      expect: {
        format: 'report',
        rows: 2,
        metric: ['amount', 2],
        issue: 'year',
        noYears: true,
      },
    },
    {
      id: 'malformed',
      name: '错误分隔符',
      request: '请处理资料。',
      files: { 'bad.csv': 'name,category\n"lost,open' },
      expect: { blocked: true },
    },
  ];
};

function verifyTable(expect, view) {
  if (expect.metric) {
    const [name, total] = expect.metric;
    const found = view.tables.flatMap((t) => t.metrics).find((m) => m.name === name);
    assert.equal(found?.total, total, '数值列汇总不符 · ' + name);
  }
  if (expect.groups) {
    const [name, totals] = expect.groups;
    const groups = view.charts.find((g) => g.metric === name)?.items;
    assert.ok(groups, '未提供分组比较');
    assert.deepEqual(Object.fromEntries(groups.map((g) => [g.name, g.sum])), totals);
  }
  if (expect.noYears) assert.ok(view.records.every((r) => !r.year && r.uncertain));
}

function verifyContent(expect, view) {
  assert.equal(view.kind, expect.format);
  assert.equal(view.records.length, expect.rows);
  assert.equal(view.images.length, expect.images ?? 0);
  if (expect.quotes != null) assert.equal(view.stats.quotes, expect.quotes);
  if (expect.matched != null) assert.equal(view.stats.indexed, expect.matched);
  if (expect.years)
    assert.deepEqual(
      view.timeline.map((item) => item.year),
      expect.years,
    );
  if (expect.excluded) assert.ok(!JSON.stringify(view).includes(expect.excluded));
  if (expect.order)
    assert.deepEqual(
      view.records.map((r) => r.title),
      expect.order,
    );
  if (expect.issue) assert.ok(view.issues.some((i) => i.kind === expect.issue));
  if (expect.term) assert.ok(view.links.people.some((t) => t.value === expect.term && t.refs.length === 2));
  verifyTable(expect, view);
}

function verifyPictures(expect, view, entries) {
  if (!expect.pictureHashes) return;
  const records = Map.groupBy(view.records, (r) => r.title);
  const images = new Map(view.images.map((i) => [i.id, i]));
  for (const [title, hash] of Object.entries(expect.pictureHashes)) {
    const match = records.get(title);
    assert.equal(match?.length, 1, '配图预期需对应唯一的记录标题 · ' + title);
    const id = match[0].image;
    if (hash === null) {
      assert.equal(id, null, '不应配图 · ' + title);
      continue;
    }
    const file = entries.get(images.get(id)?.src);
    assert.ok(file, '离线包缺少预期配图 · ' + title);
    assert.equal(digest(file), hash, '配图与原件不符 · ' + title);
  }
}
async function waitFor(ctx, job) {
  const until = Date.now() + 130000;
  while (job.status === 'running' && Date.now() < until) {
    await delay(80);
    job = await ctx.send('status', { runId: job.id });
  }
  return job;
}

async function evidence(ctx, job, expect) {
  assert.equal(job.status, 'completed', JSON.stringify(job.events.slice(-2)));
  assert.ok(job.tasks.every((t) => t.status === 'completed' && !!t.evidence?.digest));
  const version = job.versions.at(-1);
  const zip = await ctx.send('export', {
    runId: job.id,
    version: version.version,
  });
  const archive = await readFile(zip);
  assert.equal(digest(archive), version.hash);
  const entries = zipEntries(archive, () => true, 392 * 1024 * 1024);
  const view = JSON.parse(entries.get('data/records.json'));
  const verified = JSON.parse(entries.get('核验.json'));
  assert.equal(view.source, job.source);
  assert.equal(verified.runId, job.id);
  assert.equal(verified.edition, version.editionHash);
  assert.equal(verified.checks.passed, true);
  assert.deepEqual(version.replay.widths, [1440, 390]);
  verifyContent(expect, view);
  verifyPictures(expect, view, entries);
  return {
    format: view.kind,
    rows: view.records.length,
    images: view.images.length,
    matched: view.stats.indexed,
    verifiedPictures: Object.keys(expect.pictureHashes ?? {}).length,
    recordHash: digest(entries.get('data/records.json')),
    zip,
    sha256: version.hash,
    checks: version.replay.interactions,
    engine: version.replay.engine,
  };
}
async function sourceFolder(place, spec) {
  if (spec.directory) return spec.directory;
  const folder = path.join(place, spec.name);
  await mkdir(folder, { recursive: true });
  for (const [file, value] of Object.entries(spec.files)) {
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await writeFile(path.join(folder, file), value, { flag: 'wx' });
  }
  return folder;
}
async function runCase(root, spec) {
  const place = path.join(root, spec.id);
  const folder = await sourceFolder(place, spec);
  const hub = createWorkspaceHub({ base: path.join(place, 'control') });
  const ctx = {
    send: (verb, fields) => hub.dispatch(folder, { verb, ...fields }),
  };
  const start = Date.now();
  const receipt = {
    id: spec.id,
    name: spec.name,
    passed: false,
    answerKey: spec.answerKey,
  };
  try {
    const snapshot = await ctx.send('scan');
    const job = await waitFor(
      ctx,
      await ctx.send('start', {
        request: spec.request,
        source: snapshot.digest,
        isolate: true,
        ...spec.options,
      }),
    );
    Object.assign(receipt, {
      runId: job.id,
      input: snapshot.digest,
      status: job.status,
      nodes: job.tasks.length,
      modelRequests: job.calls.length,
    });
    assert.equal(job.calls.length, 0);
    assert.equal((await inventory(folder)).digest, snapshot.digest);
    if (spec.expect.blocked) {
      assert.equal(job.status, 'failed');
      assert.equal(job.versions.length, 0);
      assert.ok(job.tasks.some((t) => t.status === 'failed' && t.error.includes('引号')));
      receipt.blocked = true;
    } else Object.assign(receipt, await evidence(ctx, job, spec.expect));
    receipt.passed = true;
  } catch (e) {
    receipt.error = String(e.message).slice(0, 650);
  } finally {
    await hub.close();
  }
  receipt.ms = Date.now() - start;
  console.log(receipt.passed ? 'PASS' : 'FAIL', receipt.id, receipt.runId || '', receipt.error || '');
  return receipt;
}
async function fingerprint() {
  const base = new URL('../lib/agentic/workspace/', import.meta.url);
  const files = (await readdir(base, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) => path.join(f.parentPath, f.name))
    .sort();
  files.push(new URL('../lib/agentic/workflow/router.mjs', import.meta.url));
  const hashes = await Promise.all(files.map(async (f) => digest(await readFile(f))));
  return digest(hashes.join('\n'));
}

// The controller receives the input directory and task request only. Expectations
// stay in the evaluator's scope and are checked on the exported ZIP.
async function externalCase(file, base) {
  const source = await realpath(file);
  const info = await stat(source);
  assert.ok(info.isFile() && info.size <= 1024 * 1024, '评测说明需为不超过 1 MiB 的 JSON 文件。');
  const bytes = await readFile(source);
  const spec = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  assert.ok(typeof spec.directory === 'string' && spec.directory.trim(), '请给出资料目录 directory。');
  const directory = path.resolve(path.dirname(source), spec.directory);
  await folderIdentity(directory);
  assert.ok(!within(directory, source), '请把评测说明放在被测资料目录之外。');
  assert.ok(!within(directory, base), '请在被测资料之外指定评测输出位置。');
  assert.ok(typeof spec.request === 'string' && spec.request.trim(), '请给出任务要求 request。');
  const { expect } = spec;
  assert.ok(['report', 'reader', 'gallery'].includes(expect?.format), '请指定 expect.format。');
  assert.ok(Number.isSafeInteger(expect.rows) && expect.rows >= 0, '请指定准确的 expect.rows。');
  const keys = [
    'format',
    'rows',
    'images',
    'quotes',
    'matched',
    'pictureHashes',
    'years',
    'metric',
    'groups',
    'order',
    'issue',
    'excluded',
    'noYears',
  ];
  assert.ok(
    Object.keys(expect).every((key) => keys.includes(key)),
    '评测说明存在未支持的预期字段。',
  );
  if (Object.hasOwn(expect, 'pictureHashes')) {
    const pairs = expect.pictureHashes;
    assert.ok(
      pairs &&
        typeof pairs === 'object' &&
        !Array.isArray(pairs) &&
        Object.keys(pairs).length &&
        Object.values(pairs).every(
          (hash) => hash === null || (typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash)),
        ),
      'pictureHashes 需按唯一记录标题指定原图的小写 SHA-256 或 null。',
    );
  }
  return {
    id: 'external',
    name: '独立资料',
    request: spec.request,
    directory,
    expect,
    answerKey: digest(bytes),
  };
}

async function suiteFor(args, base) {
  if (!args.length) return { kind: 'development', cases: cases() };
  if (args.length === 1 && args[0] === '--holdout')
    return {
      kind: 'held-out',
      cases: (await import('./materials-holdout.mjs')).heldOutCases(),
    };
  if (args.length === 2 && args[0] === '--case')
    return { kind: 'external', cases: [await externalCase(args[1], base)] };
  throw Error('用法为 npm run benchmark:materials，可另加 -- --holdout 或 -- --case <评测说明.json>。');
}

async function main() {
  const configured = path.resolve(process.env.TF_MATERIALS_BENCH_DIR || os.tmpdir());
  const base = await realpath(configured).catch(() => configured);
  const { kind, cases: suite } = await suiteFor(process.argv.slice(2), base);
  await mkdir(base, { recursive: true });
  if (kind === 'external' && within(suite[0].directory, await realpath(base)))
    throw Error('请在资料目录外运行评测。');
  const root = await mkdtemp(path.join(base, kind + '-'));
  const build = await fingerprint();
  const runs = [];
  console.log('Suite', root, 'build', build);
  for (const spec of suite) runs.push(await runCase(root, spec));
  const parity =
    kind !== 'development' ? null : Boolean(runs[0].recordHash && runs[0].recordHash === runs[1].recordHash);
  const passed = runs.filter((r) => r.passed).length;
  const stable = build === (await fingerprint());
  const report = {
    build,
    stable,
    held: kind === 'held-out',
    kind,
    passed,
    total: runs.length,
    parity,
    runs,
  };
  await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    passed + '/' + runs.length,
    'passed',
    parity == null ? '' : 'serial/parallel agree: ' + parity,
    'unchanged:',
    stable,
  );
  if (passed !== suite.length || parity === false || !stable) process.exitCode = 1;
}
await main();
