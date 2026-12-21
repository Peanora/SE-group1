import { sameStageOwner, stageConflict, stageFailureType } from '../review/impact.mjs';
import { groundedAnswer, stageQuestionSources } from '../review/stage-question.mjs';
import { StageIntegration } from './stage-integration.mjs';
import { correctionSeed, recordCorrection, superviseInterruptedTask } from './stage-corrections.mjs';
import { blocksOverlap, dispatchActivity, dispatchOrder } from './stage-capacity.mjs';
import { expandedTasks } from './stage-amendments.mjs';
import {
  stageSuiteHash, openTree, stageJobBase, initialStageState, checkStageState, stageProjection,
  summarizeStageCheck, ensureStageCompletion,
} from './stage-ledger.mjs';
import {
  preserveStageDraft, stageRepairTask, handleStageDefect, assignStageDefect, holdStageConsumers, closeStageDefects, applyStageCommand,
  restoreRecallNotice,
} from './stage-recovery.mjs';

export { stageSourceHash, stageProjection } from './stage-ledger.mjs';

const now = () => new Date().toISOString();
const message = err => String(err?.message || err || '主管调度出现未知错误').slice(0, 2000);
const finalStatus = new Set(['passed', 'completed']);
const busy = row => Boolean(row.lease) || ['ready', 'integrated'].includes(row.status);
// While a recalled consumer is saving its draft, keep the repairer's next
// slot free without invalidating any of their unrelated completed branches.
const reservedForRepair = (parent, task) => parent?.status === 'repairing' && parent.repair?.status === 'pending'
  && sameStageOwner(parent.repair.owner, task.owner);

// All state mutations and all commit decisions have exactly one consumer.
// Model, runtime and Git adapters operate on detached snapshots. Completion
// order (not dispatch order) determines when an independent task can start.
class StageCoordinator {
  constructor({ plan, policy, io, initialFiles = [], resume = null, signal = null }) {
    this.plan = plan;
    this.policy = policy;
    this.io = io;
    this.initialFiles = initialFiles;
    this.state = resume ? structuredClone(resume) : initialStageState(plan, initialFiles);
    this.controller = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.active = new Map();
    this.inbox = [];
    this.wake = null;
    this.fatal = null;
    this.pauseReason = '';
    this.integration = new StageIntegration(this);
    this.signal.addEventListener('abort', () => this.notify({ kind: 'abort' }), { once: true });
  }

  record = async (type, text, detail = {}) => {
    const { state } = this;
    const sequence = ++state.sequence;
    const event = { sequence, id: state.sessionId + '-' + sequence, at: now(), type, text,
      scheduleRevision: state.scheduleRevision, ...detail };
    state.events.push(event);
    await this.io.save(structuredClone(state), stageProjection(state), event);
  };

  taskList = () => expandedTasks(this.plan, this.state.controls);

  taskFor = row => {
    const planned = this.taskList().find(t => t.id === row.id);
    const issue = this.state.issues.find(i => 'FIX-' + i.id === row.id);
    const task = planned || (issue && stageRepairTask(issue, this.state.stages[issue.stageIndex]));
    if (!task) throw new Error('任务不属于已确认计划 ' + row.id);
    return { ...task, owner: row.owner, priority: row.priority };
  };

  notify(item) {
    if (item.kind === 'control' || item.kind === 'abort') this.inbox.unshift(item);
    else this.inbox.push(item);
    this.wake?.();
  }

  stop(error) {
    if (this.fatal || this.signal.aborted) return;
    this.fatal = error instanceof Error ? error : new Error(message(error));
    this.controller.abort(this.fatal);
  }

  revoke(row, action, reason) {
    const flight = this.active.get(row.lease);
    if (!flight || flight.revoked) return;
    flight.revoked = action;
    flight.lease.revokedFor = action;
    row.status = 'pausing';
    row.reason = reason;
    flight.lease.status = 'revoking';
    flight.controller.abort(new Error(reason));
  }

  restoreStageChecks() {
    const { state } = this;
    for (const stage of state.stages) {
      if (['rejected', 'assessing'].includes(stage.status) && stage.problem) {
        const issue = state.issues.find(i => i.id === stage.problem);
        if (!issue) throw new Error('中断的缺陷交接缺少原始证据。');
        holdStageConsumers(this, stage, issue);
        issue.status = 'needs_review';
        stage.status = 'blocked';
        stage.reviewReason = '上次中断在缺陷交接中，请核对 ' + issue.id + ' 的影响后再继续。';
      }
      // An event can be durable between the last recheck and promotion. On
      // restore there is no live verifier to finish that transition. Replay
      // the saved suite against the same candidate, never promote by inference.
      if (stage.status === 'checking') stage.status = 'frozen';
      if (stage.status === 'testing') stage.status = 'checked';
    }
  }

