import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { includeSource, readGitSnapshot } from './git-snapshot.mjs';

// The model supplies data, never JavaScript or executable names. Compare expected
// values in the host, outside the process that imports the untrusted library.
const runner = String.raw`const path = require('node:path');
const { pathToFileURL } = require('node:url');
const rows = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const send = process.stdout.write.bind(process.stdout);
const stringify = JSON.stringify;
const own = Object.hasOwn;
(async () => {
  const results = [];
  for (const { file, name, args, preserveArguments } of rows) {
    const mod = await import(pathToFileURL(path.resolve(file)).href);
    const fn = own(mod, name) ? mod[name] : mod.default?.[name];
    if (typeof fn !== 'function') { results.push({ missing: true }); continue; }
    let row;
    try { row={ value: await fn(...args) }; }
    catch (e) { row={ error: String(e?.name || 'Error') }; }
    if (preserveArguments) row.argumentsAfter=args;
    results.push(row);
  }
  send(stringify(results));
})().catch(() => { process.exitCode = 1; });`;

async function runChecks({ files, cases, signal, sandbox }) {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'tf-qa-'));
  let preserve = false;
  try {
    for (const [name, value] of files) {
      signal?.throwIfAborted();
      const dest = path.join(workspace, name);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, value, { flag: 'wx', signal });
    }
    const runnerFile = path.join(workspace, '.platform', 'runner.cjs');
    await mkdir(path.dirname(runnerFile));
    await writeFile(runnerFile, runner, { flag: 'wx' });
    await sandbox.preflight({ workspace, signal });
    const input = JSON.stringify(cases.map(({ file, name, args, preserveArguments }) => ({ file, name, args, preserveArguments })));
    const result = await sandbox.run({ workspace, runnerFile, input, signal });
    preserve = result.terminationConfirmed !== true;
    signal?.throwIfAborted();
    if (preserve || result.exitCode !== 0 || result.stopReason || result.truncated) {
      throw Error('独立验收运行失败，无法确认模块行为。请检查隔离环境和模块依赖。');
    }
    const values = JSON.parse(result.stdout.trim());
    if (!Array.isArray(values) || values.length !== cases.length) throw Error('独立验收未返回全部结果。');
    return values;
  } finally {
    if (!preserve) await rm(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

export async function probeRevision({ repoPath, commit, cases, signal, sandbox = createWindowsSandbox() }) {
  const files = await readGitSnapshot({ repoPath, commit, signal, include: includeSource });
  const present = cases.filter(c => files.has(c.file));
  const values = present.length ? await runChecks({ files, cases: present, signal, sandbox }) : [];
  return cases.map(c => {
    if (!files.has(c.file)) return { passed: false, reason: 'missing_module' };
    const actual = values.shift();
    const expected = c.error ? { error: c.error } : { value: c.expected };
    if (c.preserveArguments) expected.argumentsAfter=c.args;
    const passed = isDeepStrictEqual(actual, expected);
    return { passed, reason: passed ? 'matched' : actual?.missing ? 'missing_export' : 'mismatch' };
  });
}
