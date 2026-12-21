import { includeSource, readGitSnapshot } from '../../runtime/git-snapshot.mjs';
import { skippedUnityTests } from './supervisor-recovery.mjs';

function sourcePaths(tasks) {
  return new Set(tasks.flatMap(t => t.writePaths || []).filter(file =>
    /\.(?:cs|asmdef|[cm]?[jt]sx?|py|java|go|rs|cpp|h|shader)$/iu.test(file) && includeSource(file)));
}

function excerpt(file, bytes, feedback) {
  const lines = bytes.toString('utf8').split(/\r?\n/u);
  const location = feedback.split(file)[1]?.match(/^[:(](\d+)/u);
  const method = lines.findIndex(line => {
    const name = /\b(?:void|IEnumerator|Task|function|def)\s+(\w+)/u.exec(line)?.[1];
    return name && feedback.includes(name);
  });
  const skipped = skippedUnityTests.test(feedback) ? lines.findIndex(line=>/\b(?:Explicit|Ignore|Inconclusive)\b/u.test(line)) : -1;
  const focus = location ? Number(location[1]) - 1 : Math.max(method,skipped);
  const first = Math.max(0, Math.min(lines.length - 1,focus) - 12);
  return { file, firstLine:first+1, text:lines.slice(first, first+48).join('\n').slice(0,2400) };
}

export async function inspectSources(ctx, tasks, feedback, requested, bf = ctx.state.brownfield || {}) {
  if (!bf.worktreePath || !/^[0-9a-f]{40,64}$/iu.test(bf.headCommitSha)) return [];
  const allowed = sourcePaths(tasks);
  const rank = file => skippedUnityTests.test(feedback) && /\/Tests\/.*\.cs$/iu.test(file) ? 2 : Number(feedback.includes(file));
  const files = requested || [...allowed].sort((a,b)=>rank(b)-rank(a));
  if (files.some(f=>!allowed.has(f))) throw Error('主管诊断只能读取原任务范围内的源码。');
  const selected = new Set(files.slice(0,6));
  const snapshot = await readGitSnapshot({repoPath:bf.worktreePath,commit:bf.headCommitSha,
    signal:ctx.ac?.signal,include:f=>selected.has(f),maxBytes:4*1024*1024});
  return [...selected].filter(f=>snapshot.has(f)).map(f=>excerpt(f,snapshot.get(f),feedback));
}

const diagnosis = '先判断故障归属。返回 {action:"repair",taskIds:["卡号"],reason:"证据、根因、修复和反例验证步骤",assignments:[{taskId,owner,instruction,writePaths}]}。只选必要任务，能定位文件时 writePaths 可列原卡中需要修改的路径，或为了消除同目录冲突（如 Unity 同目录重复 .asmdef）将原卡自有文件迁入该目录的新子目录路径（平台已支持同目录子文件夹迁移与自动清理旧副本），可从任务负责人和 specialists 名单换人，重复失败优先增援并验证新假设，不可更换锁定人员。'
  + 'Unity 用例被跳过时检查 Explicit、Ignore 和手工等待，把交互改为可在批处理中复现的自动输入，保留全部原断言，不可放宽运行器的通过条件。'
  + '测试文件归属不等于产品缺陷归属。缺测量时让对应人员通过现有受控测试入口补充最小复现和诊断数据，再验证修复。不可删除或弱化断言、调整事故阈值来通过。'
  + 'Unity 物理需检查每帧有限性、绝对偏差和相对改善、首次碰撞速度及松绳，桌面交互通过真实输入链验证，不用直接调用按钮代替；检查独立构建着色器资源引用。'
  + '严禁在 assignments[].writePaths 中填写原卡未包含的外部路径（例如 ProjectSettings/GraphicsSettings.asset 或其他卡的路径）；若需解决 Unity 着色器裁剪，可在原视觉卡目录下新增 Editor 子目录预处理脚本（如 Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs，通过 IPreprocessBuildWithReport 或已有场景/脚本处理），切勿越界修改 ProjectSettings YAML。'
  + '证据不足时可先返回 {action:"inspect",paths:["已有源码路径"]}，最多选六个文件。遇到权限、外部宿主或无法安全修复时返回 {action:"hold",reason:"原因"}。';

function selectCards(tasks, decision) {
  if (decision.action !== 'repair' || !Array.isArray(decision.taskIds)) {
    throw Error('主管暂停返工：'+ String(decision.reason || '缺少责任任务').slice(0,600));
  }
  const selected = tasks.filter(t=>decision.taskIds.includes(t.id));
  if (!selected.length || selected.length !== decision.taskIds.length) throw Error('主管选择了未知或重复的责任任务。');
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

function repairScope(task, scope) {
  if (scope === undefined) return {};
  const invalid = !Array.isArray(scope) || !scope.length
    ? []
    : scope.filter(file => !isWithinTaskRepairScope(task.writePaths, file));
  if (!Array.isArray(scope) || !scope.length || invalid.length) {
    throw Object.assign(Error('返工写入范围必须来自原卡。'), {
      code: 'repair_scope_out_of_card',
      taskId: task.id,
      rejectedPaths: invalid,
      allowedWritePaths: task.writePaths || [],
    });
  }
  return {repairPaths:[...new Set(scope)]};
}

function validateAssignments(tasks, decision, specialists) {
  const selected = selectCards(tasks,decision);
  const assignments = new Map();
  for (const row of decision.assignments || []) {
    const task = selected.find(t=>t.id===row.taskId);
    if (!task || assignments.has(row.taskId)) throw Error('返工指派包含未知或重复任务。');
    const owner = row.owner || task.owner;
    if ((task.fixedOwner && owner!==task.owner) || (!tasks.some(t=>t.owner===owner) && !specialists.includes(owner))) throw Error('返工指派违反人员范围或固定负责人约束。');
    assignments.set(task.id,{owner, assignedOwner:Boolean(row.owner),
      ...repairScope(task,row.writePaths), instruction:String(row.instruction || '').slice(0,500)});
  }
  const reason = String(decision.reason || '').trim().slice(0,1200);
  if (!reason) throw Error('主管没有提供诊断依据。');
  return { reason, selected:selected.map(t=>({...t,...assignments.get(t.id)})) };
}

async function independentAdvice(ctx,ask,input) {
  const peer = await ask(ctx,'作为独立诊断席，根据前几次返工和现有源码，提供不同的可验证假设、反例和建议负责人。返回 {action:"advise",reason}，证据不足返回 {action:"hold",reason}。',input,true);
  if (peer?.action !== 'advise' || !peer.reason) throw Error('联合诊断暂停。'+String(peer?.reason || '缺少独立意见').slice(0,500));
  return String(peer.reason).slice(0,1200);
}

async function validateOrRetryRepairScope({ ctx, tasks, decision, specialists, ask, input }) {
  ctx.ac?.signal.throwIfAborted();
  try {
    return validateAssignments(tasks, decision || {}, specialists);
  } catch (err) {
    if (err?.code !== 'repair_scope_out_of_card') throw err;
    const retryPrompt = diagnosis
      + '上一轮返工指派包含越界路径而被拒绝：taskId=' + String(err.taskId || '')
      + '，越界路径=' + JSON.stringify(err.rejectedPaths || [])
      + '。请严格只从对应原卡的 writePaths（或其同目录新子目录）中选择写入路径，或省略 writePaths 以使用原卡全部路径，重新返回合法 JSON。';
    const revised = await ask(ctx, retryPrompt, { ...input, previousRejectedPaths: err.rejectedPaths, previousRejectedTaskId: err.taskId });
    ctx.ac?.signal.throwIfAborted();
    return validateAssignments(tasks, revised || {}, specialists);
  }
}

export async function diagnose(ctx, tasks, feedback, ask) {
  const { state } = ctx;
  const head = state.brownfield.headCommitSha;
  const specialists=state.directorSpecialists || [];
  const input = {head, specialists, feedback:feedback.slice(0,9000), recent:state.recoveryLog?.slice(-4),
    tasks:tasks.map(({id,title,owner,fixedOwner,writePaths,dependsOn})=>({id,title,owner,fixedOwner,writePaths,dependsOn})),
    sources:await inspectSources(ctx,tasks,feedback)};
  if (state.pendingRecovery?.joint || state.pendingRecovery?.occurrence >= 3) {
    input.independentAdvice = await independentAdvice(ctx,ask,input);
  }
  let decision = await ask(ctx,diagnosis,input);
  if (decision?.action === 'inspect') {
    if (!Array.isArray(decision.paths) || !decision.paths.length || decision.paths.length>6) throw Error('主管查证范围无效。');
    const more = await inspectSources(ctx,tasks,feedback,decision.paths);
    decision = await ask(ctx,diagnosis+'已查证一次，本次必须给出 repair 或 hold。',{...input, more});
  }
  const result = await validateOrRetryRepairScope({ ctx, tasks, decision, specialists, ask, input });
  if (input.independentAdvice) result.reason+=' · 独立诊断建议：'+input.independentAdvice;
  return result;
}
