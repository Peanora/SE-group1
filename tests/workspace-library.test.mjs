import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createZip } from '../lib/core/zip.mjs';
import { inventory, readMaterial, detectImage } from '../lib/agentic/workspace/library.mjs';
import { parseCsv, parseWorkbook, readTable } from '../lib/agentic/workspace/tables.mjs';
import { joinMaterials, catalogImages, readDocuments } from '../lib/agentic/workspace/analysis.mjs';

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
  'base64',
);
async function sample(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-library-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function put(rel, bytes) {
    const file = path.join(dir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await put('inputs/README.md', '需要 raw_data/原始年表.doc 对照。');
  await put('inputs/001_夕照.jpg', pixel);
  await put(
    'inputs/scenes.csv',
    '标题,时间,图片路径,原文\n夕照,1936,C:\\old\\001_夕照.jpg,"真实,正文"\n山谷,1937,,无图片',
  );
  await put('archive/app/finished.csv', 'secret');
  await put('.env', 'secret');
  await put('index.html', '<script>unsafe()</script>');
  await put('inputs/invalid.png', 'not a picture');
  await put('inputs/pending.jpg.crdownload', 'partial');
  return { dir, put };
}

test('directory import confines inputs, detects stale reads and keeps sources unmodified', async (t) => {
  const { dir, put } = await sample(t);
  await put('hidden.txt', 'sensitive');
  await link(path.join(dir, 'hidden.txt'), path.join(dir, 'inputs', 'link.txt'));
  const snap = await inventory(dir);
  assert.equal(snap.entries.length, 4);
  assert.ok(snap.ignored.some((e) => e.reason.includes('归档')));
  assert.ok(!JSON.stringify(snap).includes('secret'));
  const csv = snap.entries.find((e) => e.kind === 'table');
  assert.equal((await inventory(dir)).digest, snap.digest);
  await assert.rejects(readMaterial(dir, { ...csv, path: '../escape.csv' }));
  await put(csv.path, 'new');
  await assert.rejects(readMaterial(dir, csv), /变化/);
  assert.notEqual((await inventory(dir)).digest, snap.digest);
});

test('source positions follow real lines through CSV newlines, JSONL blanks and JSON object indices', async (t) => {
  const { dir, put } = await sample(t);
  await put('events.jsonl', '\n{"title":"a"}\r\n \n{"title":"b"}\n');
  await put('array.json', '[{"title":"a"},{"title":"b"}]');
  await put('story.csv', 'title,notes\r\na,"多行\r\n文本"\r\nb,行尾');
  await put('nested.json', '[{"name":"a","extra":{"unflattened":true}}]');
  const scan = await inventory(dir);
  const rows = async (name) =>
    (
      await readTable(
        dir,
        scan.entries.find((e) => e.path === name),
      )
    )[0].rows.map((r) => r.number);
  assert.deepEqual(await rows('events.jsonl'), [2, 4]);
  assert.deepEqual(await rows('array.json'), [1, 2]);
  assert.deepEqual(await rows('story.csv'), [2, 4]);
  await assert.rejects(rows('nested.json'), /嵌套/);
});
test('evidence contrary to visual attribution takes precedence over duplicate positive flags and aliases', () => {
  const tables = [
    {
      name: '',
      fileId: 'f',
      path: 'index.csv',
      columns: ['名称', '图片', '原文', '别名', '列7', '核验意见', 'secret'],
      rows: [
        ['夏至', 'a.jpg', '关于夏至的介绍', '', '✅', '并不是赵明的作品，署名有误。', ''],
        ['月光', 'b.jpg', '', '', '✅', 'Misattributed to Joy.', ''],
        ['雨天', '', '', '雨后的码头', '❌', '', ''],
        ['秋分', 'd.jpg', '这是一个故事。', '', '✅', '拍摄于清晨', 'not by JOY'],
        ['旧时夏至', 'a.jpg', '', '', '✅', '', ''],
        ['春日', '', '题为《不是作品》的随笔', '春日别名', '', '', ''],
      ].map((cells, i) => ({ number: i + 2, cells })),
    },
  ];
  const items = ['夏至', '月光', '雨后的码头', '秋分', '春日别名'].map((title, i) => {
    const path = 'abcde'[i] + '.jpg',
      id = String(i);
    return { id, path, title, source: id, choices: [{ id, path, title }] };
  });
  const data = joinMaterials({ tables, images: { items, issues: [] } });
  assert.deepEqual(
    data.images.map((i) => i.id),
    ['3', '4'],
  );
  assert.deepEqual(
    data.records.map((r) => r.image),
    [null, null, null, '3', null, '4'],
  );
  assert.equal(data.records[0].notice.kind, 'attribution');
  assert.equal(data.records[1].notice.kind, 'attribution');
  assert.equal(data.records[2].notice.kind, 'pending');
  assert.equal(data.records[4].notice.kind, 'shared');
  assert.equal(data.records[5].match, '别名候选');
  assert.ok(data.issues.some((i) => i.kind === 'caution'));
  assert.equal(data.records[5].notice, undefined);
});

test('a picture column resolves relative paths inside the scan and never guesses between competing matches', () => {
  const items = ['north/front.png', 'south/front.png', 'tables/south/front.png', 'profile.png'].map((path, i) => {
    const id = String(i);
    const title = i === 3 ? 'profile' : 'front';
    return { id, path, title, source: id, choices: [{ id, path, title }] };
  });
  const data = joinMaterials({
    tables: [
      {
        name: '',
        path: 'tables/guide.csv',
        fileId: 't',
        columns: ['title', 'image'],
        rows: [
          'north/front.png',
          '..\\south\\Front.png',
          './south/front.png',
          'front.png',
          'profile.png',
          '../north/./front.png',
        ].map((file, n) => ({ number: n + 2, cells: ['profile', file] })),
      },
    ],
    images: { items, issues: [] },
  });
  assert.deepEqual(
    data.records.map((r) => r.image),
    ['0', '1', null, null, '3', '0'],
  );
  assert.equal(data.records[1].match, '相对路径');
  assert.equal(data.records[2].notice.kind, 'pending');
  assert.equal(data.records[3].notice.kind, 'pending');
  assert.equal(data.records[4].match, '文件名');
});

test('portable matching uses actual image bytes, postpones contradictions and reports missing manuscript', async (t) => {
  const { dir, put } = await sample(t);
  const scan = async () => {
    const snap = await inventory(dir);
    const tables = await readTable(
      dir,
      snap.entries.find((e) => e.kind === 'table'),
    );
    const images = await catalogImages(dir, snap.entries);
    const documents = await readDocuments(dir, snap.entries);
    return joinMaterials({ tables, documents, images });
  };
  const first = await scan();
  assert.equal(detectImage(pixel).ext, 'png');
  assert.equal(first.records[0].title, '夕照');
  assert.equal(first.records[0].year, 1936);
  assert.equal(first.records[0].image, first.images[0].id);
  assert.ok(first.issues.some((i) => i.kind === 'missing'));
  assert.ok(first.issues.some((i) => i.kind === 'corrupt'));
  await put('inputs/冲雪.png', pixel);
  const duplicate = await scan();
  assert.equal(duplicate.records[0].image, null);
  assert.ok(duplicate.issues.some((i) => i.kind === 'conflict' && i.paths.length === 2));
});

test('CSV handles quotes, multiline fields, BOM, CRLF and empty cells without evaluating formulas', () => {
  assert.deepEqual(parseCsv('\ufeffa,b,c\r\n1,"two,\r\n""3""",\r\nx,=3+4,z'), [
    ['a', 'b', 'c'],
    ['1', 'two,\r\n"3"', ''],
    ['x', '=3+4', 'z'],
  ]);
  assert.throws(() => parseCsv('a,"missing'), /引号/);
});

test('OOXML reads sparse shared and inline cells, multiple sheets and rejects corrupted input', () => {
  const sheet =
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>年份</t></is></c></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="C3"><v>1920</v></c></row></sheetData></worksheet>';
  const bytes = createZip([
    {
      name: 'xl/sharedStrings.xml',
      content: '<sst><si><t>标题</t></si><si><r><t>风</t></r><r><t>&amp;雪</t></r></si></sst>',
    },
    { name: 'xl/worksheets/sheet1.xml', content: sheet },
    { name: 'xl/worksheets/sheet2.xml', content: sheet },
  ]);
  const result = parseWorkbook(bytes);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0].rows, [
    ['标题', '', '年份'],
    ['风&雪', '', '1920'],
  ]);
  assert.deepEqual(result[0].numbers, [1, 3]);
  const bad = Buffer.from(bytes);
  bad[64] ^= 1;
  assert.throws(() => parseWorkbook(bad));
  assert.throws(() => parseWorkbook(Buffer.alloc(10)));
});
