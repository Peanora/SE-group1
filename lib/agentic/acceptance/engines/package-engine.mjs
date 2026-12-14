import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../../runtime/managed-process.mjs';
import { runCommandInDocker } from '../../../runtime/docker-runtime.mjs';

function failResult(name, message) {
  return {
    engine: 'package',
    ok: false,
    passed: 0,
    failed: 1,
    skipped: 0,
    notRun: 0,
    artifactName: null,
    cases: [{ name, passed: false, skipped: false, durationMs: 0 }],
    failures: [{ name, message }],
  };
}

async function verifyNodePackageNative({ workspace, consumerScript, timeoutMs, signal }) {
  const pkgPath = path.join(workspace, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return failResult('package-manifest', '缺少有效的 package.json，无法执行装包契约验收。');
  }
  if (!pkg?.name || !pkg?.version) {
    return failResult('package-manifest', 'package.json 必须声明合法的 name 与 version 字段。');
  }

  const consumerDir = await mkdtemp(path.join(os.tmpdir(), 'tf-pkg-consumer-'));
  try {
    const installedDir = path.join(consumerDir, 'node_modules', ...String(pkg.name).split('/'));
    await mkdir(path.dirname(installedDir), { recursive: true });
    await cp(workspace, installedDir, {
      recursive: true,
      filter: src => !/(?:^|[\\/])(?:\.git|\.platform|node_modules)(?:$|[\\/])/u.test(src),
    });
    await writeFile(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'taskflow-consumer-verify', private: true, type: 'module' }, null, 2),
      'utf8',
    );
    const verifyCode = consumerScript
      || `import * as mod from ${JSON.stringify(pkg.name)};\nif (!mod || Object.keys(mod).length === 0) throw new Error('Package exported no symbols');\nconsole.log('EXPORTS:' + Object.keys(mod).sort().join(','));\n`;
    const verifyFile = path.join(consumerDir, 'verify.mjs');
    await writeFile(verifyFile, verifyCode, 'utf8');

    const startedAt = Date.now();
    const res = await runProcess(process.execPath, [verifyFile], {
      cwd: consumerDir,
      env: minimalEnv({ PATH: process.env.PATH || '' }),
      timeoutMs,
      maxOutputBytes: 128 * 1024,
      signal,
    });
    const ok = res.exitCode === 0 && res.terminationConfirmed === true;
    const durationMs = Date.now() - startedAt;
    return {
      engine: 'package',
      ok,
      passed: ok ? 1 : 0,
      failed: ok ? 0 : 1,
      skipped: 0,
      notRun: 0,
      artifactName: `${pkg.name}@${pkg.version}`,
      cases: [{ name: `import ${pkg.name}`, passed: ok, skipped: false, durationMs }],
      failures: ok ? [] : [{ name: `import ${pkg.name}`, message: (res.stderr || res.stdout || `exit ${res.exitCode}`).trim().slice(0, 600) }],
    };
  } finally {
    await rm(consumerDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatPackageFailure(res) {
  return String(res.stderr || res.stdout || `exit ${res.exitCode}`).trim().slice(0, 600);
}

async function verifyPackageInDocker({ workspace, profile, consumerCommand, timeoutMs, signal, runCmd }) {
  const cmds = profile?.commands ?? {};
  const command = `${cmds.packageCmd || 'npm pack --json'} && ${consumerCommand || cmds.unitTest || 'true'}`;
  const startedAt = Date.now();
  const res = await runCommandInDocker({
    workspace,
    stack: profile.stack,
    command,
    networkEnabled: false,
    readOnlyRoot: false,
    writableWorkspace: true,
    timeoutMs,
    signal,
    runCmd,
  });
  const ok = res.ok;
  return {
    engine: 'package',
    ok,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    skipped: 0,
    notRun: 0,
    artifactName: profile?.stack?.id || 'package',
    cases: [{ name: 'docker package & contract check', passed: ok, skipped: false, durationMs: Date.now() - startedAt }],
    failures: ok ? [] : [{ name: 'docker package & contract check', message: formatPackageFailure(res) }],
  };
}

/**
 * Clean-room SDK / Library package verification engine.
 * Packs and installs the candidate into an isolated consumer directory and validates imports & public contracts.
 */
export async function runPackageVerificationEngine({
  workspace,
  profile,
  consumerScript = null,
  consumerCommand = null,
  timeoutMs = 30_000,
  signal,
  runCmd,
}) {
  if (profile?.effectiveRuntimeMode === 'docker') {
    return verifyPackageInDocker({ workspace, profile, consumerCommand, timeoutMs, signal, runCmd });
  }
  return verifyNodePackageNative({ workspace, consumerScript, timeoutMs, signal });
}
