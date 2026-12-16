import path from 'node:path';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createWindowsSandbox } from '../../runtime/windows-sandbox.mjs';
import { within, digest } from '../workspace/library.mjs';

// The script only sees serialized data. The OS sandbox, not vm, is the security boundary.
// No selected directory, controller files, browser profile or provider credentials are mounted.
const runner = String.raw`
const {script, payload}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const vm=require('node:vm');
const context=vm.createContext(Object.assign(Object.create(null),{source:JSON.stringify(payload)}),
 {codeGeneration:{strings:false,wasm:false},microtaskMode:'afterEvaluate'});
try {
 const answer=vm.runInContext('JSON.stringify((function(data){"use strict";\n'+script+'\n})(JSON.parse(source)))',context,{timeout:5000});
 if(typeof answer!=='string')throw Error('脚本需要 return 一个结果');
 process.stdout.write(JSON.stringify({ok:true, value:JSON.parse(answer)}));
} catch(e) {
 process.stdout.write(JSON.stringify({ok:false, message:String(e&&e.message||e).slice(0,420)}));
}
`;

async function cleanup(root, workspace) {
  if (
    within(root, workspace) &&
    path.basename(workspace).startsWith('tf-compute-') &&
    !path.relative(workspace, await realpath(workspace))
  )
    await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
}
function validate(script, payload) {
  if (typeof script !== 'string' || !script.trim() || script.length > 45000)
    throw Error('请提供 JavaScript 函数体。');
  const input = JSON.stringify({ script, payload });
  if (Buffer.byteLength(input) > 24 * 1024 * 1024) throw Error('计算输入超过 24 MiB，请分批选取文件。');
  return input;
}
export async function runComputation({ script, payload, signal, sandbox = createWindowsSandbox() }) {
  const input = validate(script, payload);
  signal?.throwIfAborted();
  const root = await realpath(tmpdir());
  const workspace = await mkdtemp(path.join(root, 'tf-compute-'));
  let keep = false;
  try {
    const runnerFile = path.join(workspace, '.platform', 'runner.cjs');
    await mkdir(path.dirname(runnerFile));
    await writeFile(runnerFile, runner, { flag: 'wx' });
    await sandbox.preflight({ workspace, signal });
    signal?.throwIfAborted();
    const result = await sandbox.run({
      workspace,
      runnerFile,
      signal,
      input,
      timeoutMs: 12000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    keep = result.terminationConfirmed !== true;
    if (keep)
      throw Object.assign(Error('执行进程未确认停止，请先核对运行状态。'), { reconciliationRequired: true });
    signal?.throwIfAborted();
    if (result.stopReason || result.exitCode !== 0) throw Error('隔离计算失败或超时，未导入结果。');
    const output = JSON.parse(result.stdout);
    if (!output.ok) throw Error('脚本执行失败 · ' + output.message);
    return {
      value: output.value,
      codeHash: digest(script),
      inputHash: digest(input),
      outputHash: digest(result.stdout),
    };
  } catch (err) {
    if (err.reconciliationRequired) keep = true;
    throw err;
  } finally {
    if (!keep) await cleanup(root, workspace);
  }
}
