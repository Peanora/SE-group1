import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { isolatedProgram, programCommands } from '../../runtime/isolated-program.mjs';
import { hashJson, digest } from '../workspace/library.mjs';
import { safePath, imageName } from './files.mjs';
import { now } from './ledger.mjs';
import { bytesFor, output } from './artifacts.mjs';

export const languageFor = (name) =>
  /\.py$/iu.test(name) ? 'python' : /\.(?:[cm]?js|[cm]?ts)$/iu.test(name) ? 'node' : undefined;
const toLocal = (path) => safePath(typeof path === 'string' ? path.replace(/^(?:@\/|attachment:)/u, '') : '');
const preview = (s, n = 1600) => (s.length > n ? s.slice(0, n / 2) + '\n…\n' + s.slice(-n / 2) : s);
const normalized = (s) => s.replace(/\r\n/gu, '\n').replace(/\n$/u, '');

export function argumentsFor(args = []) {
  if (
    !Array.isArray(args) ||
    args.length > 40 ||
    args.some((s) => typeof s !== 'string' || s.length > 2000 || s.includes('\0'))
  )
    throw Error('args 应为不超过 40 项的短字符串数组。');
  return args;
}
function pathsFor(paths, limit) {
  if (!Array.isArray(paths) || paths.length > limit) throw Error('副本文件数量超过限制。');
  const names = paths.map(toLocal).map((p) => p.toLowerCase());
  if (new Set(names).size !== paths.length) throw Error('执行副本中有重名文件。');
  return paths;
}
function validateEntry(path, script) {
  if ((path !== undefined) === (script !== undefined)) throw Error('请指定 path 或临时脚本 script，二选一。');
  if (script !== undefined && (typeof script !== 'string' || !script.trim() || script.length > 90000))
    throw Error('临时程序应为完整且不超过 90000 字的脚本。');
  if (path !== undefined) toLocal(path);
}

function instruction(a) {
  const { command, path, paths = [], script, stdin = '', args = [], outputs = [], expect } = a;
  if (!programCommands.includes(command)) throw Error('请从 discover 返回的受限程序清单中选择 command。');
  validateEntry(path, script);
  if (expect !== undefined && (typeof expect !== 'string' || expect.length > 16000))
    throw Error('预期标准输出应为短文本。');
  if (typeof stdin !== 'string' || Buffer.byteLength(stdin) > 256 * 1024) throw Error('标准输入最多 256 KiB。');
  pathsFor(paths, 127);
  pathsFor(outputs, 24).forEach(safePath);
  return { command, path, paths, script, stdin, args: argumentsFor(args), outputs, expect };
}

async function stage(ctx, spec) {
  const { command, path, paths, script } = spec;
  const entry = path ? toLocal(path) : 'taskflow_entry.' + (command.startsWith('python') ? 'py' : 'js');
  const files = new Map();
  const inputs = [];
  let size = 0;
  const insert = (ref, name, bytes) => {
    size += bytes.length;
    if (size > 32 * 1024 * 1024) throw Error('本次执行输入过大，请缩小到 32 MiB 以内。');
    files.set(name, bytes);
    inputs.push({ path: ref, hash: digest(bytes) });
  };
  pathsFor([path || entry, ...paths], 128);
  insert(path || entry, entry, path ? await bytesFor(ctx, path) : Buffer.from(script));
  for (const ref of paths) insert(ref, toLocal(ref), await bytesFor(ctx, ref));
  return { entry, files, inputs };
}

function imported(files) {
  return [...files].map(([name, bytes]) => {
    if (imageName(name)) return [name, bytes];
    if (!isUtf8(bytes) || bytes.includes(0) || /\.(?:docx|xlsx)$/iu.test(name))
      throw Error('程序仅可导入 UTF-8 文本与受支持图片。Word、Excel 请用 write 或 compute 生成。');
    return [name, bytes.toString('utf8')];
  });
}

// Stable across edits to a file, distinct for different inputs, scripts or expected values.
function caseId(spec) {
  return hashJson([
    spec.command,
    spec.path ?? digest(spec.script),
    spec.args,
    spec.stdin,
    spec.paths,
    spec.expect,
    spec.outputs,
  ]);
}

function reporting(ctx, agent, spec, staged, phase) {
  const store = ctx.draft ?? ctx.turn;
  const hash = staged.inputs[0].hash;
  if (spec.script && !ctx.turn.runSources?.[hash]) {
    const sources = (ctx.turn.runSources ??= {});
    if (Object.values(sources).reduce((n, v) => n + v.length, 0) + spec.script.length > 2000000)
      throw Error('本轮临时程序过多，请将程序保存为成果后复用。');
    sources[hash] = spec.script;
  }
  const row = {
    id: randomUUID(),
    agent: agent.name,
    command: spec.command,
    path: spec.path || '临时脚本',
    phase,
    temporary: !!spec.script,
    status: 'running',
    started: now(),
    inputs: staged.inputs,
    inputHash: hashJson([spec, staged.inputs]),
    caseId: caseId(spec),
    ...(spec.stdin ? { stdin: preview(ctx.redact(spec.stdin), 480) } : {}),
    ...(spec.args.length ? { args: preview(ctx.redact(JSON.stringify(spec.args)), 480) } : {}),
    ...(spec.expect !== undefined ? { expect: preview(ctx.redact(spec.expect), 480) } : {}),
    codeHash: staged.inputs[0].hash,
    outputs: spec.outputs,
    expected: spec.expect !== undefined,
  };
  (store.runs ??= []).push(row);
  ctx.persist();
  return row;
}

