import { hashJson } from '../workspace/library.mjs';
import { prefix, testAttachments } from './attachments.mjs';
import { addStep } from './ledger.mjs';
import { languageFor, runProgram } from './programs.mjs';

// The model does not choose the accepted edition, interpreter flags or pass criteria.
// Keep user-pinned cases apart from the model's optional, reproducible experiments.
function pinned(turn, files) {
  const tests = [];
  for (const spec of turn.required) {
    if (!files.has(spec.path)) continue;
    const path = '@/' + spec.path;
    const deps = [...files.keys()].filter((p) => p !== spec.path).map((p) => '@/' + p);
    for (const [index, sample] of (spec.cases ?? []).entries()) {
      tests.push({
        source: 'user',
        path,
        label: '指定用例 ' + (index + 1),
        action: {
          command: languageFor(path),
          path,
          paths: deps,
          args: sample.args,
          stdin: sample.stdin,
          expect: sample.stdout,
        },
      });
    }
    if (spec.test)
      tests.push({
        source: 'user',
        path,
        label: '原始测试 ' + spec.test,
        action: {
          command: languageFor(spec.test) + '-test',
          path: spec.test,
          paths: [path, ...deps],
        },
      });
  }
  return tests;
}
// Only the user can designate an attached suite. It sees the final package and its
// own original bytes. Other attachments and undeclared host folders stay outside.
function attachedSuites(turn, files) {
  const paths = [...files.keys()].map((name) => '@/' + name);
  return testAttachments(turn).map((path) => {
    if (!files.size) throw Error('已指定验收附件，请先生成交付文件。');
    return {
      source: 'user',
      path,
      label: '验收附件 ' + path.slice(prefix.length),
      action: { command: languageFor(path) + '-test', path, paths },
    };
  });
}

export function isTestProgram(name) {
  return languageFor(name) === 'node'
    ? /\.(test|spec)\.[cm]?[jt]s$/iu.test(name)
    : /(?:^|\/)test_[^/]+\.py$|_test\.py$/iu.test(name);
}

function automatic(files, deps) {
  const tests = [];
  for (const name of files.keys()) {
    const lang = languageFor(name);
    if (!lang) continue;
    const path = '@/' + name;
    tests.push({ source: 'platform', path, label: '语法检查', action: { command: lang + '-check', path } });
    if (isTestProgram(name))
      tests.push({
        source: 'platform',
        path,
        label: '交付测试',
        action: {
          command: lang + '-test',
          path,
          paths: [...deps.keys()].filter((p) => p !== name).map((p) => '@/' + p),
        },
      });
  }
  return tests;
}

// If a project test was actually run before editing, its inputs are already pinned.
// Retry that same suite on the new code, even when the agent forgets the green step.
// Do not discover or execute any additional source file, or swap out the test itself.
function originalSuites(store, files) {
  const suites = [];
  for (const row of store.runs ?? []) {
    if (row.phase !== 'tool' || row.temporary || !Number.isInteger(row.exitCode)) continue;
    if (!['node-test', 'python-test'].includes(row.command) || row.path.startsWith('@/')) continue;
    let replaced = false;
    const paths = row.inputs.slice(1).map(({ path }) => {
      const name = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (!languageFor(name) || !files.has(name)) return path;
      replaced = true;
      return '@/' + name;
    });
    if (replaced)
      suites.push({
        source: 'original',
        path: row.path,
        label: '原始测试 ' + row.path,
        action: { command: row.command, path: row.path, paths, outputs: [] },
      });
  }
  return suites;
}

function replays(store, files) {
  return (store.programChecks ?? []).flatMap((rule) => {
    const baseline = store.runs.find((row) => row.id === rule.source);
    if (!baseline || baseline.phase !== 'tool')
      throw Object.assign(Error('缺少原执行记录。'), { drift: true });
    // A later, manual revision of an output is no longer a direct product of this generator.
    if (rule.generationOnly && baseline.produced.some((f) => files.get(f.path)?.item.hash !== f.hash))
      return [];
    return {
      source: 'agent',
      path: rule.spec.path ?? '临时脚本',
      action: rule.spec,
      label: '复跑 ' + rule.spec.command,
    };
  });
}

