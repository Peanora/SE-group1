import { approvedRepositoryObligations } from './verification-repository-evidence.mjs';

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
  const pages = views.filter(view => view.selectors.some(selector => itemRoles.has(selector.role)));
  if (!pages.length) return [];
  const memberRoutes = routes.filter(route => route.requirementIds.includes(requirement.id) && /\/:[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(route.path));
  const actionSelectors = pages.flatMap(view => view.selectors.filter(selector => actionControlRoles.has(selector.role)))
    .map(selector => selectorTokens(selector.testId))
    .filter(tokens => !tokens.some(token => ['save', 'submit', 'confirm', 'cancel'].includes(token)));
  return itemActions.flatMap(action => {
    if (!action.source.test(requirement.sourceQuote) || !memberRoutes.some(route => action.methods.includes(route.method))) return [];
    const exists = actionSelectors.some(tokens => itemActions.filter(item => item.names.some(name => tokens.includes(name))).length === 1
      && action.names.some(name => tokens.includes(name)));
    if (exists) return [];
    return [`${requirement.id} 的条目页面 ${pages.slice(0, 3).map(view => view.path).join('、')} 缺少可识别的${action.label}入口。请在承接该操作的页面声明独立的 button 或 link 选择器，并与现有条目和接口对应`];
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

export function engineeringBrowserIssue(_spec, _proposal, _repositoryRequirements = new Set()) {
  // Decoupled: verification checklists no longer require literal pre-declared
  // layout/action/theme selectors in the engineering plan.
  return '';
}
