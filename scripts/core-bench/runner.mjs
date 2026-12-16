import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentDesk } from '../../lib/agentic/assistant/hub.mjs';
import { digest, hashJson } from '../../lib/agentic/workspace/library.mjs';
import { zipEntries } from '../../lib/agentic/workspace/office.mjs';
import { fixtureModel } from './models.mjs';

async function originals(root, problem) {
  const keys = Object.keys(problem.files);
  assert.deepEqual((await readdir(root)).sort(), keys.sort());
  for (const [name, body] of Object.entries(problem.files))
    assert.equal(await readFile(path.join(root, name), 'utf8'), body);
}

function details(turn) {
  return {
    runId: turn.id,
    status: turn.status,
    issue: turn.issue,
    calls: turn.calls,
    proof: turn.verification?.key,
    checks: turn.verification?.proofs,
    routes: turn.routes?.map(({ id, attempt, status, role, executor, after, contract, evidence }) => ({
      id,
      attempt,
      status,
      role,
      executor,
      after,
      contract,
      evidence,
    })),
    programs: [turn, ...turn.workersLog]
      .flatMap((s) => s.runs ?? [])
      .map(({ id, command, phase, status, exitCode, inputHash, outputHash }) => ({
        id,
        command,
        phase,
        status,
        exitCode,
        inputHash,
        outputHash,
      })),
    steps: turn.steps.map(({ tool, status, agent, title }) => ({ tool, status, agent, title })),
  };
}

async function assess(problem, dispatch, turn, out) {
  if (turn.status !== 'completed') throw Error(turn.issue || '任务未交付 · ' + turn.status);
  const zip = await dispatch('export', { id: turn.id });
  const bytes = Buffer.from(zip.content, 'base64');
  assert.equal(digest(bytes), zip.hash);
  const files = zipEntries(bytes, () => true);
  assert.deepEqual([...files.keys()].sort(), [...new Set(problem.required.map((r) => r.path))].sort());
  const proof = await problem.verify(files, turn);
  await writeFile(path.join(out, 'result.zip'), bytes, { flag: 'wx' });
  return { proof, zipHash: zip.hash };
}

// Uses the same estimates, claims, event loop, storage and export gate as the desktop.
export async function runProblem({
  problem,
  folder,
  mode = 'fixture',
  profile = 'chat',
  selection = {},
  redact,
  provider,
  limit = 6,
  onProgress,
}) {
  if (!['chat', 'locked'].includes(profile)) throw Error('评测模式无效。');
  const out = path.join(folder, problem.id);
  const root = path.join(out, 'inputs');
  await mkdir(out);
  await mkdir(root);
  for (const [name, body] of Object.entries(problem.files))
    await writeFile(path.join(root, name), body, { flag: 'wx' });
  const connection = mode === 'fixture' ? fixtureModel(problem) : provider;
  if (!connection) throw Error('未提供执行模型。');
  const desk = createAgentDesk({ base: path.join(out, 'state', 'assistant'), ...connection, redact });
  const options = {
    selection,
    limit,
    text: problem.goal,
    compute: true,
    execute: true,
    workers: !!problem.workers,
    contribute: !!problem.workers,
    required: profile === 'locked' ? problem.required : [],
  };
  const dispatch = (verb, params) => desk.dispatch(root, { projectId: problem.id, verb, ...params });
  const result = {
    id: problem.id,
    domain: problem.domain,
    mode,
    profile,
    task: problem.goal,
    input: hashJson(problem.files),
    ok: false,
    calls: [],
    started: new Date().toISOString(),
  };
  try {
    const grant = await dispatch('estimate', options);
    let turn = await dispatch('start', { ...options, grant: grant.id, confirmed: true });
    let before = '';
    while (turn.status === 'running') {
      await delay(160);
      turn = await dispatch('status', { id: turn.id });
      const stamp = [turn.steps.length, turn.calls.length, turn.steps.at(-1)?.status].join('/');
      if (stamp !== before) onProgress?.(turn);
      before = stamp;
    }
    Object.assign(result, details(turn));
    await originals(root, problem);
    const { proof, zipHash } = await assess(problem, dispatch, turn, out);
    Object.assign(result, { ok: true, assessment: proof, zipHash });
  } catch (e) {
    result.error = String(e.message).slice(0, 700);
  } finally {
    await desk.close();
    result.ended = new Date().toISOString();
    await writeFile(path.join(out, 'assessment.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
  }
  return result;
}