function record(ctx, row, response) {
  const { isolation, durationMs, exitCode, stdout, stderr, files } = response;
  const clean = (s) =>
    ctx.redact(s).replaceAll(/\S{0,340}tf-program-[a-z0-9]+[\\/]?\.platform[\\/]tmp[\\/]project[\\/]?/giu, './');
  const produced = [...files].map(([path, bytes]) => ({ path, hash: digest(bytes) }));
  Object.assign(row, {
    isolation,
    durationMs,
    exitCode,
    stdout: preview(clean(stdout), 3200),
    stderr: preview(clean(stderr)),
    produced,
    outputHash: hashJson([exitCode, stdout, stderr, produced]),
  });
}

function validateResult(spec, response, row) {
  if (row.exitCode !== 0) {
    const info = [row.stderr, row.stdout].filter(Boolean).join('\n');
    throw Error(spec.command + ' 运行失败（' + (row.exitCode ?? '未启动') + '）\n' + preview(info, 540));
  }
  if (spec.expect !== undefined && normalized(response.stdout) !== normalized(spec.expect))
    throw Error('标准输出不符。预期 ' + preview(spec.expect, 180) + '，实际 ' + preview(row.stdout, 230));
}

function saveReplay(ctx, spec, row) {
  const store = ctx.draft ?? ctx.turn;
  const refs = [spec.path, ...spec.paths].filter(Boolean);
  const current = new Set(store.files.map((f) => '@/' + f.path));
  const edition = refs.some((p) => current.has(p));
  if (!edition && (!spec.outputs.length || row.exitCode !== 0)) return;
  const key = row.caseId;
  const rules = (store.programChecks ??= []);
  const index = rules.findIndex((rule) => rule.key === key);
  if (index < 0 && rules.length >= 20) throw Error('本轮已登记 20 项执行检查，请合并测试。');
  const replay = { key, spec, source: row.id, generationOnly: !edition };
  if (index >= 0) rules[index] = replay;
  else rules.push(replay);
}

// A temporary diagnostic may itself be broken. A replacement can close a failed
// experiment only for the same inputs and arguments. Keep the failure in history,
// and never remove a passing check, a pinned assertion or a delivered entry point.
function completeExperiment(store, spec, row) {
  if (!spec.script || spec.expect !== undefined || spec.outputs.length || !store.programChecks) return;
  const signature = (action) => hashJson([action.command, action.paths, action.args, action.stdin]);
  const match = signature(spec);
  store.programChecks = store.programChecks.filter((rule) => {
    const old = rule.spec;
    if (!old.script || old.expect !== undefined || old.outputs.length || signature(old) !== match) return true;
    const failed = store.runs.find((r) => r.id === rule.source);
    if (failed?.status !== 'failed') return true;
    failed.supersededBy = row.id;
    return false;
  });
}
function checkPermissions(ctx, agent, phase, spec) {
  if (
    phase === 'tool' &&
    spec.outputs.length &&
    (ctx.turn.readOnly || (agent.depth && !ctx.draft?.outputs?.length))
  )
    throw Error('当前角色只能查看程序输出，不能导入文件。');
  if (phase === 'tool' && ctx.draft && spec.outputs.some((name) => !ctx.draft.outputs.includes(name)))
    throw Error('程序只能生成委派时声明的候选稿。');
}

export async function runProgram(ctx, a, agent, phase = 'tool') {
  if (!ctx.turn.execute) throw Error('本轮未允许在临时副本中运行程序。');
  const spec = instruction(a);
  checkPermissions(ctx, agent, phase, spec);
  const staged = await stage(ctx, spec);
  const row = reporting(ctx, agent, spec, staged, phase);
  try {
    const response = await isolatedProgram({ ...spec, ...staged, signal: ctx.signal, sandbox: ctx.sandbox });
    record(ctx, row, response);
    if (phase === 'tool') saveReplay(ctx, spec, row);
    validateResult(spec, response, row);
    const files = phase === 'tool' && response.files.size ? output(ctx, agent, imported(response.files)) : [];

    row.status = 'passed';
    if (phase === 'tool') completeExperiment(ctx.draft ?? ctx.turn, spec, row);
    return {
      command: row.command,
      path: row.path,
      exitCode: row.exitCode,
      stdout: row.stdout,
      stderr: row.stderr,
      files,
      durationMs: row.durationMs,
      isolation: row.isolation,
      inputHash: row.inputHash,
      outputHash: row.outputHash,
      ...(phase === 'gate' ? { id: row.id, produced: row.produced } : {}),
    };
  } catch (error) {
    row.status = ctx.signal.aborted ? 'interrupted' : 'failed';
    row.error = ctx.redact(error.message).slice(0, 650);
    throw error;
  } finally {
    row.ended = now();
    ctx.persist();
  }
}