function inheritedChecks(turn, files) {
  const adopted = new Set(turn.files.map((f) => f.origin).filter(Boolean));
  if (!adopted.size) return [];
  const inherited = [];
  for (const job of turn.workersLog) {
    if (job.status !== 'completed' || !job.files.length) continue;
    const drafts = new Map(job.files.map((f) => ['@/' + f.path, f.id]));
    const sources = new Set(job.files.map((f) => f.path));
    for (const check of [...originalSuites(job, sources), ...replays(job, files)]) {
      const names = [check.action.path, ...check.action.paths, ...check.action.outputs.map((p) => '@/' + p)];
      const selected = names.filter((name) => drafts.has(name));
      if (selected.length && selected.every((name) => adopted.has(drafts.get(name))))
        inherited.push({ ...check, label: '复验候选稿 · ' + check.action.command });
    }
  }
  return inherited;
}

function verifyProducts(files, result) {
  for (const { path, hash } of result.produced) {
    const last = files.get(path);
    if (!last || last.item.hash !== hash)
      throw Error('复跑得到的 ' + path + ' 与待交付版本不同。请按当前代码重新生成。');
  }
}

async function verifyCase(ctx, agent, test, files) {
  const { source, path, label, action } = test;
  const result = await runProgram(ctx, action, agent, 'gate');
  verifyProducts(files, result);
  const checks = [path.startsWith(prefix) && source === 'user' ? '验收测试通过' : label + '通过'];
  if (action.expect !== undefined) checks.push('标准输出相符');
  return {
    source,
    path,
    checks,
    runId: result.id,
    inputHash: result.inputHash,
    outputHash: result.outputHash,
  };
}

function caseKey({ command, path, paths = [], args = [], stdin = '', expect, script, outputs = [] }) {
  return hashJson([command, path, paths, args, stdin, expect, script, outputs]);
}

// Only automatic platform tests see published code. Authoring remains private.
async function integratedChecks(ctx, files) {
  if (!ctx.draft || ![...files.keys()].some(isTestProgram)) return { ctx, integrated: files };
  const sealed = await Promise.all(ctx.publishing ?? []);
  ctx.signal.throwIfAborted();
  const peers = sealed.filter((job) => job.status === 'completed' && job.contract?.publish && job.evidence);
  const sources = [...ctx.turn.files, ...peers.flatMap((job) => job.files)].filter(
    (f) => languageFor(f.path) && !isTestProgram(f.path),
  );
  return {
    ctx: { ...ctx, integratedSources: sources },
    integrated: ctx.ledger.latest([{ files: sources }, ctx.draft]),
  };
}

export async function checkPrograms(context, agent) {
  const store = context.draft ?? context.turn;
  const files = context.ledger.latest([store]);
  if (!context.turn.execute) return [];
  const { ctx, integrated } = await integratedChecks(context, files);
  const tests = [
    ...(ctx.draft ? [] : attachedSuites(ctx.turn, files)),
    ...pinned(ctx.turn, files),
    ...originalSuites(store, files),
    ...automatic(files, integrated),
    ...replays(store, files),
    ...(ctx.draft ? [] : inheritedChecks(ctx.turn, files)),
  ];
  if (!tests.length) return [];
  const row = addStep(ctx.turn, ctx.draft?.name ?? '独立核对', '复验程序', '准备检查最终版本', 'running');
  const tested = new Set(),
    proofs = [];
  try {
    for (const test of tests) {
      const key = caseKey(test.action);
      if (tested.has(key)) continue;
      row.detail = test.path + ' · ' + test.label;
      proofs.push(await verifyCase(ctx, agent, test, files));
      tested.add(key);
    }
    row.status = 'passed';
    row.detail = proofs.length + ' 项程序检查通过';
    return proofs;
  } catch (error) {
    row.status = ctx.signal.aborted ? 'interrupted' : 'failed';
    const message = ctx.redact(row.detail + ' · ' + error.message).slice(0, 620);
    row.detail = message;
    throw Object.assign(Error(message), {
      drift: error.drift,
      fatal: error.fatal || error.reconciliationRequired,
    });
  } finally {
    ctx.persist();
  }
}
