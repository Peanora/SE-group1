import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CliError, analyzeCsv, parseArguments, parseCsv } from '../src/cli.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('解析带逗号、转义引号和多行内容的 CSV', () => {
  assert.deepEqual(
    parseCsv('name,note\r\nAlice,"hello, world"\r\nBob,"say ""hi""\nand bye"\r\n'),
    [
      ['name', 'note'],
      ['Alice', 'hello, world'],
      ['Bob', 'say "hi"\nand bye'],
    ],
  );
});

test('返回概览并计算指定数字列统计信息', () => {
  assert.deepEqual(analyzeCsv('\uFEFFname,score\n甲,10\n乙,2.5\n丙,-3\n', 'score'), {
    rowCount: 3,
    columnCount: 2,
    columns: ['name', 'score'],
    statistics: {
      column: 'score',
      max: 10,
      min: -3,
      sum: 9.5,
      average: 9.5 / 3,
    },
  });
});

test('不存在的列、非数字值和空数据均返回明确错误', () => {
  assert.throws(() => analyzeCsv('a,b\n1,2\n', 'missing'), (error) => (
    error instanceof CliError && error.code === 'COLUMN_NOT_FOUND'
  ));
  assert.throws(() => analyzeCsv('a,b\n1,nope\n', 'b'), (error) => (
    error instanceof CliError && error.code === 'INVALID_NUMBER'
  ));
  assert.throws(() => analyzeCsv('a,b\n', 'b'), (error) => (
    error instanceof CliError && error.code === 'NO_DATA'
  ));
});

test('拒绝畸形 CSV 和行列数不一致', () => {
  assert.throws(() => parseCsv('a,"broken\n'), (error) => error.code === 'INVALID_CSV');
  assert.throws(() => analyzeCsv('a,b\n1\n'), (error) => error.code === 'COLUMN_COUNT_MISMATCH');
});

test('解析命令行参数', () => {
  assert.deepEqual(parseArguments(['data.csv', '--column', 'amount']), {
    help: false,
    filePath: 'data.csv',
    column: 'amount',
  });
  assert.deepEqual(parseArguments(['--help']), { help: true });
  assert.throws(() => parseArguments([]), (error) => error.code === 'MISSING_FILE');
});

test('CLI 输出确定性的 JSON 并使用正确退出码', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'csv-stats-'));
  const csvPath = path.join(directory, 'sample.csv');
  await writeFile(csvPath, 'item,amount\napple,4\npear,6\n', 'utf8');

  const success = spawnSync(process.execPath, ['src/cli.mjs', csvPath, '-c', 'amount'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(success.status, 0);
  assert.equal(success.stderr, '');
  assert.match(success.stdout, /"rowCount": 2/);
  assert.deepEqual(JSON.parse(success.stdout), {
    rowCount: 2,
    columnCount: 2,
    columns: ['item', 'amount'],
    statistics: { column: 'amount', max: 6, min: 4, sum: 10, average: 5 },
  });

  const failure = spawnSync(process.execPath, ['src/cli.mjs', csvPath, '-c', 'unknown'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /"code": "COLUMN_NOT_FOUND"/);
  assert.equal(JSON.parse(failure.stderr).error.code, 'COLUMN_NOT_FOUND');
});

test('CLI reads a UTF-8 BOM byte sequence and can query the first column', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'csv-stats-bom-'));
  const csvPath = path.join(directory, 'bom.csv');
  const csvBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('score,label\n4,apple\n6,pear\n', 'utf8'),
  ]);
  await writeFile(csvPath, csvBytes);

  const result = spawnSync(process.execPath, ['src/cli.mjs', csvPath, '--column', 'score'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    rowCount: 2,
    columnCount: 2,
    columns: ['score', 'label'],
    statistics: { column: 'score', max: 6, min: 4, sum: 10, average: 5 },
  });
});

test('CLI rejects an empty file with a structured EMPTY_CSV error', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'csv-stats-empty-'));
  const csvPath = path.join(directory, 'empty.csv');
  await writeFile(csvPath, '', 'utf8');

  const result = spawnSync(process.execPath, ['src/cli.mjs', csvPath], {
    cwd: projectRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).error.code, 'EMPTY_CSV');
});

test('CLI reports a header-only file and refuses statistics without data', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'csv-stats-header-'));
  const csvPath = path.join(directory, 'header-only.csv');
  await writeFile(csvPath, 'name,score\n', 'utf8');

  const overview = spawnSync(process.execPath, ['src/cli.mjs', csvPath], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(overview.status, 0);
  assert.equal(overview.stderr, '');
  assert.deepEqual(JSON.parse(overview.stdout), {
    rowCount: 0,
    columnCount: 2,
    columns: ['name', 'score'],
  });

  const statistics = spawnSync(process.execPath, ['src/cli.mjs', csvPath, '-c', 'score'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(statistics.status, 1);
  assert.equal(statistics.stdout, '');
  assert.equal(JSON.parse(statistics.stderr).error.code, 'NO_DATA');
});

test('CLI rejects an unclosed quoted field with a structured INVALID_CSV error', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'csv-stats-unclosed-'));
  const csvPath = path.join(directory, 'unclosed.csv');
  await writeFile(csvPath, 'name,note\nAlice,"unfinished\n', 'utf8');

  const result = spawnSync(process.execPath, ['src/cli.mjs', csvPath], {
    cwd: projectRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).error.code, 'INVALID_CSV');
});

test('--help 展示用法并成功退出', () => {
  const result = spawnSync(process.execPath, ['src/cli.mjs', '--help'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /用法:/);
  assert.match(result.stdout, /--column/);
  assert.equal(result.stderr, '');
});
