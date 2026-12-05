import { approvedRepositoryObligations } from './verification-repository-evidence.mjs';
import { requiresViewportProof } from './viewport-requirements.mjs';

const orderedResultRoles = new Set(['list', 'listitem', 'table', 'row', 'grid', 'gridcell']);
export const browserLayoutRoles = new Set(['main', 'region', 'list', 'table', 'grid', 'form']);
const itemRoles = new Set(['listitem', 'row', 'article']);
const dragTargetRoles = new Set(['region', 'list', 'grid', 'group', 'rowgroup']);
const actionControlRoles = new Set(['button', 'link']);
const themeControlRoles = new Set(['button', 'link', 'combobox', 'checkbox', 'radio']);
const themeStatusRoles = new Set(['status', 'alert', 'region', 'textbox', 'combobox']);
const selectorTokens = id => id.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase().split(/[-_]/u);
const itemActions = [
  { label: '编辑', source: /编辑|修改|\bedit\b/iu, methods: ['PUT', 'PATCH'], names: ['edit', 'modify', 'update'] },
  { label: '删除', source: /删除|\b(?:delete|remove)\b/iu, methods: ['DELETE'], names: ['delete', 'remove'] },
];

function itemActionIssues(requirement, views, routes) {
  if (requirement.kind === 'constraint' || typeof requirement.sourceQuote !== 'string') return [];
  const pages = views.filter(view => view.selectors.some(selector => itemRoles.has(selector.role) || ['list', 'table', 'grid'].includes(selector.role)));
  if (!pages.length) return [];
  const memberRoutes = routes.filter(route => route.requirementIds.includes(requirement.id) && /\/:[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(route.path));
  const actionSelectors = pages.flatMap(view => view.selectors.filter(selector => actionControlRoles.has(selector.role)))
    .map(selector => selectorTokens(selector.testId))
    .filter(tokens => !tokens.some(token => ['save', 'submit', 'confirm', 'cancel'].includes(token)));
  return itemActions.flatMap(action => {
    const source = requirement.sourceQuote;
    const perItem = /(?:每个|各个|单个|该|对应|选中|指定|单条).{0,8}(?:条目|记录|物品)|\b(?:each|selected|individual)\s+(?:item|record|row)\b/iu.test(source);
    const denied = /不允许删除|不能删除|不可删除|不提供删除|不支持删除|不允许编辑|不能编辑|不提供编辑/u.test(source);
    if (!action.source.test(source) || denied || !perItem && !memberRoutes.some(route => action.methods.includes(route.method))) return [];
    const missingItems = !pages.some(view => view.selectors.some(selector => itemRoles.has(selector.role)));
    const exists = actionSelectors.some(tokens => itemActions.filter(item => item.names.some(name => tokens.includes(name))).length === 1
      && action.names.some(name => tokens.includes(name)));
    return [missingItems && `${requirement.id} 的条目页面 ${pages.slice(0, 3).map(view => view.path).join('、')} 缺少独立的条目选择器。请声明listitem、row或article，列表容器不能代替其中条目`,
      !exists && `${requirement.id} 的条目页面 ${pages.slice(0, 3).map(view => view.path).join('、')} 缺少可识别的${action.label}入口。请在承接该操作的页面声明独立的 button 或 link 选择器，并与现有条目和接口对应`].filter(Boolean);
  });
}

function explicitlySwitchesTheme(source) {
  return typeof source === 'string' && source.split(/[。！？；.!?;\n]/u).some(line =>
    /主题|\bthemes?\b|(?:深色|浅色|暗色|亮色)模式|\b(?:dark|light) mode\b/iu.test(line)
    && /切换|转换|互换|\b(?:switch\w*|toggl\w*|chang\w*)\b/iu.test(line)
    && (/深浅|明暗/u.test(line) || /深色|暗色|暗黑|\bdark\b/iu.test(line) && /浅色|亮色|\blight\b/iu.test(line))
    && !/暂不|不支持|不提供|不需要|不要求|不用|无需|无须|后续(?:再|考虑|实现)|可选扩展|\bout of scope\b|\bnot (?:support\w*|requir\w*|includ\w*|provid\w*)\b/iu.test(line));
}

function themeProofOnPage(view) {
  const relevant = view.selectors.map(selector => ({ ...selector, tokens: selectorTokens(selector.testId) })).filter(({ tokens }) =>
    tokens.includes('theme') || tokens.includes('appearance') || tokens.includes('scheme') && tokens.some(token => ['color', 'colour'].includes(token))
    || tokens.includes('mode') && tokens.some(token => ['dark', 'light'].includes(token)));
  const controls = relevant.filter(({ role, tokens }) => themeControlRoles.has(role)
    && (tokens.length === 1 || tokens.some(token => ['toggle', 'switch', 'select', 'control', 'picker', 'choice', 'button'].includes(token))));
  const states = relevant.filter(({ role, tokens }) => themeStatusRoles.has(role)
    && (tokens.length === 1 || tokens.some(token => ['current', 'status', 'state', 'value', 'selected', 'mode', 'label'].includes(token))));
  return controls.some(control => states.some(state => control.testId !== state.testId));
}

export function engineeringRepositoryEvidence(spec, tasks = []) {
  // Classify approved source obligations independently of the proposed routing.
  // An incorrect route or view assignment cannot turn a file check into a runtime check.
  return approvedRepositoryObligations(spec, { proposal: { routes: [], views: [], tasks } }).artifacts;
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
    const responsive = requiresViewportProof(requirement);
    const drag = /拖拽|drag.and.drop/iu.test(title);
    const layoutViews = responsive ? views.filter(view => view.selectors.some(selector => browserLayoutRoles.has(selector.role))) : views;
    for (const view of views.filter(view => !layoutViews.includes(view))) {
      issue.push(`${id} 的承接页面 ${view.path} 需要声明可测布局区域选择器，角色可用 ${[...browserLayoutRoles].join('、')}`);
    }
    issue.push(...itemActionIssues(requirement, views, proposal.routes));
    const proofViews = layoutViews.filter(view => (!ordered || view.selectors.some(selector => orderedResultRoles.has(selector.role)))
      && (!drag || view.selectors.some(source => (itemRoles.has(source.role)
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
    let eligible = proofViews.length ? proofViews : views;
    if (explicitlySwitchesTheme(requirement.sourceQuote)) {
      const observableThemeViews = eligible.filter(themeProofOnPage);
      if (observableThemeViews.length) eligible = observableThemeViews;
      else issue.push(`${id} 的主题切换须在同一承接页面 ${views.slice(0, 3).map(view => view.path).join('、')} 声明真实操作控件与独立可读取的当前主题状态选择器，并在所属任务明确深色、浅色的实际可见文字或可读值。仅检查控件可见性或 data-theme 属性无法验证切换结果`);
    }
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
