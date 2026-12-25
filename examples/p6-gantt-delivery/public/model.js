(() => {
  const SCHEMA_VERSION = 2;
  const DAY = 86400000;

  function dayNumber(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new Error('日期须为 YYYY-MM-DD');
    const time = Date.parse(`${value}T00:00:00Z`);
    if (
      !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0, 10) !== value
    )
      throw new Error('日期无效');
    return time / DAY;
  }
  function dateFromDay(day) {
    return new Date(day * DAY).toISOString().slice(0, 10);
  }
  function shiftDate(date, days) {
    return dateFromDay(dayNumber(date) + days);
  }
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function validateDocument(raw) {
    const source = Array.isArray(raw) ? raw : raw?.tasks;
    if (!Array.isArray(source)) throw new Error('文件缺少任务数组');
    if (
      !Array.isArray(raw) &&
      raw.schemaVersion !== undefined &&
      ![1, SCHEMA_VERSION].includes(raw.schemaVersion)
    )
      throw new Error('不支持的文件版本');
    const ids = new Set();
    const tasks = source.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw new Error(`第 ${index + 1} 项不是任务`);
      const { id, name, group, start, end } = item;
      if (typeof id !== 'string' || !id.trim() || ids.has(id))
        throw new Error('任务 ID 缺失或重复');
      ids.add(id);
      if (typeof name !== 'string' || !name.trim() || typeof group !== 'string')
        throw new Error(`任务 ${id} 的名称或分组无效`);
      if (dayNumber(start) > dayNumber(end))
        throw new Error(`任务 ${name} 的结束日期早于开始日期`);
      return normalizeTask(item, index);
    });
    function normalizeTask(item, index) {
      const { id, name, group, start, end } = item;
      if (item.locked !== undefined && typeof item.locked !== 'boolean')
        throw new Error(`任务 ${name} 的锁定状态无效`);
      if (
        item.order !== undefined &&
        (!Number.isSafeInteger(item.order) || item.order < 0)
      )
        throw new Error(`任务 ${name} 的顺序无效`);
      const deps = item.dependencies === undefined ? [] : item.dependencies;
      if (
        !Array.isArray(deps) ||
        deps.some((dep) => typeof dep !== 'string') ||
        new Set(deps).size !== deps.length
      )
        throw new Error(`任务 ${name} 的依赖无效`);
      return {
        id,
        name,
        group,
        start,
        end,
        locked: item.locked ?? false,
        dependencies: [...deps],
        order: item.order ?? index,
      };
    }
    const byId = new Map(tasks.map((task) => [task.id, task]));
    for (const task of tasks)
      for (const dep of task.dependencies)
        if (!byId.has(dep))
          throw new Error(`任务 ${task.name} 引用了不存在的前置任务`);
    const visiting = new Set();
    const visited = new Set();
    const sorted = [];
    function visit(id) {
      if (visiting.has(id)) throw new Error('依赖关系成环');
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dep of byId.get(id).dependencies) visit(dep);
      visiting.delete(id);
      visited.add(id);
      sorted.push(byId.get(id));
    }
    for (const task of tasks) visit(task.id);
    for (const task of sorted)
      for (const dep of task.dependencies) {
        if (dayNumber(task.start) <= dayNumber(byId.get(dep).end))
          throw new Error(
            `任务「${task.name}」与前置任务「${byId.get(dep).name}」时间冲突`,
          );
      }
    return { schemaVersion: SCHEMA_VERSION, tasks };
  }

  function reconcile(raw) {
    const tasks = clone(raw.tasks);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const seen = new Set();
    const visiting = new Set();
    const ordered = [];
    function visit(id) {
      if (visiting.has(id)) throw new Error('依赖关系成环');
      if (seen.has(id)) return;
      const task = byId.get(id);
      if (!task) throw new Error('前置任务不存在');
      visiting.add(id);
      for (const dep of task.dependencies) visit(dep);
      visiting.delete(id);
      seen.add(id);
      ordered.push(task);
    }
    tasks.forEach((task) => visit(task.id));
    for (const task of ordered) {
      const required = Math.max(
        -Infinity,
        ...task.dependencies.map((id) => dayNumber(byId.get(id).end) + 1),
      );
      const delta = required - dayNumber(task.start);
      if (delta > 0) {
        if (task.locked)
          throw new Error(`已锁定任务「${task.name}」阻止顺延，操作已回滚`);
        task.start = shiftDate(task.start, delta);
        task.end = shiftDate(task.end, delta);
      }
    }
    return validateDocument({ schemaVersion: SCHEMA_VERSION, tasks });
  }

  function updateTask(document, id, patch) {
    const next = clone(document);
    const task = next.tasks.find((item) => item.id === id);
    if (!task) throw new Error('任务不存在');
    Object.assign(task, patch);
    if (dayNumber(task.start) > dayNumber(task.end))
      throw new Error('结束日期不能早于开始日期');
    return reconcile(next);
  }

  function addTask(document, task) {
    const next = clone(document);
    next.tasks.push(task);
    return reconcile(next);
  }

  function reorderTasks(document, visibleIds, id, targetId) {
    const ids = new Set(visibleIds);
    if (
      ids.size !== visibleIds.length ||
      !ids.has(id) ||
      !ids.has(targetId) ||
      visibleIds.some((visibleId) => !document.tasks.some((task) => task.id === visibleId))
    ) throw new Error('任务不存在');
    if (id === targetId) return document;
    const moved = [...visibleIds];
    const sourceIndex = moved.indexOf(id);
    const targetIndex = moved.indexOf(targetId);
    moved.splice(sourceIndex, 1);
    moved.splice(moved.indexOf(targetId) + (targetIndex === sourceIndex + 1 ? 1 : 0), 0, id);
    const ordered = [...document.tasks].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
    let visibleIndex = 0;
    const result = ordered.map((task) =>
      ids.has(task.id) ? moved[visibleIndex++] : task.id,
    );
    const positions = new Map(result.map((taskId, index) => [taskId, index]));
    const next = clone(document);
    for (const task of next.tasks) task.order = positions.get(task.id);
    return validateDocument(next);
  }

  globalThis.GanttModel = {
    SCHEMA_VERSION,
    dayNumber,
    dateFromDay,
    shiftDate,
    clone,
    validateDocument,
    reconcile,
    updateTask,
    addTask,
    reorderTasks,
  };
})();
