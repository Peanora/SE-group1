const capabilities=new Set(['frontend_visual','backend_systems','asset_pipeline','qa_verification','general']);
export const normalizeCapability=value=>capabilities.has(value)?value:'general';

// Worker roles are scoped to this run. They confer no additional tools or file access.
export function specialists(rows,limit) {
  if (!Array.isArray(rows)) return [];
  return [...new Set(rows.filter(x=>typeof x==='string' && /^[\p{L}\p{N}（）() ·_-]{1,36}$/u.test(x)).map(x=>x.trim()).filter(Boolean))].slice(0,limit);
}

function partition(task,rows,owners) {
  if (!rows.length) return [task];
  const remaining=new Set(task.writePaths);
  const parts=[];
  for (const row of rows) {
    if (task.fixedOwner || !owners.has(row.owner) || !Array.isArray(row.paths) || !row.paths.length ||
        typeof row.goal!=='string' || !row.goal.trim()) throw Error('分派需使用在册人员、可调度的任务和明确的目标。');
    for (const file of row.paths) {
      if (!remaining.delete(file)) throw Error('主管拆分涉及重复或越界路径。');
    }
    const goal=row.goal.slice(0,480);
    parts.push({...task,id:task.id+'-D'+(parts.length+1),parentId:task.id,owner:row.owner,
      goal,title:goal.slice(0,100),reason:goal,writePaths:[...row.paths],suggestedFiles:[...row.paths]});
  }
  if (remaining.size) parts.unshift({...task,writePaths:[...remaining],suggestedFiles:[...remaining]});
  else {
    parts[0].id=task.id;
    delete parts[0].parentId;
  }
  return parts;
}

// Substitute a group for its parent in the execution DAG. Keep the reviewed plan intact.
export function delegate(tasks,rows,pool) {
  if (!rows?.length) return tasks;
  const owners=new Set([...tasks.map(t=>t.owner),...pool]);
  if (!Array.isArray(rows) || rows.length>12 || rows.some(r=>!tasks.some(t=>t.id===r?.taskId))) {
    throw Error('主管拆分必须引用现有任务。');
  }
  const groups=new Map(tasks.map(t=>[t.id,partition(t,rows.filter(r=>r.taskId===t.id),owners)]));
  const cards=[...groups.values()].flat();
  if (new Set(cards.map(c=>c.id)).size!==cards.length) throw Error('拆分后的任务编号冲突。');
  return cards.map(t=>({...t,dependsOn:(t.dependsOn || []).flatMap(id=>groups.get(id)?.map(p=>p.id) ?? [id])}));
}

export function saveDelegation(state,decision) {
  if (decision.specialists?.length) state.directorSpecialists=decision.specialists;
  if (decision.action!=='coding' || !decision.delegate?.length || state.brownfield) return;
  state.directorCards=delegate(state.taskPlan.tasks,decision.delegate,state.directorSpecialists || []);
}
