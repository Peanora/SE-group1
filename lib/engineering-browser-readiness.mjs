const orderedResultRoles = new Set(['list', 'listitem', 'table', 'row', 'grid', 'gridcell']);
export const browserLayoutRoles = new Set(['main', 'region', 'list', 'table', 'grid']);
const dragSourceRoles = new Set(['listitem', 'row', 'article', 'button']);
const dragTargetRoles = new Set(['region', 'list', 'grid', 'group', 'rowgroup']);

export function engineeringBrowserIssue(spec, proposal) {
  const issue = [];
  const tasks = new Map(proposal.tasks.map(task => [task.id, task]));
  const owners = new Set(proposal.tasks.flatMap(task => task.writePaths));
  for (const requirement of spec.requirements) {
    const { id, title } = requirement;
    const views = proposal.views.filter(view => view.requirementIds.includes(id));
    const results = /筛选|排序|filter|sort/iu.test(title) ? orderedResultRoles
      : /响应式|responsive/iu.test(title) ? browserLayoutRoles : null;
    if (results && !views.some(view => view.selectors.some(selector => results.has(selector.role)))) {
      issue.push(`${id} 需要在承接页面声明真实的${results === orderedResultRoles ? '筛选或排序结果列表/表格' : '可测布局区域'}选择器`);
    }
    if (/拖拽|drag.and.drop/iu.test(title) && !views.some(view => view.selectors.some(source =>
      dragSourceRoles.has(source.role) && view.selectors.some(target => target.testId !== source.testId && dragTargetRoles.has(target.role))))) {
      issue.push(`${id} 需要在同一承接页面声明可拖动条目及目标容器的选择器`);
    }
    if (!views.length) continue;
    for (const task of tasks.values()) {
      if (!task.requirementIds.includes(id)) continue;
      const files = new Set(task.writePaths);
      const pending = [...task.dependsOn], visited = new Set();
      for (const ancestor of pending) {
        if (visited.has(ancestor) || !tasks.has(ancestor)) continue;
        visited.add(ancestor);
        const prerequisite = tasks.get(ancestor);
        prerequisite.writePaths.forEach(file => files.add(file));
        pending.push(...prerequisite.dependsOn);
      }
      const accessible = views.some(view => {
        const pagePaths = (view.path === '/' ? ['public/index.html'] : [
          `public${view.path}.html`, `public${view.path}/index.html`, `public${view.path}`,
        ]).filter(file => file.endsWith('.html') && owners.has(file));
        return !pagePaths.length || pagePaths.some(file => files.has(file));
      });
      if (!accessible) issue.push(`${task.id} 的 ${id} 只能在尚未可用的页面核对，请把需求交给实际交付该页面的任务或调整实际前置依赖`);
    }
  }
  return [...new Set(issue)].slice(0, 8).join('。');
}
