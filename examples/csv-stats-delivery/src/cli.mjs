#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const HELP = `CSV 数据统计工具

用法:
  node src/cli.mjs <CSV文件> [--column <列名>]

选项:
  -c, --column <列名>  计算指定数字列的最大值、最小值、总和与平均值
  -h, --help           显示帮助信息

输出:
  成功结果以 JSON 输出到标准输出；错误以 JSON 输出到标准错误。
`;

export class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

/**
 * Parse RFC 4180-style CSV text, including escaped quotes and quoted newlines.
 * A UTF-8 BOM at the beginning of the file is ignored.
 */
export function parseCsv(input) {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  if (text.length === 0) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let afterQuote = false;

  const finishRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
    afterQuote = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (afterQuote) {
      if (character === ',') {
        row.push(field);
        field = '';
        afterQuote = false;
      } else if (character === '\n' || character === '\r') {
        finishRow();
        if (character === '\r' && text[index + 1] === '\n') index += 1;
      } else {
        throw new CliError('INVALID_CSV', `第 ${rows.length + 1} 行的结束引号后存在非法字符`);
      }
      continue;
    }

    if (character === '"') {
      if (field.length !== 0) {
        throw new CliError('INVALID_CSV', `第 ${rows.length + 1} 行包含位置非法的引号`);
      }
      inQuotes = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      finishRow();
      if (character === '\r' && text[index + 1] === '\n') index += 1;
    } else {
      field += character;
    }
  }

  if (inQuotes) {
    throw new CliError('INVALID_CSV', 'CSV 文件包含未闭合的引号字段');
  }

  // A record terminator does not create an additional empty record.
  if (row.length > 0 || field.length > 0 || afterQuote) finishRow();
  return rows;
}

export function analyzeCsv(text, columnName) {
  const rows = parseCsv(text);
  if (rows.length === 0) {
    throw new CliError('EMPTY_CSV', 'CSV 文件为空，缺少表头');
  }

  const columns = rows[0];
  if (columns.length === 1 && columns[0] === '') {
    throw new CliError('EMPTY_HEADER', 'CSV 表头不能为空');
  }
  if (columns.some((column) => column === '')) {
    throw new CliError('EMPTY_COLUMN_NAME', 'CSV 表头包含空列名');
  }

  const dataRows = rows.slice(1);
  dataRows.forEach((row, index) => {
    if (row.length !== columns.length) {
      throw new CliError(
        'COLUMN_COUNT_MISMATCH',
        `第 ${index + 2} 行有 ${row.length} 列，表头有 ${columns.length} 列`,
      );
    }
  });

  const result = {
    rowCount: dataRows.length,
    columnCount: columns.length,
    columns: [...columns],
  };

  if (columnName === undefined) return result;

  const columnIndex = columns.indexOf(columnName);
  if (columnIndex === -1) {
    throw new CliError('COLUMN_NOT_FOUND', `找不到列: ${columnName}`);
  }
  if (dataRows.length === 0) {
    throw new CliError('NO_DATA', `列 ${columnName} 没有可统计的数据行`);
  }

  const numbers = dataRows.map((row, index) => {
    const rawValue = row[columnIndex];
    if (rawValue.trim() === '') {
      throw new CliError('INVALID_NUMBER', `第 ${index + 2} 行的列 ${columnName} 不是有效数字`);
    }
    const value = Number(rawValue);
    if (!Number.isFinite(value)) {
      throw new CliError('INVALID_NUMBER', `第 ${index + 2} 行的列 ${columnName} 不是有效数字: ${rawValue}`);
    }
    return value;
  });

  const sum = numbers.reduce((total, value) => total + value, 0);
  result.statistics = {
    column: columnName,
    max: Math.max(...numbers),
    min: Math.min(...numbers),
    sum,
    average: sum / numbers.length,
  };
  return result;
}

export function parseArguments(args) {
  let filePath;
  let column;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    if (argument === '--column' || argument === '-c') {
      if (column !== undefined) throw new CliError('INVALID_ARGUMENT', '--column 只能指定一次');
      if (index + 1 >= args.length || args[index + 1].startsWith('-')) {
        throw new CliError('INVALID_ARGUMENT', '--column 需要列名');
      }
      column = args[index + 1];
      index += 1;
    } else if (argument.startsWith('-')) {
      throw new CliError('INVALID_ARGUMENT', `未知选项: ${argument}`);
    } else if (filePath === undefined) {
      filePath = argument;
    } else {
      throw new CliError('INVALID_ARGUMENT', `多余参数: ${argument}`);
    }
  }

  if (filePath === undefined) {
    throw new CliError('MISSING_FILE', '缺少 CSV 文件路径；使用 --help 查看用法');
  }
  return { help: false, filePath, column };
}

export async function main(args, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const loadFile = io.readFile ?? readFile;

  try {
    const options = parseArguments(args);
    if (options.help) {
      stdout.write(HELP);
      return 0;
    }

    let text;
    try {
      text = await loadFile(options.filePath, 'utf8');
    } catch (error) {
      throw new CliError('FILE_READ_ERROR', `无法读取文件 ${options.filePath}: ${error.message}`);
    }

    stdout.write(`${JSON.stringify(analyzeCsv(text, options.column), null, 2)}\n`);
    return 0;
  } catch (error) {
    const knownError = error instanceof CliError;
    const payload = {
      error: {
        code: knownError ? error.code : 'INTERNAL_ERROR',
        message: knownError ? error.message : '发生未预期的内部错误',
      },
    };
    stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 1;
  }
}

const isDirectExecution = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  process.exitCode = await main(process.argv.slice(2));
}
