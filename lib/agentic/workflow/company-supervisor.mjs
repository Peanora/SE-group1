import { createHash } from 'node:crypto';
import { isWithinTaskRepairScope } from './supervisor-diagnosis.mjs';
import { effectiveTaskWritePaths } from './scope-amendment.mjs';

const key = value => String(value || '').trim().normalize('NFC').toLowerCase();
const paths = task => task.writePaths || [];
const intersects = (a, b) => (a || []).some(x => b?.includes(x));
export const planDigest = tasks => createHash('sha256').update(JSON.stringify(tasks)).digest('hex');

function validateGraph(tasks) {
  const pending = new Set(tasks.map(t => t.id));
  if (pending.size !== tasks.length || tasks.some(t => !t.id)) throw Error('任务编号缺失或重复');
  const done = new Set();
  while (pending.size) {
    const ready = tasks.filter(t => pending.has(t.id) && (t.dependsOn || []).every(d => done.has(d)));
    if (!ready.length) throw Error('任务依赖有环或缺少前置任务：' + [...pending].join(', '));
    for (const t of ready) { done.add(t.id); pending.delete(t.id); }
  }
}

function replacement(task, team, busy) {
  const affinity = other => Number(intersects(task.requirementIds, other.requirementIds)) * 4
    + Number(intersects(task.sharedEntities, other.sharedEntities)) * 2
    + Number(Boolean(task.taskRole && task.taskRole === other.taskRole));
  const candidates = team.filter(t => t.owner && key(t.owner) !== key(task.owner) && !busy.has(key(t.owner)));
  candidates.sort((a,b) => affinity(b) - affinity(a));
  return candidates[0]?.owner || task.owner;
}

function insertPart(team, task, advice, owner) {
  const id = task.id + '.part1';
  if (task.parentId || (task.repairPaths && (task.repairPaths.length < 2 || !task.repairPaths.includes(advice.path))) || team.some(t => t.id === id) || new Set(paths(task)).size < 2 ||
      !paths(task).includes(advice.path)) throw Error('主管拆分必须保留原任务，且只能移交原卡内的一项写入范围');
  const part = { ...task, id, parentId:task.id, owner, attempts:0, reason:advice.reason, workflowModule:undefined, title:String(advice.title || task.title).slice(0,180),
    writePaths:[advice.path], dependsOn:[...(task.dependsOn || [])], description:String(advice.reason || task.description || '') };
  if (task.repairPaths) {
    part.repairPaths = [advice.path];
    task.repairPaths = task.repairPaths.filter(p=>p!==advice.path);
  }
  task.writePaths = paths(task).filter(p => p !== advice.path);
  task.dependsOn = [...(task.dependsOn || []), id];
  team.push(part);
  return part;
}

function resolveOwner(advice,task,roster,owner,specialists=[]) {
  const assignee = advice.action === 'retry' ? task.owner : advice.owner || owner;
  if (task.fixedOwner && assignee !== task.owner && advice.action !== 'retry') throw Error('不能调整指定负责人');
  if (!specialists.includes(assignee) && !roster.some(t => t.owner === assignee) && assignee !== task.owner) throw Error('主管指定了团队外的负责人');
  return assignee;
}

// A repair may need a previously accepted card that was outside the first
// diagnosis. Bring that card back with its original scope, never lend paths.
function canAssist(tasks, helper, repair) {
  if (!helper?.writePaths?.length) return false;
  const queued = tasks.find(t=>t.id===helper.id);
  return !queued || Boolean(repair && !queued.attempts && !queued.parentId);
}

