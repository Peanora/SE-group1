const repositoryPath = path => path === 'README.md' || /^(?:docs|tests)\//u.test(path);

export function isRepositoryOnlyTask(task) {
  return Array.isArray(task?.writePaths) && task.writePaths.length > 0 && task.writePaths.every(repositoryPath);
}

export function hasApplicationWrites(task) {
  return task.writePaths.some(path => /^(?:src|public|migrations)\//u.test(path));
}

/** Fold a read-only final gate into its repository task without adding write access. */
export function mergeReadOnlyIntegration(tasks) {
  const readOnly = tasks.filter(task => task.writePaths.length === 0);
  if (tasks.length < 3 || readOnly.length !== 1) return null;
  const [gate] = readOnly;
  if (tasks.some(task => task.dependsOn.includes(gate.id))) return null;

  const byId = new Map(tasks.map(task => [task.id, task]));
  const owner = gate.dependsOn.map(id => byId.get(id)).filter(isRepositoryOnlyTask).find(task => {
    const pending = [task.id], seen = new Set();
    while (pending.length) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...byId.get(id).dependsOn);
    }
    return seen.size === tasks.length - 1 && !seen.has(gate.id);
  });
  if (!owner) return null;

  const unique = values => [...new Set(values)];
  return {
    gateId: gate.id,
    integrationTaskId: owner.id,
    tasks: tasks.filter(task => task.id !== gate.id).map(task => task.id !== owner.id ? task : {
      ...owner,
      requirementIds: unique([...owner.requirementIds, ...gate.requirementIds]),
      inputs: unique([...owner.inputs, ...gate.inputs.filter(input => !owner.outputs.includes(input))]),
      outputs: unique([...owner.outputs, ...gate.outputs]),
      acceptance: unique([...owner.acceptance, ...gate.acceptance]),
    }),
  };
}

/** Check a structurally valid task graph before approving it for automatic execution. */
export function inspectAutomaticPlanReadiness({ tasks, repositoryRequirementIds = [] }) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const repositoryRequirements = new Set(repositoryRequirementIds);
  const issues = [];
  for (const task of tasks.filter(isRepositoryOnlyTask)) {
    const inheritedRequirements = new Set(), visited = new Set(), pending = [...task.dependsOn];
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      const prior = byId.get(id);
      if (!prior) continue;
      if (hasApplicationWrites(prior)) prior.requirementIds.forEach(requirementId => inheritedRequirements.add(requirementId));
      pending.push(...prior.dependsOn);
    }
    for (const requirementId of task.requirementIds) {
      if (repositoryRequirements.has(requirementId) || inheritedRequirements.has(requirementId)) continue;
      issues.push({ kind: 'integration_runtime_owner_missing', taskId: task.id, requirementId,
        message: `任务 ${task.id} 只能修改说明和测试文件。请由可通过任务依赖访问的应用代码任务承接 ${requirementId}，并将集成验证留在本任务。` });
    }
  }
  return { issues };
}
