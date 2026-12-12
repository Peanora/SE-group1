import { basicAcceptance } from '../acceptance/basic.mjs';

// WBS structure, estimates, write ownership and generic completion rules
// belong to the controller. The only model choice is which neighboring
// requirements form one observable result, in prerequisite order.
const number = i => String(i + 1).padStart(3, '0');

export function businessOutcomes(requirements) {
  const groups = [];
  let previous;
  for (const req of requirements) {
    const goal = typeof req.outcome === 'string' ? req.outcome.trim() : '';
    if (!goal || goal !== previous || groups.at(-1).length >= 2) groups.push([]);
    groups.at(-1).push(req.id);
    previous = goal;
  }
  return groups;
}

function workItem(spec, group, kind, position, previousId) {
  const { routes } = spec.sliceOutline;
  const rows = group.map(id => spec.requirements.find(row => row.id === id));
  const id = 'TASK-' + number(position);
  const sliceId = 'outcome-' + group.join('-') + '-' + kind;
  const title = rows.map(row => row.title).join('、');
  const test = 'tests/slice-' + number(position) + '.test.mjs';
  const layout = {
    service: {
      label: '首项业务接口', files: ['src/app.mjs', ...(spec.sliceOutline.outcomes.length > 1 ? ['src/store.mjs'] : []), test],
      instruction: '先实现首项业务接口和独立单测。提供可用的根页面和静态资源路由。为下一步页面保留入口。',
    },
    page: {
      label: '首项业务页面', files: ['public/index.html', 'public/app.js', 'public/styles.css'],
      instruction: '接入刚完成的接口。在桌面和手机验证首项可见结果。为后续功能准备可复用的页面容器和样式。',
    },
    feature: {
      label: '业务增量', files: ['src/app.mjs', 'public/app.js', test],
      instruction: '在同一片完成业务逻辑、页面行为和独立单测。沿用已有页面、接口和数据，验证新增结果。',
    },
  }[kind];
  const api = routes.filter(route => group.includes(route.owner)).map(route => route.method + ' ' + route.path + ' ' + route.intent);
  return {
    id, sliceId, title: layout.label + ' · ' + title, phase: layout.label, owner: 'Dev',
    description: layout.instruction, requirementIds: group, dependsOn: previousId ? [previousId] : [],
    writePaths: layout.files, ownedTestPath: kind === 'page' ? null : test,
    acceptance: rows.map(req => req.id + ' · ' + req.description),
    inputs: [...group, ...api], outputs: layout.files, apiContracts: api,
    dod: basicAcceptance(spec)
      ? ['本片实现原定业务要求', '自检和分配到本片的基础接口测试通过', '最终回归、核心业务验收与评审通过后交付']
      : ['本片要求有可复验的业务结果', '自检、独立验证和已冻结回归全部通过', '源码、检查记录与评审绑定同一版本'],
  };
}

export function compileWorkItems(spec) {
  const groups = spec.sliceOutline.outcomes;
  const ids = groups.flat();
  if (!groups.length || groups.some(group => !group.length || group.length > 2)
    || ids.length !== spec.requirements.length || new Set(ids).size !== ids.length
    || !spec.requirements.every(row => ids.includes(row.id) && row.description?.trim())) {
    throw new Error('Missing, duplicated or unbound business outcome in the approved outline.');
  }
  const items = [];
  for (const group of groups) {
    // The first outcome establishes the shared entry and screen in two
    // consecutive, individually checked work items. Keep the 3-file boundary.
    const kinds = items.length ? ['feature'] : ['service', 'page'];
    for (const kind of kinds) items.push(workItem(spec, group, kind, items.length, items.at(-1)?.id));
  }
  return items;
}

export function architectureFromOutline(spec, tasks) {
  return {
    overview: spec.summary || spec.title,
    layers: tasks.map(task => ({ name: task.title, responsibility: task.description, files: task.writePaths })),
    dataFlow: spec.sliceOutline.journeys.map(flow => flow.steps.join(' → ')).join('\n'),
    persistence: spec.persistenceRequired ? spec.dataModel.join('\n') : '按需求使用当前会话内数据',
    verificationStrategy: '按业务结果冻结用例，逐片独立验证并回归已通过的场景，最后在同一版本分批重放。',
  };
}