function enlist(tasks, blocked, roster, advice, repair) {
  const selected = advice.taskIds ?? [advice.taskId];
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length)
    throw Error('协作任务缺失或重复。');
  const reason = String(advice.reason || '').slice(0,600);
  if (!reason) throw Error('协作任务缺少故障依据。');
  const ids = new Set([...tasks.map(t=>t.id),...selected]);
  const helpers = selected.map(id=>{
    const helper = roster.find(t=>t.id===id);
    if (id===blocked.id || !canAssist(tasks,helper,repair)) throw Error('协作任务必须是可调度的原任务。');
    // A repair starts from an integrated commit. Only the direct edge to
    // the blocked card may be reversed. Validate everything before mutation.
    const dependsOn=(helper.dependsOn || []).filter(dep=>ids.has(dep) && !(repair && dep===blocked.id));
    return {...structuredClone(helper),attempts:0,recovered:false,reason,dependsOn};
  });
  const needs=[...new Set([...blocked.dependsOn,...selected])];
  validateGraph([...tasks.filter(t=>!selected.includes(t.id)).map(t=>t===blocked?{...t,dependsOn:needs}:t),...helpers]);
  blocked.dependsOn=needs;
  for(const helper of helpers){
    const queued=tasks.find(t=>t.id===helper.id);
    if(queued) Object.assign(queued,helper);
    else tasks.push(helper);
  }
}

function safeToRetry(worker,task,io) {
  if (io.failFast || io.pausing?.()) return false;
  if (io.workerRounds ? task.attempts >= io.workerRounds : task.recovered) return false;
  if (worker.uncertain || /unauthorized|access denied|EACCES|EPERM|token budget|预算|ENOSPC|未确认|AbortError|LicenseClient/iu.test(worker.error || '')) return false;
  // A no-write handoff can describe its own limited write permission. It
  // still cannot grant access, change the roster or retry an OS denial.
  const reason = worker.error || '';
  const scope = worker.splitRequest ? reason.replace(/(?:本卡|当前任务|本任务|当前卡)(?:的)?写入权限/gu,'本卡范围') : reason;
  if (scope.includes('权限')) return false;
  return worker.splitRequest === true || !/越界|超出.*范围/iu.test(scope);
}

function waitReason(task, tasks, done, active) {
  const deps = task.dependsOn.filter(id=>!done.has(id));
  if (deps.length) return '等待 ' + deps.join('、');
  const occupied = tasks.find(t=>active.has(t.id) && key(t.owner) === key(task.owner));
  if (occupied) return '负责人正在处理 ' + occupied.id;
  return '等待空闲席位或写入范围释放';
}

// Only lend an idle developer with matching experience. Explicit owners remain pinned.
function planBatch(io, tasks, done, occupied, failed, limit) {
  const pending = tasks.filter(t=>!done.has(t.id) && !failed.has(t.id) && !occupied.includes(t));
  const children = new Map(pending.map(t=>[t.id,[]]));
  for (const t of pending) for (const dep of t.dependsOn) children.get(dep)?.push(t);
  const depths = new Map();
  function depth(t) {
    if (!depths.has(t)) depths.set(t,1 + Math.max(0,...children.get(t.id).map(depth)));
    return depths.get(t);
  }
  const ready = pending.filter(t=>t.dependsOn.every(dep=>done.has(dep)))
    .sort((a,b)=>depth(b)-depth(a) || children.get(b.id).length-children.get(a.id).length);
  const available = ready.filter(t=>!occupied.some(other=>io.conflict(other,t)));
  const batch = [...io.select(available,done,limit)];
  if (io.failFast || batch.length >= limit) return batch;
  const reserved = [...occupied,...batch];
  const experienced = [...tasks.filter(t=>done.has(t.id)),...(io.repair ? io.roster || [] : [])];
  for (const task of ready) {
    if (batch.length >= limit) break;
    if (task.fixedOwner || task.assignedOwner || batch.includes(task) ||
        !reserved.some(t=>key(t.owner)===key(task.owner))) continue;
    const peer = experienced.find(t=>t.owner && !reserved.some(r=>key(r.owner)===key(t.owner)) &&
      (intersects(t.sharedEntities,task.sharedEntities) || intersects(t.requirementIds,task.requirementIds) ||
      (t.taskRole && t.taskRole === task.taskRole)) &&
      !reserved.some(r=>io.conflict(r,{...task,owner:t.owner})));
    if (!peer) continue;
    task.reason = [task.reason,task.owner + ' 忙碌，由已完成相关工作的 ' + peer.owner + ' 接手'].filter(Boolean).join(' · ');
    task.owner = peer.owner;
    reserved.push(task);
    batch.push(task);
  }
  return batch;
}

