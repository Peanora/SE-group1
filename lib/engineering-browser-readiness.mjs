import { approvedVerificationObligations } from './verification-obligations.mjs';

const orderedResultRoles = new Set(['list', 'listitem', 'table', 'row', 'grid', 'gridcell']);
export const browserLayoutRoles = new Set(['main', 'region', 'list', 'table', 'grid']);
const dragSourceRoles = new Set(['listitem', 'row', 'article']);
const dragTargetRoles = new Set(['region', 'list', 'grid', 'group', 'rowgroup']);

export function engineeringRepositoryEvidence(spec, tasks = []) {
  // Classify approved source obligations independently of the proposed routing.
  // An incorrect route or view assignment cannot turn a file check into a runtime check.
  return approvedVerificationObligations(spec, { proposal: { routes: [], views: [], tasks } }).artifacts;
}

export function engineeringBrowserIssue(spec, proposal, repositoryRequirements = new Set()) {
  const issue = [];
  const tasks = new Map(proposal.tasks.map(task => [task.id, task]));
  const owners = new Set(proposal.tasks.flatMap(task => task.writePaths));
  for (const requirement of spec.requirements) {
    const { id, title } = requirement;
    if (repositoryRequirements.has(id)) continue;
    const views = proposal.views.filter(view => view.requirementIds.includes(id));
    if (!views.length) {
      issue.push(`${id} 缺少承接该需求并提供可观察结果的浏览器页面`);
      continue;
    }
    const ordered = /筛选|排序|filter|sort/iu.test(title);
    const responsive = /响应式|responsive|(?:屏幕|视口)适配/iu.test(title);
    const drag = /拖拽|drag.and.drop/iu.test(title);
    const layoutViews = responsive ? views.filter(view => view.selectors.some(selector => browserLayoutRoles.has(selector.role))) : views;
    for (const view of views.filter(view => !layoutViews.includes(view))) {
      issue.push(`${id} 的承接页面 ${view.path} 需要声明可测布局区域选择器，角色可用 ${[...browserLayoutRoles].join('、')}`);
    }
    const proofViews = layoutViews.filter(view => (!ordered || view.selectors.some(selector => orderedResultRoles.has(selector.role)))
      && (!drag || view.selectors.some(source => (dragSourceRoles.has(source.role)
        || source.role === 'button' && /(?:^|[-_])(?:card|item|row|drag|draggable)(?:$|[-_])/iu.test(source.testId))
        && view.selectors.some(target => target.testId !== source.testId && dragTargetRoles.has(target.role)))));
    if (ordered && !proofViews.length) {
      issue.push(`${id} 需要在承接页面声明真实的筛选或排序结果列表/表格选择器`);
    }
    if (drag && !proofViews.length) {
      issue.push(`${id} 需要在同一承接页面声明可拖动条目及目标容器的选择器`);
    }
    // Preserve the structural diagnostics even when none of the candidate
    // pages carry a proof. With proof pages present, test them at each task.
    const eligible = proofViews.length ? proofViews : views;
    if (!eligible.length) continue;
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
      const accessible = eligible.some(view => {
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
