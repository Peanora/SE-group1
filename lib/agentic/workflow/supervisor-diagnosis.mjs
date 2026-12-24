import { includeSource, readGitSnapshot } from '../../runtime/git-snapshot.mjs';
import {
  collectDomainDiagnosisHints,
  findDomainExcerptFocusLine,
  rankDomainSource,
} from './domain-packs/registry.mjs';
import {
  effectiveTaskWritePaths,
  evaluateScopeAmendment,
  isInspectableRepoPath,
  recordScopeAmendment,
} from './scope-amendment.mjs';

const INSPECTABLE_EXT_RE = /\.(?:cs|asmdef|uxml|uss|[cm]?[jt]sx?|json|ya?ml|toml|html?|css|scss|py|java|go|rs|cpp|h|shader|md|txt|csproj)$/iu;

function sourcePaths(tasks) {
  return new Set(tasks.flatMap(t => effectiveTaskWritePaths(t)).filter(file =>
    INSPECTABLE_EXT_RE.test(file) && includeSource(file)));
}

function excerpt(file, bytes, feedback, state) {
  const lines = bytes.toString('utf8').split(/\r?\n/u);
  const location = feedback.split(file)[1]?.match(/^[:(](\d+)/u);
  const method = lines.findIndex(line => {
    const name = /\b(?:void|IEnumerator|Task|function|def)\s+(\w+)/u.exec(line)?.[1];
    return name && feedback.includes(name);
  });
  const domainFocus = findDomainExcerptFocusLine(lines, feedback, { state, files: [file] });
  const focus = location ? Number(location[1]) - 1 : Math.max(method, domainFocus);
  const first = Math.max(0, Math.min(lines.length - 1, focus) - 12);
  return { file, firstLine: first + 1, text: lines.slice(first, first + 80).join('\n').slice(0, 3200) };
}

function validateRequestedInspectionPaths(requested) {
  const validated = [];
  for (const raw of requested) {
    const check = isInspectableRepoPath(raw);
    if (check.blocked) {
      throw Error(`主管诊断读取路径超出允许范围：${String(raw || '')}（${check.reason}）`);
    }
    validated.push(check.clean);
  }
  return validated;
}

export async function inspectSources(ctx, tasks, feedback, requested, bf = ctx.state.brownfield || {}) {
  if (!bf.worktreePath || !/^[0-9a-f]{40,64}$/iu.test(bf.headCommitSha)) return [];
  const allowed = sourcePaths(tasks);
  const rank = file => Math.max(
    rankDomainSource(file, feedback, { state: ctx?.state, tasks }),
    Number(feedback.includes(file)),
  );
  const files = requested
    ? validateRequestedInspectionPaths(requested)
    : [...allowed].sort((a, b) => rank(b) - rank(a));
  const selected = new Set(files.slice(0, 8));
  const snapshot = await readGitSnapshot({
    repoPath: bf.worktreePath,
    commit: bf.headCommitSha,
    signal: ctx.ac?.signal,
    include: f => selected.has(f) && includeSource(f),
    maxBytes: 4 * 1024 * 1024,
  });
  return [...selected].filter(f => snapshot.has(f)).map(f => excerpt(f, snapshot.get(f), feedback, ctx?.state));
}

const CORE_DIAGNOSIS_PROMPT = [
  '先判断故障归属。返回 {action:"repair",taskIds:["卡号"],reason:"证据、根因、修复和反例验证步骤",assignments:[{taskId,owner,instruction,writePaths}]}。',
  '只选必要任务，能定位文件时 writePaths 可列原卡中需要修改的路径（或同目录新子目录路径），可从任务负责人和 specialists 名单换人，重复失败优先增援并验证新假设，不可更换锁定人员。',
  '测试文件归属不等于产品缺陷归属。缺测量时让对应人员通过现有受控测试入口补充最小复现和诊断数据，再验证修复。不可删除或弱化断言、调整事故阈值来通过。',
  '如果经诊断确认真正根因位于原卡 writePaths 之外的未归属仓库文件（如配置文件或公共模块），切勿直接把越界路径塞进 writePaths，应附加 scopeAmendments:[{taskId,addPaths:["路径"],rationale:"原因",evidence:"具体诊断证据"}] 向平台申请受控写范围变更；受保护配置、敏感文件、独立验收测试和其他卡所属文件会被平台拒绝。',
  '证据不足时可先返回 {action:"inspect",paths:["任意非敏感仓库路径"]}，最多选八个文件；也可使用主管只读诊断工具（read/search/diagnose_command/browser_inspect）取证（诊断结果不计入验收）。遇到权限、外部宿主或无法安全修复时返回 {action:"hold",reason:"原因"}。',
].join('\n');

export function buildDiagnosisPrompt(ctx, tasks, feedback) {
  const { packIds, hints } = collectDomainDiagnosisHints({ state: ctx?.state, tasks, feedback });
  const text = hints.length ? `${CORE_DIAGNOSIS_PROMPT}\n${hints.join('\n')}` : CORE_DIAGNOSIS_PROMPT;
  return { prompt: text, activeDomainPacks: packIds };
}

function selectCards(tasks, decision) {
  if (decision.action !== 'repair' || !Array.isArray(decision.taskIds)) {
    throw Error('主管暂停返工：' + String(decision.reason || '缺少责任任务').slice(0, 600));
  }
  const selected = tasks.filter(t => decision.taskIds.includes(t.id));
  if (!selected.length || selected.length !== decision.taskIds.length) {
    throw Error('主管选择了未知或重复的责任任务。');
  }
  return selected;
}

export function isWithinTaskRepairScope(taskWritePaths, candidatePath) {
  const list = Array.isArray(taskWritePaths) ? taskWritePaths : [];
  const raw = String(candidatePath || '').trim().replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.includes('..') || raw.includes('\0')) return false;
  if (list.includes(raw)) return true;
  const lastSlash = raw.lastIndexOf('/');
  if (lastSlash <= 0) return false;
  const candDir = raw.slice(0, lastSlash);
  return list.some(orig => {
    const cleanOrig = String(orig || '').trim().replaceAll('\\', '/');
    const origSlash = cleanOrig.lastIndexOf('/');
    if (origSlash <= 0) return false;
    const origDir = cleanOrig.slice(0, origSlash);
    return candDir.startsWith(`${origDir}/`) && candDir !== origDir;
  });
}

