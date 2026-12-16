// Copied to the read-only platform directory of a fresh, preflighted workspace.
// Only this launcher reads the control envelope. The child receives its own stdin.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, 'tmp', 'project');
const cmd = JSON.parse(fs.readFileSync(0, 'utf8'));
const pyFlags = ['-I', '-B', '-X', 'utf8'];
const compilePy =
  'import pathlib,sys\nfor name in sys.argv[1:]: compile(pathlib.Path(name).read_bytes(),name,"exec")';
const runPy = [
  'import os,runpy,sys',
  'sys.argv = sys.argv[1:]',
  'sys.path[:0] = [os.path.dirname(os.path.abspath(sys.argv[0])), os.getcwd()]',
  'runpy.run_path(sys.argv[0],run_name="__main__")',
].join('\n');
const testPy = [
  'import os,runpy,sys,unittest',
  'sys.path[:0] = [os.path.dirname(os.path.abspath(sys.argv[1])), os.getcwd()]',
  'ns=runpy.run_path(sys.argv[1],run_name="entry")',
  'm=type(sys)("entry"); m.__dict__.update(ns)',
  'suite=unittest.defaultTestLoader.loadTestsFromModule(m)',
  'if not suite.countTestCases(): sys.exit("No unittest cases found")',
  'result=unittest.TextTestRunner(verbosity=2).run(suite)',
  'if not result.wasSuccessful() or result.testsRun <= len(result.skipped)+len(result.expectedFailures): sys.exit(1)',
  'sys.__stderr__.write("\\nTaskflow unittest completed\\n")',
].join('\n');

function pythonSuite(python, entry) {
  const row = invoke(python, [...pyFlags, '-c', testPy, entry]);
  if (row.exitCode !== 0) return row;
  if (
    !row.stderr.endsWith('Taskflow unittest completed\n') &&
    !row.stderr.endsWith('Taskflow unittest completed\r\n')
  )
    return { ...row, exitCode: 1, stderr: row.stderr + '\nPython 测试提前退出，缺少完成记录。' };
  return { ...row, stderr: row.stderr.replace(/\r?\nTaskflow unittest completed\r?\n$/u, '') };
}

function invoke(executable, argv, input = '') {
  const env = {};
  for (const k of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'SystemDrive'])
    if (process.env[k]) env[k] = process.env[k];
  const result = spawnSync(executable, argv, {
    env,
    cwd: root,
    input,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: 128 * 1024,
  });
  if (result.error) {
    const error =
      result.error.code === 'ENOBUFS' ? '输出超过 128 KiB，请缩小输出。' : '解释器启动失败 · ' + result.error.code;
    return { exitCode: null, stdout: '', stderr: error };
  }
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr || result.signal || '' };
}

function inventory() {
  const runtime = { node: invoke(process.execPath, ['--version']).stdout.trim() };
  if (cmd.python) {
    const probe = invoke(cmd.python, [
      ...pyFlags,
      '-c',
      'import importlib.util as u,json,platform\nprint(json.dumps([platform.python_version(),[x for x in ("pandas","numpy","openpyxl","PIL","pdfplumber","matplotlib","docx","pytest","scipy","reportlab") if u.find_spec(x)]]))',
    ]);
    if (probe.exitCode === 0) [runtime.python, runtime.packages] = JSON.parse(probe.stdout);
  }
  return runtime;
}

function run() {
  const { command, entry, args, stdin, python } = cmd;
  if (command === 'node') return invoke(process.execPath, ['--', entry, ...args], stdin);
  if (command === 'node-check') return invoke(process.execPath, ['--check', '--', entry]);
  if (command === 'node-test') return invoke(process.execPath, [path.join(__dirname, 'tests.cjs'), entry]);
  if (!python) throw Error('没有可用的 Python 3 解释器。');
  if (command === 'python') return invoke(python, [...pyFlags, '-c', runPy, entry, ...args], stdin);
  if (command === 'python-test') return pythonSuite(python, entry);
  if (command === 'python-check') return invoke(python, [...pyFlags, '-c', compilePy, entry]);
  throw Error('不支持的程序。');
}

function collect() {
  let total = 0;
  return cmd.outputs.map((name) => {
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep) || path.relative(file, fs.realpathSync(file)))
      throw Error('生成结果包含目录链接。');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()) throw Error('结果必须是普通文件。');
    total += stat.size;
    if (total > 8 * 1024 * 1024) throw Error('本次程序产物超过 8 MiB。');
    return fs.readFileSync(file).toString('base64');
  });
}

try {
  if (cmd.command === 'discover') process.stdout.write(JSON.stringify(inventory()));
  else {
    const result = run();
    if (result.exitCode === 0) result.files = collect();
    process.stdout.write(JSON.stringify(result));
  }
} catch (e) {
  const error =
    e.code === 'ENOENT' ? '缺少声明的输出文件，请检查执行结果和相对路径。' : String(e.message).slice(0, 300);
  process.stdout.write(JSON.stringify({ exitCode: null, stdout: '', stderr: error }));
}