  reconcileLeases() {
    const { state } = this;
    const unresolved = state.leases.filter(l => ['active', 'revoking'].includes(l.status));
    for (const lease of unresolved) {
      // The request ledger owns billing. An orphan is never treated as a
      // success and can only be retried through a deliberate resume action.
      lease.status = 'interrupted';
      lease.endedAt = now();
      const stage = state.stages[lease.stageIndex];
      const row = [...stage.tasks, stage.repair].find(r => r?.lease === lease.id);
      if (row) {
        row.lease = null;
        row.status = row.blocker || lease.revokedFor === 'hold' ? 'held' : 'pending';
        row.reason = '原执行中断，等待核对调用回执';
      }
      if (lease.kind === 'quick') stage.status = 'frozen';
      if (lease.kind === 'verify') stage.status = 'checked';
    }
    if (unresolved.length && !this.io.resumeAuthorized) {
      this.pauseReason = '发现未确认结束的派单，需核对在途调用和用量后明确恢复。';
      state.unreconciled = unresolved.map(l => l.id);
    }
    if (state.unreconciled?.length && !this.io.resumeAuthorized) this.pauseReason = '仍有中断请求待核对。';
    if (this.io.resumeAuthorized) state.unreconciled = [];
    return unresolved;
  }

  async restore() {
    const { state } = this;
    checkStageState(state, this.plan, this.initialFiles);
    if (state.status === 'stopped') throw new Error(state.firstError || '首错停止的运行不能自动重发。');
    await this.integration.restore();
    if (state.status === 'completed') return;
    this.restoreStageChecks();
    const unresolved = this.reconcileLeases();
    await restoreRecallNotice(this);
    state.generation++;
    state.status = 'running';
    state.pauseReason = '';
    await this.record('supervisor', '主管接管计划，版本 ' + state.planRevision.slice(0, 12), { generation: state.generation, interrupted: unresolved.map(l => l.id) });
    await this.receiveCommands();
  }

  async receiveCommands() {
    const items = await this.io.commands?.() ?? [];
    for (const command of items) {
      if (this.state.controls.some(r => r.id === command.id)) continue;
      try {
        await applyStageCommand(this, command);
      } catch (error) {
        // A stale control is observable, but it may not corrupt a new lease.
        if (this.state.controls.some(r => r.id === command.id)) throw error;
        this.state.controls.push({ id: command.id, kind: command.kind, error: message(error), at: now() });
        await this.record('instruction_rejected', message(error), { commandId: command.id });
      }
    }
  }

  createLease(stage, kind, row, base) {
    const { state } = this;
    const id = 'G' + state.generation + '-L' + (state.leases.length + 1);
    const lease = {
      id, sessionId: state.sessionId, planRevision: state.planRevision, scheduleRevision: state.scheduleRevision,
      generation: state.generation, kind, stageIndex: stage.index,
      revision: stage.revision, base: { ...base }, taskId: row?.id ?? null, attempt: row ? ++row.attempts : 1,
      owner: row?.owner ?? (kind === 'verify' ? '独立 QA' : ['triage', 'consult'].includes(kind) ? '主管' : '集成检查'), branch: row ? 'codex/task/' + id : null,
      status: 'active', startedAt: now(), endedAt: null,
    };
    state.leases.push(lease);
    if (row) {
      if (row.recovery?.status === 'pending') row.recovery.status = 'running';
      row.status = 'running';
      row.lease = id;
      row.reason = '在独立分支工作';
    } else if (kind !== 'consult') stage.status = kind === 'verify' ? 'testing' : kind === 'triage' ? 'assessing' : 'checking';
    return lease;
  }

  createFlight(stage, kind, row, preparation, consult, base) {
    const task = row && this.taskFor(row);
    const controller = new AbortController();
    const lease = this.createLease(stage, kind, row, base);
    if (preparation) {
      lease.preparation = true;
      row.preparation = { ...preparation, leaseId: lease.id };
      row.reason = '按已锁定约定起草，等待实际基线后再试合并';
      stage.status = 'preparing';
    }
    if (consult) {
      lease.taskId = consult.question.taskId;
      consult.question.consultation = lease.id;
    }
    const flight = { stage, task, lease, row, consult, controller, revoked: null, promise: null };
    this.active.set(lease.id, flight);
    return flight;
  }

  jobContext(flight, preparation) {
    const { stage, task, row, lease, consult } = flight;
    const { kind, base } = lease;
    const { state } = this;
    const issue = state.issues.find(i => i.id === stage.problem);
    if (issue && row === stage.repair && row) {
      issue.assignedTo = row.owner;
      issue.acceptedAt = now();
      issue.status = 'repairing';
    }
    const draft = row?.draft ? { ...row.draft, files: openTree(state, row.draft.digest), original: openTree(state, row.draft.base.digest) } : null;
    return structuredClone({
      stage: this.plan.stages[stage.index], base: stageJobBase(state, base), task, lease,
      ...(kind === 'triage' ? { participants: this.taskList() } : {}), ...consult,
      suite: stage.suite, note: row?.note, issue, draft, preparation, failFast: this.policy.failFast,
      seedFiles: correctionSeed(row, base, draft),
      correctionTurns: row?.recovery?.status === 'running' ? row.recovery.turnsSpent : 0,
      previousSuites: kind === 'verify' ? state.stages.slice(0, stage.index).map(s => s.suite) : [],
      ...(kind === 'verify' ? {
        previousFiles: stage.base ? openTree(state, stage.base.digest) : [],
        isFinalStage: stage.index === state.stages.length - 1,
      } : {}),
    });
  }