function assignment(task) {
  const snapshot = structuredClone(task);
  const basePaths = effectiveTaskWritePaths(task);
  if (snapshot.repairPaths) {
    if (!snapshot.repairPaths.length || snapshot.repairPaths.some(file => !isWithinTaskRepairScope(basePaths, file)))
      throw Error('返工写入范围必须来自原卡。');
    const movedBasenames = new Set(snapshot.repairPaths.map(p => String(p).split('/').pop()));
    const relocatedOriginals = basePaths.filter(p => movedBasenames.has(String(p).split('/').pop()));
    snapshot.writePaths = [...new Set([...snapshot.repairPaths, ...relocatedOriginals])];
  } else if (snapshot.approvedAmendmentPaths?.length) {
    snapshot.writePaths = basePaths;
  }
  return snapshot;
}

function waitForDependencies(tasks, task, advice, team) {
  const ids = advice.taskIds ?? [advice.taskId];
  if (!Array.isArray(ids) || !ids.length || !String(advice.reason || '').trim() ||
      ids.some(id=>!team.some(row=>row.id===id && row.canWait)))
    throw Error('等待必须指定可等待的任务和原因');
  const dependsOn = [...new Set([...task.dependsOn,...ids])];
  validateGraph(tasks.map(t=>t===task?{...task,dependsOn}:t));
  task.dependsOn = dependsOn;
}

function teamRows(tasks, done, active, failed, workers) {
  return Object.fromEntries(tasks.map(t => {
    const evidence = workers.find(w => w.taskId === t.id && ['passed','unchanged_ok'].includes(w.status));
    const status = done.has(t.id) ? evidence?.status || 'passed' : active.has(t.id) ? 'running' : failed.has(t.id) ? 'failed' : 'pending';
    return [t.id,{ status, skipped:evidence?.skipped, owner:t.owner, layer:t.turn ?? 0, commitSha:evidence?.commitSha,
      writtenFiles:evidence?.filesModified, reason:status === 'pending' ? waitReason(t,tasks,done,active) : t.reason || '', codingRounds:t.attempts || 0 }];
  }));
}

function prepareTeam(input) {
  const tasks = structuredClone(input);
  validateGraph(tasks);
  for (const task of tasks) {
    task.dependsOn ||= [];
    task.owner ||= task.id;
  }
  return tasks;
}

