import { HttpError } from './documents.mjs';
import { assertEngineeringAlignment, engineeringTasks } from './engineering-planner.mjs';
import { validateEngineeringPlan, ENGINEERING_LIMITS } from './engineering-plan.mjs';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';

/** Add observability to existing pages; never remove controls or change routing, scope or file ownership. */
export function reviseEngineeringViewSelectors(run, input) {
  const current = assertEngineeringAlignment(run);
  try {
    const changes = copyBrowserScenarioData(input, ENGINEERING_LIMITS.proposalBytes);
    if (!Array.isArray(changes) || !changes.length || changes.length > current.proposal.views.length) throw new Error();
    const proposal = structuredClone(current.proposal), changed = new Set();
    for (const edit of changes) {
      if (!edit || Object.keys(edit).length !== 2 || !Object.hasOwn(edit, 'id') || !Object.hasOwn(edit, 'selectors')
        || !Array.isArray(edit.selectors) || !edit.selectors.length || changed.has(edit.id)) throw new Error();
      const view = proposal.views.find(item => item.id === edit.id);
      if (!view) throw new Error();
      changed.add(edit.id);
      view.selectors.push(...edit.selectors);
      const pagePaths = view.path === '/' ? ['public/index.html'] : [`public${view.path}.html`, `public${view.path}/index.html`, `public${view.path}`];
      const owners = proposal.tasks.filter(task => task.writePaths.some(file => pagePaths.includes(file)));
      if (!owners.length) throw new Error();
      const note = `在既有页面 ${view.path} 交付新增的独立可读区域：${edit.selectors.map(s => `${s.testId}（${s.role}）`).join('、')}。保持原控件及行为，用该区域观察其真实可见内容，不把标签文字当作原生输入框的textContent。`;
      owners.forEach(task => { task.description += '\n' + note; });
    }
    const engineeringPlan = validateEngineeringPlan({ proposal, spec: run.spec, binding: current.binding });
    return { engineeringPlan, tasks: engineeringTasks(engineeringPlan) };
  } catch { throw new HttpError(400, '页面观察修订无效。只能为现有页面新增唯一的合法选择器，且页面须有明确文件归属；不能修改路径、移除控件或增加业务范围。'); }
}