  async start(stage, kind, row = null, preparation = null, consult = null) {
    this.signal.throwIfAborted();
    const { state, io } = this;
    const base = consult ? stage.work ?? state.stable ?? state.initial : row ? (preparation?.base ?? stage.work) : stage.candidate;
    const flight = this.createFlight(stage, kind, row, preparation, consult, base);
    const { lease, controller } = flight;
    const signal = AbortSignal.any([controller.signal, this.signal]);
    const context = this.jobContext(flight, preparation);
    await this.record('dispatched', lease.owner + ' 接手 ' + (row?.title || base.version), {
      leaseId: lease.id, taskId: row?.id, stageIndex: stage.index, kind, base: base.commit, ...dispatchActivity(this.active),
    });
    this.signal.throwIfAborted();
    if (io.pauseRequested?.()) this.pauseActive();
    const reportFailure = error => {
      if (this.policy.failFast && !signal.aborted && !flight.revoked) this.stop(error);
    };
    const enqueue = (action, data) => {
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => this.notify({ kind: action, data, flight, resolve, reject }));
    };
    const job = {
      ...context, signal, reportFailure,
      saveDraft: data => enqueue('draft', data),
      requestCorrection: data => enqueue('correction', data),
      saveSuite: data => enqueue('suite', data),
    };
    flight.promise = (async () => {
      let result;
      try {
        signal.throwIfAborted();
        result = await io[kind](job);
        if (!result?.ok && !result?.question) reportFailure(new Error(result?.error || '任务执行失败。'));
      } catch (error) {
        reportFailure(error);
        const reason = message(error);
        const environment = !signal.aborted && (kind === 'quick' || kind === 'verify' && stage.suite)
          && stageFailureType({ error: reason }) === 'environment';
        result = environment
          ? { ok: false, error: reason, digest: base.digest, commit: base.commit,
            issue: { kind: 'environment' }, suite: stage.suite,
            checks: [{ name: '独立运行环境', passed: false, detail: reason }] }
          : { ok: false, error: reason, thrown: true, code: error?.code };
      }
      this.notify({ kind: 'result', flight, result });
      return result;
    })();
  }

  async partial(item) {
    const { flight: { lease, row, stage, task, revoked }, data, resolve, reject } = item;
    if (revoked || !this.active.has(lease.id) || lease.status !== 'active') return reject(new Error('工作已撤回。'));
    try {
      if (item.kind === 'correction') {
        await recordCorrection(this, item.flight, data);
      } else if (item.kind === 'draft') {
        preserveStageDraft(this.state, row, task, lease.base, data);
        await this.record('draft', row.title + ' 已保存进度', { taskId: row.id, leaseId: lease.id, digest: row.draft?.digest });
      } else {
        if (lease.kind !== 'verify' || stage.suite && stageSuiteHash(data) !== stage.suiteHash)
          throw new Error('拒绝替换已经锁定的阶段验收用例。');
        stage.suite = structuredClone(data);
        stage.suiteHash = stageSuiteHash(data);
        await this.record('suite_locked', '已锁定 ' + stage.id + ' 独立验收用例', { suiteHash: stage.suiteHash, commit: lease.base.commit });
      }
      resolve();
    } catch (error) {
      reject(error);
      throw error;
    }
  }

  stale(flight) {
    const { lease, stage, revoked } = flight;
    return revoked || lease.status !== 'active' || lease.generation !== this.state.generation
      || lease.planRevision !== this.state.planRevision || lease.revision !== stage.revision;
  }

  async completeConsultation(flight, result) {
    const { lease } = flight;
    const { question, sources, target } = flight.consult;
    if (this.stale(flight) || question.answer || target.status !== 'question' || target.blocker) {
      lease.status = 'revoked';
      await this.record('withdrawn', '已忽略超出时效的答复', { leaseId: lease.id, questionId: question.id });
      return;
    }
    lease.status = result.ok ? 'completed' : 'failed';
    if (result.thrown) throw new Error(message(result.error));
    const source = groundedAnswer(sources, result.selection);
    if (source) {
      question.answer = source.text;
      question.sourceId = source.sourceId;
      question.answeredBy = source.owner;
      question.answeredAt = now();
      target.note = [target.note, question.text, '引用原约定 ' + source.sourceId + ' ' + source.text].filter(Boolean).join('\n');
      target.status = 'pending';
      target.reason = '主管已引用约定答复，等待继续';
    } else target.reason = '缺少明确约定，等待用户答复';
    await this.record(source ? 'clarified' : 'needs_answer', target.reason,
      { leaseId: lease.id, questionId: question.id, taskId: target.id, sourceId: source?.sourceId });
  }

  async discardResult(flight, result) {
    const { lease, stage, row, task, revoked } = flight;
    const { state } = this;
    lease.status = 'revoked';
    if (!row && ['revision', 'pause'].includes(revoked)) {
      stage.status = lease.kind === 'quick' ? 'frozen' : lease.kind === 'verify' ? 'checked' : 'blocked';
      if (lease.kind === 'triage') {
        const issue = state.issues.find(i => i.id === stage.problem);
        if (issue) {
          holdStageConsumers(this, stage, issue);
          issue.status = 'needs_review';
        }
      }
    }
    if (row?.lease === lease.id) {
      preserveStageDraft(state, row, task, lease.base, result);
      row.lease = null;
      row.status = row.blocker || revoked === 'hold' ? 'held' : 'pending';
      row.reason = row.blocker ? '等待修复 ' + row.blocker : row.reason;
    }
    await this.record('withdrawn', lease.owner + ' 已停止旧派单，保留草稿', { leaseId: lease.id, taskId: row?.id, draft: row?.draft?.digest });
  }

  async completeWorker({ row, task, lease, stage }, result) {
    const { state } = this;
    row.lease = null;
    if (result.question) {
      const question = { id: 'Q' + (state.questions.length + 1), taskId: task.id, owner: task.owner,
        text: message(result.question), createdAt: now(), answer: null };
      state.questions.push(question);
      preserveStageDraft(state, row, task, lease.base, result);
      lease.status = 'question';
      row.status = 'question';
      row.reason = question.text;
      await this.record('question', question.text, { taskId: row.id, questionId: question.id });
      return;
    }
    if (result.thrown || !result.ok) {
      row.reason = message(result.error);
      preserveStageDraft(state, row, task, lease.base, result);
      if (!this.policy.failFast && !result.fatal && (result.rejectedReply || result.stall))
        return superviseInterruptedTask(this, stage, row, lease, result);
      if (!this.policy.failFast && !result.thrown && !result.fatal) {
        row.status = 'held';
        row.note = [row.note, '上次未完成 ' + row.reason].filter(Boolean).join('\n');
        await this.record('task_held', row.title + ' 已保留草稿，等待处理。' + row.reason,
          { taskId: row.id, leaseId: lease.id, draft: row.draft?.digest });
        return;
      }
      row.status = 'failed';
      throw new Error(message(result.error));
    }
    if (row.recovery) row.recovery.status = 'submitted';
    await this.integration.saveBranch(stage, row, task, lease, result);
  }

  async complete({ flight, result }) {
    const { lease, stage, row } = flight;
    if (!this.active.has(lease.id)) return;
    this.active.delete(lease.id);
    lease.endedAt = now();
    if (flight.consult) return this.completeConsultation(flight, result);
    if (this.stale(flight) || (row ? row.lease !== lease.id : stage.candidate?.commit !== lease.base.commit))
      return this.discardResult(flight, result);
    lease.status = result.ok ? 'completed' : 'failed';
    if (!result.ok) lease.error = message(result.error);
    if (row) lease.turns = Number.isSafeInteger(result.turns) && result.turns > 0 ? result.turns : 0;
    if (row) return this.completeWorker(flight, result);
    if (result.thrown) throw new Error(message(result.error));
    return this.completeCheck(stage, lease, result);
  }

  async completeCheck(stage, lease, result) {
    const { state } = this;
    if (result.digest !== lease.base.digest || (result.commit && result.commit !== lease.base.commit))
      throw new Error('检查回执与固定候选不一致。');
    if (lease.kind === 'triage') {
      const issue = state.issues.find(i => i.id === stage.problem);
      await assignStageDefect(this, stage, issue, result.advice);
      return;
    }
    if (lease.kind === 'verify') {
      if (!result.suite || (stage.suite && stageSuiteHash(result.suite) !== stage.suiteHash))
        throw new Error('缺少独立验收用例或修复复验擅自更换了用例。');
      stage.suite = structuredClone(result.suite);
      stage.suiteHash = stageSuiteHash(stage.suite);
      stage.qa = summarizeStageCheck(result, lease.base, stage.suiteHash);
    } else stage.quick = summarizeStageCheck(result, lease.base);
    if (!result.ok) {
      await handleStageDefect(this, stage, result, lease.kind);
      return;
    }
    if (lease.kind === 'quick') {
      stage.status = 'checked';
      await this.record('quick_passed', lease.base.version + ' 快检通过，等待独立验收', { commit: lease.base.commit });
      return;
    }
    return this.promote(stage, lease);
  }

  async promote(stage, lease) {
    const { state } = this;
    if (stage.quick?.digest !== lease.base.digest || stage.quick?.commit !== lease.base.commit || stage.quick.status !== 'passed'
      || stage.index !== (state.stable?.index ?? -1) + 1 || stage.base.commit !== (state.stable ?? state.initial).commit)
      throw new Error('本阶段父版本或快检版本发生变化，禁止晋级。');
    this.signal.throwIfAborted();
    await closeStageDefects(this, stage);
    this.signal.throwIfAborted();
    stage.status = 'passed';
    for (const r of stage.tasks) r.reason = '本期独立验收已通过';
    state.stable = stage.candidate;
    state.candidate = null;
    await this.record('stage_passed', lease.base.version + ' 阶段验收通过，正式交付仍需全量检查', { commit: lease.base.commit, stageIndex: stage.index });
    const nextStage = state.stages[stage.index + 1];
    await this.integration.rebase(nextStage, state.stable);
    await this.forwardDiffAdvisories(stage, nextStage);
    await this.runMilestoneCheck(stage, nextStage);
  }

  attachDiffAdvisoryNotes(stageId, nextStage, advisories) {
    if (!nextStage || !advisories.length) return;
    const digest = advisories.slice(0, 4).map(a => `${a.title}${a.targetPath ? ` (${a.targetPath})` : ''}：${a.detail}`).join('；');
    for (const row of nextStage.tasks) {
      if (row.status === 'pending' && !row.lease) {
        row.note = [row.note, `${stageId} 阶段增量审查 P1 建议（非阻塞）：${digest}`].filter(Boolean).join('\n');
      }
    }
  }

  async forwardDiffAdvisories(stage, nextStage) {
    const diff = stage.qa?.diffReview;
    if (diff?.verdict !== 'pass') return;
    const advisories = diff.advisories ?? [];
    this.attachDiffAdvisoryNotes(stage.id, nextStage, advisories);
    const reviewedCount = diff.reviewedPaths?.length ?? 0;
    this.io.onDecision?.({
      id: 'D-DIFF-' + (this.state.sequence + 1),
      topic: `${stage.id} 阶段增量代码审查`,
      ruling: diff.summary || `增量审查通过（${reviewedCount} 文件，P1 建议 ${advisories.length} 项）`,
      rationale: '冻结快照并行只读 Diff 审查，P0 缺陷提前拦截，P1 建议转交下一阶段',
      owner: '阶段审查员',
    });
    await this.record('stage_diff_reviewed', `${stage.id} 阶段增量审查通过（已审 ${reviewedCount} 文件，转交 ${advisories.length} 条非阻塞建议）`, {
      stageIndex: stage.index, commit: diff.commit, advisoryCount: advisories.length,
    });
  }

  applyMilestoneReview(pending, review, stage, owners) {
    for (const item of review.handoffNotes ?? []) {
      const row = pending.find(t => t.id === item.taskId);
      if (row) row.note = [row.note, '主管阶段复盘提示：' + item.note].filter(Boolean).join('\n');
    }
    for (const item of review.rebalance ?? []) {
      const row = pending.find(t => t.id === item.taskId);
      if (row && owners.includes(item.owner) && !this.pinned(stage,row)) row.owner = item.owner;
    }
  }

  needsMilestoneCheck(stage, nextStage) {
    if (!nextStage || !this.io.milestoneCheck || this.policy.failFast) return false;
    const hadTroubles = stage.history.length > 0 || stage.tasks.some(t => t.conflicts > 0 || t.recovery);
    return hadTroubles || Boolean(this.policy.activeSupervision);
  }

  async runMilestoneCheck(stage, nextStage) {
    if (!this.needsMilestoneCheck(stage, nextStage)) return;
    const pending = nextStage.tasks.filter(t => t.status === 'pending' && !t.lease);
    if (!pending.length) return;
    const allowedOwners = [...new Set(this.taskList().map(t => t.owner).filter(Boolean))];
    let review;
    try {
      review = await this.io.milestoneCheck({
        stage, nextStage, allowedOwners, signal: this.signal,
        issues: this.state.issues.filter(i => i.stageIndex === stage.index),
      });
    } catch { return; }
    if (!review) return;
    this.applyMilestoneReview(pending, review, nextStage, allowedOwners);
    const notes = review.handoffNotes?.length ?? 0;
    const rebalanced = review.rebalance?.length ?? 0;
    if (!review.summary && !notes && !rebalanced) return;
    this.io.onDecision?.({
      id: 'D-MS-' + (this.state.sequence + 1),
      topic: `${stage.id}→${nextStage.id} 阶段交接复盘`,
      ruling: review.summary || `补充 ${notes} 条交接提示、调整 ${rebalanced} 项分工`,
      rationale: '阶段发生缺陷或冲突后的主管在岗校准',
      owner: '项目主管',
    });
    await this.record('supervisor_checkin', '主管完成 ' + stage.id + '→' + nextStage.id + ' 交接复盘：' + (review.summary || '已同步交接说明'), {
      stageIndex: stage.index, notes, rebalanced,
    });
  }

  async open(stage, base) {
    if (stage.base) return;
    stage.base = base;
    stage.work = base;
    stage.status = 'developing';
    if (stage.index === 0 && this.plan.stages[0].reuseBase && this.state.origin) {
      const paths = new Set(openTree(this.state, base.digest).map(file => file.path));
      if (!stage.tasks.every(row => row.writePaths.every(p => paths.has(p))))
        throw new Error('复用版本缺少可验收的原始文件。');
      for (const row of stage.tasks) Object.assign(row, {
        status: 'integrated', reused: true, integrated: base, reason: '已带入原文件，本轮重新快检和独立验收',
      });
      await this.record('baseline_reused', '已沿用原阶段的源码，按新规格重新验证', { origin: this.state.origin });
      return;
    }
    await this.record('stage_open', stage.id + ' 从 ' + base.version + ' 开始开发', { commit: base.commit, stageIndex: stage.index });
  }

  async freeze(stage) {
    const { state } = this;
    const version = stage.id + (stage.revision ? '.' + stage.revision : '');
    const candidate = await this.integration.commit(openTree(state, stage.work.digest), [stage.work.commit], 'candidate/' + version, stage);
    this.signal.throwIfAborted();
    stage.candidate = candidate;
    stage.work = candidate;
    stage.status = 'frozen';
    stage.quick = null;
    stage.qa = null;
    state.candidate = candidate;
    await this.record('candidate', '冻结 ' + version + '，快检和独立 QA 使用隔离副本', { stageIndex: stage.index, commit: candidate.commit, digest: candidate.digest });
  }

  waitReason(stage, row) {
    if (row.blocker) return '等待 ' + row.blocker + ' 复验';
    const task = this.taskFor(row);
    const previous = this.state.stages[stage.index - 1];
    // Legacy reverified snapshots may have cleared a recalled task's blocker
    // before the repaired parent was promoted. Never dispatch on its old tree.
    if (previous?.problem && this.state.issues.some(i => i.stageIndex === previous.index
      && i.status === 'resolved' && i.impact.recalled.includes(row.id))) return '等待 ' + previous.id + ' 修复版本晋级';
    if (previous && previous.status !== 'passed' && (blocksOverlap(stage, this.policy) || task.startWhen === 'verified'))
      return '等待 ' + previous.id + ' 独立验收';
    if (reservedForRepair(previous, task)) return '执行人优先修复 ' + previous.id;
    const dep = task.dependsOn.find(id => {
      const producer = this.state.stages.find(s => s.tasks.some(t => t.id === id));
      if (!producer) return true;
      if (producer === stage) return producer.tasks.find(t => t.id === id).status !== 'integrated';
      if (producer.status === 'passed') return false;
      return producer !== previous || producer.quick?.status !== 'passed'
        || !['testing', 'checked'].includes(producer.status) && producer.problem && this.state.issues.some(i => i.id === producer.problem && i.impact.related.includes(id));
    });
    if (dep) return '等待前置任务 ' + dep;
    for (const { task: other } of this.active.values()) {
      if (!other) continue;
      const reason = stageConflict(task, other);
      if (reason) return reason;
    }
    const busyDevelopers = [...this.active.values()].filter(f => f.task).length;
    if (busyDevelopers >= this.policy.maxDevelopers) return '开发席位已满，等待空闲';
    return null;
  }

  async advanceRepair(stage) {
    const { state } = this;
    const row = stage.repair;
    if (!row) return false;
    if (row.status === 'integrated') {
      const issue = state.issues.find(i => i.id === stage.problem);
      if (issue.status !== 'rechecking') stage.revision++;
      issue.repairCommit = row.integrated.commit;
      issue.status = 'rechecking';
      await this.freeze(stage);
      return true;
    }
    if (row.status === 'ready') {
      await this.integration.merge(stage, row, this.taskFor(row));
      return true;
    }
    if (row.status !== 'pending') return false;
    const outstanding = [...this.active.values()].some(f => f.row?.blocker || f.revoked === 'recall'
      || (f.task && sameStageOwner(f.task.owner, row.owner)));
    if (outstanding || this.waitReason(stage, row)) return false;
    await this.start(stage, 'develop', row);
    return true;
  }

  async lendDeveloper(stage, pending) {
    if (!this.policy.activeSupervision || this.policy.failFast || this.policy.stages?.[stage.index]?.owner) return null;
    const experienced = this.state.stages.flatMap(s=>s.tasks).filter(r=>r.status==='integrated');
    for (const row of pending) {
      if (!this.canDelegate(stage,row)) continue;
      const peer = experienced.find(r=>!sameStageOwner(r.owner,row.owner)
        && !this.waitReason(stage,{...row,owner:r.owner}));
      if (!peer) continue;
      const previous = row.owner;
      row.owner = peer.owner;
      await this.record('supervisor_reassign', previous + ' 正在处理其他任务，' + peer.owner + ' 接手 ' + row.title,
        {stageIndex:stage.index,taskId:row.id,owner:row.owner,previous});
      return row;
    }
    return null;
  }

  pinned(stage,row) {
    const requested = this.policy.stages?.[stage.index];
    return row.controlRevision || requested?.owner || requested?.tasks?.some(card=>card.title===row.title && card.owner);
  }

  canDelegate(stage,row) {
    if (row.controlRevision || row.parentId || row.recovery || row.attempts || row.blocker) return false;
    if (this.pinned(stage,row)) return false;
    return [...this.active.values()].some(f=>f.task && sameStageOwner(f.task.owner,row.owner));
  }

  async advanceDevelopment(stage, provisional) {
    const ready = stage.tasks.find(r => r.status === 'ready' && !r.blocker &&
      !r.dependsOn.some(id => stage.tasks.some(t => t.id === id && t.status !== 'integrated')));
    if (ready) {
      await this.integration.merge(stage, ready, this.taskFor(ready));
      return true;
    }
    if (!provisional && stage.tasks.every(row => row.status === 'integrated')) {
      await this.freeze(stage);
      return true;
    }
    const pending = stage.tasks.filter(r => !busy(r) && r.status === 'pending')
      .sort((a, b) => dispatchOrder(this.taskFor(a), this.taskFor(b)));
    let chosen = null;
    for (const row of pending) {
      const wait = this.waitReason(stage, row);
      row.reason = wait || '可派单';
      if (!wait && !chosen) chosen = row;
    }
    if (!chosen) chosen = await this.lendDeveloper(stage,pending);
    if (!chosen) return false;
    await this.start(stage, 'develop', chosen);
    return true;
  }

  async prepareAhead(previous, next) {
    const { state } = this;
    if (previous.problem || !state.stable || state.stable.index !== previous.index - 1
      || !['developing', 'checking'].includes(previous.status)) return false;
    // A contract-only branch is cut from the last verified baseline. It
    // cannot inspect speculative files, integrate, or become a QA candidate.
    const priorPaths = new Set(previous.tasks.flatMap(t => t.writePaths).map(p => p.toLowerCase()));
    const stableFiles = new Set(openTree(state, state.stable.digest).map(file => file.path));
    const rows = next.tasks.filter(r => r.startWhen === 'contract' && r.status === 'pending' && !r.lease)
      .sort((a, b) => a.priority - b.priority);
    for (const row of rows) {
      const task = this.taskFor(row);
      const changed = [...task.writePaths, ...(task.reads ?? [])].find(p => priorPaths.has(p.toLowerCase()));
      const missing = (task.reads ?? []).find(p => !stableFiles.has(p));
      const reason = changed ? '等待前一阶段交接文件 ' + changed :
        missing ? '当前稳定版本缺少 ' + missing : this.waitReason(next, row);
      if (reason) { row.reason = reason; continue; }
      const preparation = { base: state.stable, parent: previous.id, contract: previous.contract,
        contractHash: previous.contractHash, acceptance: this.plan.stages[previous.index].acceptance ?? [] };
      await this.start(next, 'develop', row, preparation);
      return true;
    }
    return false;
  }

  async consultPendingQuestion() {
    const { state } = this;
    if (this.io.consult && ![...this.active.values()].some(f => ['consult', 'triage'].includes(f.lease.kind))) {
      const q = state.questions.find(q => !q.answer && !q.consultation && !q.escalated);
      if (q) {
        const ownerStage = state.stages.find(s => s.tasks.some(r => r.id === q.taskId) || s.repair?.id === q.taskId);
        const target = ownerStage?.tasks.find(r => r.id === q.taskId) ?? ownerStage?.repair;
        const prior = state.questions.some(item => item !== q && item.taskId === q.taskId);
        if (prior || !target || target.blocker || target.status !== 'question'
          || /授权|费用|用量|密钥|外发|审批|部署|新增需求|更改需求|删除数据|权限|扩大范围/u.test(q.text)) q.escalated = true;
        else {
          const sources = stageQuestionSources({ ...this.plan, tasks: this.taskList() }, this.taskFor(target));
          await this.start(ownerStage, 'consult', null, null, { sources, question: q, target });
          return true;
        }
      }
    }
    return false;
  }

  async advanceSuccessor(stage) {
    const { state } = this;
    // Only the immediate successor may speculate. Its branches cannot spawn
    // another candidate until the parent has been independently accepted.
    const next = state.stages[stage.index + 1];
    if (!next || blocksOverlap(next, this.policy)) return false;
    if (!next.base && stage.status === 'testing' && !stage.problem) {
      await this.open(next, stage.candidate);
      return true;
    }
    return next.base ? this.advanceDevelopment(next, true) : this.prepareAhead(stage, next);
  }

  async advance() {
    const { state } = this;
    const stage = state.stages.find(s => s.status !== 'passed');
    if (!stage) return false;
    if (['assessing', 'rejected'].includes(stage.status)) return false;
    if (await this.consultPendingQuestion()) return true;
    if (!stage.base) {
      await this.open(stage, state.stable || state.initial);
      return true;
    }
    if (state.stable && stage.base.commit !== state.stable.commit) {
      await this.integration.rebase(stage, state.stable);
      return true;
    }
    if (stage.status === 'frozen') { await this.start(stage, 'quick'); return true; }
    if (stage.status === 'checked') {
      // An environment retry can return before a recalled worker has yielded.
      if ([...this.active.values()].some(f => f.row?.blocker)) return false;
      await this.start(stage, 'verify');
      return true;
    }
    if (stage.status === 'repairing' && await this.advanceRepair(stage)) return true;
    if (stage.status === 'developing' && await this.advanceDevelopment(stage, false)) return true;
    return this.advanceSuccessor(stage);
  }

  async drain(error) {
    const { state } = this;
    this.stop(error);
    const reason = message(this.fatal || this.signal.reason || error);
    state.firstError ??= reason;
    state.status = 'stopped';
    const flights = [...this.active.values()];
    for (const { lease, row } of flights) {
      lease.status = 'revoking';
      if (row) row.reason = '停止中，等待旧执行退出';
    }
    for (const item of this.inbox.splice(0)) item.reject?.(new Error(reason));
    await this.record('stop', state.firstError, { inFlight: flights.map(f => f.lease.id) }).catch(() => {});
    await Promise.allSettled(flights.map(async flight => {
      const { lease, row, task, stage } = flight;
      const result = await flight.promise;
      lease.status = 'cancelled';
      lease.endedAt = now();
      if (row) {
        row.status = 'cancelled';
        row.lease = null;
        row.reason = '执行权已撤销';
        preserveStageDraft(state, row, task, lease.base, result);
      } else if (result?.ok === false && result?.digest === lease.base.digest) {
        const check = summarizeStageCheck(result, lease.base, stage.suiteHash ?? null);
        if (lease.kind === 'verify') stage.qa = check;
        else stage.quick = check;
        stage.status = 'rejected';
      }
    }));
    this.active.clear();
    await this.record('stopped', '在途执行已退出，未晋级任何迟到结果', { firstError: state.firstError }).catch(() => {});
  }

  pauseActive() {
    this.pauseReason ||= '用户已请求暂停';
    for (const flight of this.active.values()) {
      if (flight.revoked) continue;
      if (flight.row) this.revoke(flight.row, 'pause', this.pauseReason);
      else {
        flight.revoked = 'pause';
        flight.lease.status = 'revoking';
        flight.lease.revokedFor = 'pause';
        flight.controller.abort(new Error(this.pauseReason));
      }
    }
  }

  async processItem(item) {
    if (item.kind === 'result') await this.complete(item);
    else if (item.kind === 'control') await this.receiveCommands();
    else await this.partial(item);
  }

  async pauseWhenIdle() {
    const { state } = this;
    if (!this.pauseReason && !state.scopeChange && !state.stages.some(s => s.status === 'blocked'
      || [...s.tasks, s.repair].some(t => ['held', 'question'].includes(t?.status))))
      throw new Error('没有可执行任务，需核对依赖及派单状态。');
    state.status = 'paused';
    state.pauseReason = this.pauseReason || (state.scopeChange ? '已保存变更影响。按新需求重新确认范围与用量，或撤回变更后继续原计划。' : '')
      || state.stages.find(s => s.status === 'blocked')?.reviewReason
      || '等待主管答复、核查或恢复任务';
    await this.record('paused', state.pauseReason);
    return { state, paused: true };
  }

  canAdvance() {
    return !this.pauseReason && !this.state.scopeChange;
  }

  async run() {
    const { state, io } = this;
    const detach = io.listen?.(() => this.notify({ kind: 'control' }));
    try {
      this.signal.throwIfAborted();
      await this.restore();
      for (;;) {
        this.signal.throwIfAborted();
        if (io.pauseRequested?.()) this.pauseActive();
        const item = this.inbox.shift();
        if (item) {
          await this.processItem(item);
          continue;
        }
        if (!state.scopeChange && state.stages.every(s => finalStatus.has(s.status))) {
          const candidate = ensureStageCompletion(state);
          state.status = 'completed';
          await this.record('milestones_complete', '阶段工作结束，交回全量验收与发布流程', { commit: candidate.commit });
          return { state, candidate };
        }
        if (this.canAdvance() && await this.advance()) continue;
        if (this.inbox.length) continue;
        if (!this.active.size) return await this.pauseWhenIdle();
        await new Promise(resolve => { this.wake = resolve; });
        this.wake = null;
      }
    } catch (error) {
      await this.drain(error);
      throw Object.assign(new Error(state.firstError || message(error)), { code: 'STAGE_STOPPED' });
    } finally {
      detach?.();
    }
  }
}

export async function runStageSchedule(options) {
  return new StageCoordinator(options).run();
}