function applyScopeAmendments(ctx, tasks, selected, rawAmendments) {
  const approvedByTask = new Map();
  if (!Array.isArray(rawAmendments) || !rawAmendments.length) return approvedByTask;
  for (const req of rawAmendments) {
    const task = selected.find(t => t.id === req?.taskId);
    const evaluation = evaluateScopeAmendment({
      task,
      allTasks: tasks,
      addPaths: req?.addPaths,
      rationale: req?.rationale,
      evidence: req?.evidence,
      state: ctx?.state || {},
    });
    recordScopeAmendment(ctx, evaluation);
    if (!evaluation.approved) {
      const reasons = evaluation.rejected.map(r => [r.reason, r.suggestion].filter(Boolean).join(' ')).join('；');
      throw Object.assign(Error(`受控写范围变更被拒绝：${reasons}`), {
        code: 'repair_scope_out_of_card',
        taskId: req?.taskId || null,
        rejectedPaths: evaluation.rejected.map(r => r.path).filter(Boolean),
        allowedWritePaths: task ? effectiveTaskWritePaths(task) : [],
        amendmentRejection: reasons,
      });
    }
    approvedByTask.set(task.id, [...new Set([...(approvedByTask.get(task.id) || []), ...evaluation.approvedPaths])]);
  }
  return approvedByTask;
}

function repairScope(task, scope, extraApproved = []) {
  const effectivePaths = [...new Set([...effectiveTaskWritePaths(task), ...extraApproved])];
  if (scope === undefined) {
    return extraApproved.length ? { approvedAmendmentPaths: [...new Set([...(task.approvedAmendmentPaths || []), ...extraApproved])] } : {};
  }
  const invalid = !Array.isArray(scope) || !scope.length
    ? []
    : scope.filter(file => !isWithinTaskRepairScope(effectivePaths, file));
  if (!Array.isArray(scope) || !scope.length || invalid.length) {
    throw Object.assign(Error('返工写入范围必须来自原卡。'), {
      code: 'repair_scope_out_of_card',
      taskId: task.id,
      rejectedPaths: invalid,
      allowedWritePaths: effectivePaths,
    });
  }
  const patch = { repairPaths: [...new Set(scope)] };
  if (extraApproved.length) {
    patch.approvedAmendmentPaths = [...new Set([...(task.approvedAmendmentPaths || []), ...extraApproved])];
  }
  return patch;
}

function buildAssignmentPatch(task, tasks, row, specialists, extraApproved) {
  const owner = row.owner || task.owner;
  const fixedViolation = task.fixedOwner && owner !== task.owner;
  const unknownOwner = !tasks.some(t => t.owner === owner) && !specialists.includes(owner);
  if (fixedViolation || unknownOwner) {
    throw Error('返工指派违反人员范围或固定负责人约束。');
  }
  return {
    owner,
    assignedOwner: Boolean(row.owner),
    ...repairScope(task, row.writePaths, extraApproved),
    instruction: String(row.instruction || '').slice(0, 500),
  };
}

function attachUnassignedAmendments(assignments, selected, approvedByTask) {
  for (const [taskId, extraApproved] of approvedByTask.entries()) {
    if (assignments.has(taskId)) continue;
    const task = selected.find(t => t.id === taskId);
    assignments.set(taskId, {
      approvedAmendmentPaths: [...new Set([...(task.approvedAmendmentPaths || []), ...extraApproved])],
    });
  }
}

