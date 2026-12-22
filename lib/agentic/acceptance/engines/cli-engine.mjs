import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../../runtime/managed-process.mjs';
import { runCommandInDocker } from '../../../runtime/docker-runtime.mjs';

function splitCommandTokens(raw) {
  return String(raw || '').trim().split(/\s+/u).filter(Boolean);
}

function escapeShellArg(arg) {
  return `'${String(arg).replace(/'/gu, `'\\''`)}'`;
}

async function stageSetupFiles(runDir, setupFiles = []) {
  for (const file of setupFiles) {
    if (!file?.path || typeof file.content !== 'string') continue;
    const rel = String(file.path).replace(/^\/+/u, '');
    const abs = path.resolve(runDir, rel);
    if (path.relative(runDir, abs).startsWith('..')) {
      throw new Error(`非法测试前置文件路径：${file.path}`);
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, file.content, 'utf8');
  }
}

function outside(root, target) {
  const relative = path.relative(root, target);
  return !relative || relative.startsWith('..') || path.isAbsolute(relative);
}

function fileAssertions(testCase) {
  const project = [...(testCase.expectedProjectFiles ?? [])];
  const runtime = [];
  for (const file of testCase.expectedFiles ?? []) {
    // Old case authors put repository documents in expectedFiles.
    const document = /^(?:\.[/\\])?(?:README(?:\.md)?|package\.json)$/iu.test(file.path);
    const namedOutput = (testCase.args ?? []).some(arg => String(arg).endsWith(file.path));
    if (document && file.scope !== 'runtime' && !namedOutput) project.push(file);
    else runtime.push(file);
  }
  return { project, runtime };
}

async function checkExpectedFiles(runDir, expectedFiles = [], project = false) {
  const errors = [];
  for (const expectFile of expectedFiles) {
    const abs = path.resolve(runDir, String(expectFile.path || ''));
    if (outside(runDir, abs)) {
      errors.push(`非法预期文件路径：${expectFile.path}`);
      continue;
    }
    let content;
    try {
      const resolved = await realpath(abs);
      if (outside(await realpath(runDir), resolved)) throw new Error('outside root');
      content = await readFile(resolved, 'utf8');
    } catch {
      errors.push(project ? `仓库文件缺失或不可读：${expectFile.path}` : `预期输出文件未生成：${expectFile.path}`);
      continue;
    }
    if (expectFile.exact !== undefined && content !== expectFile.exact) {
      errors.push(`文件 ${expectFile.path} 内容与精确预期不符。`);
    }
    for (const needle of expectFile.includes ?? []) {
      if (!content.includes(needle)) {
        errors.push(`文件 ${expectFile.path} 缺少预期片段：${needle}`);
      }
    }
  }
  return errors;
}

function collectMissingText(actual, needles, label, errors) {
  for (const needle of needles ?? []) {
    if (!actual.includes(needle)) errors.push(`${label} 缺少预期内容：${needle}`);
  }
}

function evaluateCaseOutput(testCase, res) {
  const errors = [];
  const expectedExit = Number.isInteger(testCase.expectedExitCode) ? testCase.expectedExitCode : 0;
  if (res.exitCode !== expectedExit) {
    errors.push(`退出码不符：期望 ${expectedExit}，实际 ${res.exitCode}`);
  }
  const stdout = String(res.stdout || '');
  const stderr = String(res.stderr || '');
  collectMissingText(stdout, testCase.stdoutIncludes, 'stdout', errors);
  collectMissingText(stderr, testCase.stderrIncludes, 'stderr', errors);
  for (const pattern of testCase.stdoutRegex ?? []) {
    if (!new RegExp(pattern, 'u').test(stdout)) errors.push(`stdout 未匹配正则：${pattern}`);
  }
  if (testCase.stderrEmpty && stderr.trim().length > 0) {
    errors.push(`预期 stderr 为空，实际输出：${stderr.trim().slice(0, 200)}`);
  }
  return errors;
}

async function executeCliCase({ workspace, runDir, profile, testCase, timeoutMs, signal, runCmd }) {
  const entry = profile?.commands?.cliEntry || 'node src/cli.mjs';
  const args = Array.isArray(testCase.args) ? testCase.args.map(String) : [];
  const stdin = typeof testCase.stdin === 'string' ? testCase.stdin : '';

  if (profile?.effectiveRuntimeMode === 'docker') {
    const fullCmd = `${entry} ${args.map(escapeShellArg).join(' ')}`.trim();
    return runCommandInDocker({
      workspace,
      stack: profile.stack,
      command: fullCmd,
      stdin,
      networkEnabled: false,
      readOnlyRoot: false,
      writableWorkspace: true,
      timeoutMs,
      signal,
      runCmd,
    });
  }

  const tokens = splitCommandTokens(entry);
  const bin = tokens[0] === 'node' ? process.execPath : tokens[0];
  const resolvedArgs = tokens.slice(1).map((tok, idx) => (idx === 0 && !path.isAbsolute(tok) ? path.resolve(workspace, tok) : tok));
  const startedAt = Date.now();
  const res = await runProcess(bin, [...resolvedArgs, ...args], {
    cwd: runDir,
    env: minimalEnv({ PATH: process.env.PATH || '' }),
    input: stdin || undefined,
    timeoutMs,
    maxOutputBytes: 256 * 1024,
    signal,
  });
  return {
    ok: res.exitCode === 0 && res.terminationConfirmed === true,
    exitCode: res.exitCode,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    durationMs: Date.now() - startedAt,
    terminationConfirmed: res.terminationConfirmed === true,
  };
}

async function runSingleCliCase({ workspace, profile, testCase, timeoutMs, signal, runCmd }) {
  const runDir = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-case-'));
  try {
    const { project, runtime } = fileAssertions(testCase);
    const projectErrors = await checkExpectedFiles(workspace, project, true);
    await stageSetupFiles(runDir, testCase.setupFiles);
    const execRes = await executeCliCase({ workspace, runDir, profile, testCase, timeoutMs, signal, runCmd });
    const allErrors = [...projectErrors, ...evaluateCaseOutput(testCase, execRes), ...(await checkExpectedFiles(runDir, runtime))];
    const casePassed = allErrors.length === 0 && execRes.terminationConfirmed !== false;
    return {
      casePassed,
      record: {
        id: testCase.id || null,
        name: testCase.name || 'cli-case',
        passed: casePassed,
        skipped: false,
        exitCode: execRes.exitCode,
        durationMs: execRes.durationMs,
      },
      failure: casePassed ? null : {
        id: testCase.id || null,
        name: testCase.name || 'cli-case',
        message: allErrors.join('；') || 'CLI 用例执行异常终止。',
        stdout: String(execRes.stdout || '').slice(0, 600),
        stderr: String(execRes.stderr || '').slice(0, 600),
      },
    };
  } finally {
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Independent black-box CLI / Worker-ETL verification engine.
 * Runs each case in an isolated temporary directory and asserts exit code, stdio, and file side effects.
 */
export async function runCliVerificationEngine({
  workspace,
  profile,
  cases = [],
  timeoutMs = 20_000,
  signal,
  runCmd,
}) {
  if (!Array.isArray(cases) || !cases.length) {
    return {
      engine: 'cli',
      ok: false,
      passed: 0,
      failed: 1,
      skipped: 0,
      notRun: 0,
      cases: [],
      failures: [{ name: 'cli-coverage', message: '未提供任何 CLI / 管道黑盒验收用例。' }],
    };
  }

  const results = [];
  const failures = [];
  let passed = 0;
  let failed = 0;

  for (const testCase of cases) {
    signal?.throwIfAborted();
    const outcome = await runSingleCliCase({ workspace, profile, testCase, timeoutMs, signal, runCmd });
    results.push(outcome.record);
    if (outcome.casePassed) passed += 1;
    else {
      failed += 1;
      failures.push(outcome.failure);
    }
  }

  return {
    engine: 'cli',
    ok: passed > 0 && failed === 0,
    passed,
    failed,
    skipped: 0,
    notRun: 0,
    cases: results,
    failures,
  };
}
