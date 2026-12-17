import { computeWorkerDelta, verifyWorkerWriteScope } from '../coder/parallel-layer.mjs';
import { openTree, storeTree, stageJobBase } from './stage-ledger.mjs';

// This object is owned by the single event consumer. Concurrent workers only
// receive detached file arrays. An intent can be settled twice after a crash,
// but it names one deterministic Git object and one compare-and-set ref.
export class StageIntegration {
  constructor(session) { this.session = session; }

  async settle() {
    const { state, io, signal } = this.session;
    const item = state.intent;
    if (!item) throw new Error('缺少阶段集成意图。');
    signal.throwIfAborted();
    const result = await io.commit({ ...item, signal, files: openTree(state, item.digest) });
    if (!result?.commit) throw new Error('集成未返回候选提交。');
    signal.throwIfAborted();
    const ref = { digest: item.digest, commit: result.commit, branch: item.branch, index: item.index, version: item.version };
    state.commits.push({ ...item, commit: result.commit });
    state.intent = null;
    return ref;
  }

  async commit(files, parents, branch, stage) {
    const { state, record, signal } = this.session;
    signal.throwIfAborted();
    const version = stage ? stage.id + (stage.revision ? '.' + stage.revision : '') : 'base';
    const intent = { digest: storeTree(state, files), parents: [...new Set(parents.filter(Boolean))],
      branch: 'codex/' + branch, index: stage?.index ?? -1, version };
    const prior = state.commits.find(c => c.branch === intent.branch);
    if (prior) {
      if (prior.digest !== intent.digest || prior.parents.join() !== intent.parents.join())
        throw new Error('同一集成编号已绑定其他源码或父版本。');
      return { digest: prior.digest, commit: prior.commit, branch: prior.branch, index: prior.index, version };
    }
    state.intent = intent;
    await record('commit_intent', '准备写入 ' + intent.branch, { stageIndex: intent.index, digest: intent.digest });
    return this.settle();
  }

  // Reconstitute the exact checked DAG in a fresh private repository. Never
  // trust an on-disk checkout left over after an interrupted operation.
  async restore() {
    const { state, io, signal } = this.session;
    for (const ref of state.commits) {
      const result = await io.commit({ ...ref, signal, files: openTree(state, ref.digest) });
      if (result.commit !== ref.commit) throw new Error('恢复的 Git 内容与原候选不符。');
    }
    if (state.intent) await this.settle();
    if (!state.initial) state.initial = await this.commit(openTree(state, state.initialDigest), [], 'base', null);
    for (const stage of state.stages) for (const row of [...stage.tasks, stage.repair].filter(Boolean)) {
      const pending = row.pendingCommit;
      if (!pending) continue;
      const saved = state.commits.find(c => c.branch === 'codex/task/' + pending.id);
      if (!saved || saved.digest !== pending.digest || saved.parents.length !== 1 || saved.parents[0] !== pending.base.commit)
        throw new Error('已完成的任务与未结算提交不一致，拒绝重复派单。');
      const { digest, commit, branch, index, version } = saved;
      row.branch = { digest, commit, branch, index, version, base: pending.base };
      row.status = row.blocker ? 'held' : 'ready';
      row.reason = '已按提交意图找回分支，等待试合并';
      delete row.pendingCommit;
    }
  }

  async saveBranch(stage, row, task, lease, result) {
    const { state, record } = this.session;
    const files = result.files;
    const delta = computeWorkerDelta(openTree(state, lease.base.digest), files);
    const scope = verifyWorkerWriteScope(task, delta);
    if (!scope.ok || delta.touchedPaths.some(p => !task.writePaths.includes(p)))
      throw new Error(scope.error || '分支含有越界写入。');
    row.touchedPaths = delta.touchedPaths;
    row.summary = String(result.summary ?? '').slice(0, 1200);
    row.pendingCommit = { id: lease.id, base: lease.base, digest: storeTree(state, files) };
    row.status = 'committing';
    const branch = await this.commit(files, [lease.base.commit], 'task/' + lease.id, stage);
    row.branch = { ...branch, base: lease.base };
    delete row.pendingCommit;
    row.status = 'ready';
    row.reason = '任务分支已保存，等待试合并';
    await record('branch_saved', row.title + ' 已保存独立分支', { taskId: row.id, commit: branch.commit, owner: row.owner });
  }