function validateAssignments(ctx, tasks, decision, specialists) {
  const selected = selectCards(tasks, decision);
  const approvedByTask = applyScopeAmendments(ctx, tasks, selected, decision.scopeAmendments);
  const assignments = new Map();
  for (const row of decision.assignments || []) {
    const task = selected.find(t => t.id === row.taskId);
    if (!task || assignments.has(row.taskId)) throw Error('返工指派包含未知或重复任务。');
    assignments.set(task.id, buildAssignmentPatch(task, tasks, row, specialists, approvedByTask.get(task.id) || []));
  }
  attachUnassignedAmendments(assignments, selected, approvedByTask);
  const reason = String(decision.reason || '').trim().slice(0, 1200);
  if (!reason) throw Error('主管没有提供诊断依据。');
  return { reason, selected: selected.map(t => ({ ...t, ...assignments.get(t.id) })) };
}

async function independentAdvice(ctx, ask, input) {
  const peer = await ask(ctx, '作为独立诊断席，根据前几次返工和现有源码，提供不同的可验证假设、反例和建议负责人。返回 {action:"advise",reason}，证据不足返回 {action:"hold",reason}。', input, true);
  if (peer?.action !== 'advise' || !peer.reason) throw Error('联合诊断暂停。' + String(peer?.reason || '缺少独立意见').slice(0, 500));
  return String(peer.reason).slice(0, 1200);
}

async function validateOrRetryRepairScope({ ctx, tasks, decision, specialists, ask, input, diagnosisPrompt }) {
  ctx.ac?.signal.throwIfAborted();
  try {
    return validateAssignments(ctx, tasks, decision || {}, specialists);
  } catch (err) {
    if (err?.code !== 'repair_scope_out_of_card') throw err;
    const extraNote = err.amendmentRejection ? `拒绝原因：${err.amendmentRejection}。` : '';
    const retryPrompt = diagnosisPrompt
      + '\n上一轮返工指派包含越界路径而被拒绝：taskId=' + String(err.taskId || '')
      + '，越界路径=' + JSON.stringify(err.rejectedPaths || [])
      + '。' + extraNote
      + '请严格只从对应原卡的 writePaths（或其同目录新子目录）中选择写入路径，或对未归属非受保护文件通过 scopeAmendments 提交有证据的变更申请，或省略 writePaths 以使用原卡全部路径，重新返回合法 JSON。';
    const revised = await ask(ctx, retryPrompt, { ...input, previousRejectedPaths: err.rejectedPaths, previousRejectedTaskId: err.taskId });
    ctx.ac?.signal.throwIfAborted();
    return validateAssignments(ctx, tasks, revised || {}, specialists);
  }
}

async function runInspectStep(ctx, tasks, feedback, paths) {
  const valid = [];
  const blocked = [];
  for (const raw of paths) {
    const check = isInspectableRepoPath(raw);
    if (check.blocked) {
      if (check.code !== 'excluded_source_path') {
        throw Error(`主管诊断读取路径超出允许范围：${String(raw || '')}（${check.reason}）`);
      }
      blocked.push({ path: String(raw || ''), reason: check.reason });
    } else {
      valid.push(check.clean);
    }
  }
  const more = valid.length ? await inspectSources(ctx, tasks, feedback, valid) : [];
  return { more, blocked };
}

export async function diagnose(ctx, tasks, feedback, ask) {
  const { state } = ctx;
  const head = state.brownfield.headCommitSha;
  const specialists = state.directorSpecialists || [];
  const { prompt: diagnosisPrompt, activeDomainPacks } = buildDiagnosisPrompt(ctx, tasks, feedback);
  const input = {
    head,
    specialists,
    activeDomainPacks,
    feedback: feedback.slice(0, 9000),
    recent: state.recoveryLog?.slice(-4),
    tasks: tasks.map(({ id, title, owner, fixedOwner, writePaths, approvedAmendmentPaths, dependsOn }) => ({
      id,
      title,
      owner,
      fixedOwner,
      writePaths,
      ...(approvedAmendmentPaths?.length ? { approvedAmendmentPaths } : {}),
      dependsOn,
    })),
    sources: await inspectSources(ctx, tasks, feedback),
  };
  if (state.pendingRecovery?.joint || state.pendingRecovery?.occurrence >= 3) {
    input.independentAdvice = await independentAdvice(ctx, ask, input);
  }
  let decision = await ask(ctx, diagnosisPrompt, input);
  if (decision?.action === 'inspect') {
    if (!Array.isArray(decision.paths) || !decision.paths.length || decision.paths.length > 8) {
      throw Error('主管查证范围无效。');
    }
    const { more, blocked } = await runInspectStep(ctx, tasks, feedback, decision.paths);
    const note = blocked.length
      ? '\n已查证一次（部分外部/受保护路径不可读取，已略过），本次必须仅基于候选源码给出 repair 或 hold。'
      : '\n已查证一次，本次必须给出 repair 或 hold。';
    decision = await ask(ctx, diagnosisPrompt + note, { ...input, more, ...(blocked.length ? { blockedInspectPaths: blocked } : {}) });
  }
  const result = await validateOrRetryRepairScope({ ctx, tasks, decision, specialists, ask, input, diagnosisPrompt });
  if (input.independentAdvice) result.reason += ' · 独立诊断建议：' + input.independentAdvice;
  return result;
}