// One writer owns the queue. Workers operate only on snapshots of their assignment.
export async function operateTeam(io) {
  const { state, width, signal } = io;
  const done = state.completedTaskIds;
  const tasks = prepareTeam(io.tasks);
  const active = new Map(), failed = new Set(), reviews = new Map();
  let supervisorReady = Promise.resolve();
  const abort = new AbortController();
  const token = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let sequence = Math.max(0,...tasks.map(t=>t.turn || 0));
  const conflicts = [];
  const running = () => [...active.values()].map(job => job.task);
  async function publish(reason) {
    await io.save(structuredClone(tasks),teamRows(tasks,done,active,failed,state.workers),reason);
  }

  async function dispatch() {
    if (active.size >= width || io.pausing?.()) return;
    const batch = planBatch(io,tasks,done,running(),failed,width-active.size);
    if (!batch.length) return;
    const turn = ++sequence;
    for (const t of batch) {
      t.turn = turn;
      t.attempts = (t.attempts || 0) + 1;
      t.reason ||= '依赖已满足，文件与负责人可用';
      active.set(t.id,{task:t});
    }
    io.dispatch({completed:done.size, taskIds:batch.map(t => t.id), width, active:running().map(t=>t.id)});
    await publish('派发 ' + batch.map(t=>t.id + ' → ' + t.owner).join('、'));
    token.throwIfAborted();
    for (const t of batch) {
      const job = active.get(t.id);
      job.promise = Promise.resolve().then(()=>io.run(assignment(t),state.currentHead,token))
        .then(worker=>({task:t,worker}),error=>({task:t,error}));
    }
  }

  async function consult(task, worker) {
    token.throwIfAborted();
    if (io.pausing?.()) return {advice:{action:'hold',reason:worker.error}};
    const busy = new Set(running().map(t=>key(t.owner)));
    const roster = [...new Map([...(io.roster || []),...tasks].map(t=>[t.id,t])).values()];
    const owner = task.fixedOwner ? task.owner : replacement(task,roster,busy);
    const team = roster.map(t=>{
      const status = done.has(t.id)?'passed':active.has(t.id)?'running':failed.has(t.id)?'failed':
        tasks.includes(t)?'pending':'outside';
      return {id:t.id,owner:t.owner,available:!busy.has(key(t.owner)),status,dependsOn:t.dependsOn,
        canWait:status==='running' || status==='pending',
        writePaths:t.writePaths,canAssist:canAssist(tasks,t,io.repair)};
    });
    const advice = await io.supervise?.({task:assignment(task),error:worker.error,
      team:structuredClone(team),specialists:[...(io.specialists || [])],head:state.currentHead}) || {action:'reassign',owner};
    return {advice,roster,owner,team};
  }

  async function decide({task,decision,error}) {
    reviews.delete(task.id);
    token.throwIfAborted();
    if (error) throw error;
    const {advice,roster,owner} = decision;
    if (advice.action === 'hold') {
      task.reason = String(advice.reason || task.reason).slice(0,600);
      await publish(task.id + ' · ' + task.reason);
      return;
    }
    if (!['split','reassign','retry','assist','wait'].includes(advice.action)) throw Error('主管返回了未知的派工动作');
    if (advice.action === 'wait') waitForDependencies(tasks,task,advice,decision.team);
    if (advice.action === 'assist') enlist(tasks,task,roster,advice,io.repair);
    const assignee = ['wait','assist'].includes(advice.action) ? task.owner : resolveOwner(advice,task,roster,owner,io.specialists);
    const prior = task.owner;
    if (advice.action === 'split') insertPart(tasks,task,advice,assignee).assignedOwner = Boolean(advice.owner);
    if (['retry','reassign'].includes(advice.action)) task.assignedOwner = true;
    if (advice.action === 'reassign') task.owner = assignee;
    task.recovered = true;
    task.reason = [prior, advice.action, advice.reason || task.reason].join(' · ').slice(0,600);
    failed.delete(task.id);
    state.fallbackIds.push(task.id);
    await publish(task.id + ' · ' + task.reason);
  }

  async function integrate(task,worker) {
    if (worker.status === 'passed') {
      const files = await io.merge(worker);
      if (files.length) worker.error = '合并冲突 ' + files.join(', ');
      if (files.length && task.recovered) conflicts.push(...files);
    }
    if (worker.status !== 'passed' && worker.status !== 'unchanged_ok') {
      failed.add(task.id);
      task.reason = worker.error || '合并冲突';
      if (safeToRetry(worker,task,io)) {
        const review = supervisorReady.then(()=>consult(task,worker))
          .then(decision=>({task,decision,review:true}),error=>({task,error,review:true}));
        supervisorReady = review.then(() => undefined);
        reviews.set(task.id,review);
      }
      return;
    }
    done.add(task.id);
    state.currentHead = await io.head();
  }

  async function finish({task,worker,error}) {
    active.delete(task.id);
    if (error) throw error;
    state.receipts.push(...worker.receipts);
    try {
      token.throwIfAborted();
      await integrate(task,worker);
      token.throwIfAborted();
      state.workers.push(io.summary(worker));
      await publish(task.id + ' · ' + (done.has(task.id) ? '已集成' : task.reason));
    } finally {
      await io.cleanup(worker);
    }
    if (worker.uncertain) throw Error('原生任务未确认完成，禁止自动重发，请核对用量和变更。');
    if (failed.size && io.failFast) throw Error(task.id + ' 已停止：' + task.reason);
  }

  try {
    for (;;) {
      token.throwIfAborted();
      await dispatch();
      if (!active.size && !reviews.size) break;
      const result = await Promise.race([...reviews.values(),...[...active.values()].map(job=>job.promise)]);
      if (result.review) await decide(result);
      else await finish(result);
    }
    if (io.pausing?.() && done.size < tasks.length) await io.pause();
    if (failed.size || done.size !== tasks.length) return {failed:[...failed],conflicts};
    return null;
  } finally {
    abort.abort();
    await supervisorReady;
    for (const job of active.values()) {
      const out = await job.promise;
      if (out?.worker) await io.cleanup(out.worker);
    }
  }
}