  async merge(stage, row, task) {
    const { state, record, signal } = this.session;
    const branch = row.branch;
    if (!branch || !stage.work) throw new Error('缺少分支或合并基线。');
    const base = stageJobBase(state, branch.base);
    const source = openTree(state, branch.digest);
    const target = stageJobBase(state, stage.work);
    const delta = computeWorkerDelta(base.files, source);
    const check = verifyWorkerWriteScope(task, delta);
    if (!check.ok) throw new Error(check.error);
    const incoming = new Map(source.map(f => [f.path, f.content]));
    const current = new Map(target.files.map(f => [f.path, f.content]));
    const old = new Map(base.files.map(f => [f.path, f.content]));
    const conflicts = [...new Set([...delta.touchedPaths, ...(task.reads ?? [])])].filter(path =>
      old.get(path) !== current.get(path) && (!delta.touchedPaths.includes(path) || incoming.get(path) !== current.get(path)));
    if (conflicts.length) {
      row.status = 'pending';
      row.reason = '基线有冲突，保留旧分支，交原负责人重新集成';
      row.note = row.reason + '。冲突文件 ' + conflicts.join('、') + '。必须基于新版本逐项重做，禁止覆盖他人改动。';
      row.draft = { digest: branch.digest, base: branch.base, summary: row.summary, at: new Date().toISOString() };
      row.conflicts = (row.conflicts ?? 0) + 1;
      if (row.conflicts > 1 && !this.session.policy.failFast) {
        row.status = 'held';
        row.reason = '相同任务重复冲突，等待补充交接说明';
      }
      await record('merge_conflict', row.note, { taskId: row.id, paths: conflicts, commit: branch.commit });
      if (this.session.policy.failFast) throw new Error(row.note);
      return false;
    }
    for (const path of delta.deleted) current.delete(path);
    for (const f of delta.addedOrModified) current.set(f.path, f.content);
    const files = [...current.entries()].map(([path, content]) => ({ path, content }));
    const branchName = 'integrate/' + stage.id + '-' + row.id + '-' + branch.branch.split('/').at(-1) + '-' + target.commit.slice(0, 10);
    const next = await this.commit(files, [target.commit, branch.commit], branchName, stage);
    signal.throwIfAborted();
    if (stage.work.commit !== target.commit || row.branch.commit !== branch.commit) throw new Error('试合并期间基线变化，已拒收旧结果。');
    stage.work = next;
    row.status = 'integrated';
    row.mergeOrder = state.sequence + 1;
    row.reason = '已试合并，等待本期快检和独立验收';
    row.integrated = next;
    await record('integrated', row.title + ' 已合入临时版本', { taskId: row.id, commit: next.commit, source: branch.commit, base: target.commit });
    return true;
  }

  async rebase(next, stable) {
    if (!next?.base || next.base.commit === stable.commit) return;
    const { record, taskFor } = this.session;
    const prior = next.base;
    const keep = next.tasks.filter(t => t.status === 'integrated').sort((a, b) => a.mergeOrder - b.mergeOrder);
    next.base = stable;
    next.work = stable;
    for (const row of keep) row.status = 'ready';
    await record('rebase', next.id + ' 接回修复后的基线，重新检查草稿', { from: prior.commit, to: stable.commit });
    for (const row of keep) {
      if (taskFor(row).dependsOn.some(id => keep.some(t => t.id === id && t.status !== 'integrated'))) continue;
      await this.merge(next, row, taskFor(row));
    }
  }
}
