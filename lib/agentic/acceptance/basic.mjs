// The controller selects the scope before approving the outline. A restored
// outline without an explicit scope keeps its original comprehensive checks.
export const basicAcceptance = spec => spec?.sliceOutline?.acceptanceScope === 'basic';

// A requirement can expose several endpoints. The first is the primary user
// action in the approved index. Helpers remain available for setup/readback.
export function basicMatrix(spec) {
  const owners = new Set();
  const rows = [];
  for (const { owner, method, path, intent } of spec.sliceOutline.routes) {
    if (owners.has(owner) || ['HEAD', 'OPTIONS'].includes(method)) continue;
    owners.add(owner);
    const operation = method + ' ' + path;
    rows.push({
      reqId: owner, dimension: '基础功能', inputType: 'positive', viewport: 'api',
      scenario: operation + ' · ' + intent, operations: [operation], waitFor: [owner],
      expectedResult: '用有效输入完成操作，按已批准的接口约定核对返回的业务数据或可见状态变化。目标为' + intent,
    });
  }
  return rows;
}

export function basicCoverage(spec, matrix, nfrCoverage, audit) {
  const gaps = [];
  if (audit && audit.verdict !== 'pass') gaps.push('独立评审未批准计划');
  const actions = basicMatrix(spec);
  for (const goal of actions) {
    const matches = matrix.filter(row => row.reqId === goal.reqId && row.viewport === 'api'
      && row.inputType === 'positive' && row.operations?.includes(goal.operations[0]));
    if (matches.length !== 1) gaps.push(goal.reqId + ' 缺少唯一的基础用例 ' + goal.operations[0]);
  }
  const journey = spec.sliceOutline.journeys[0];
  const flows = matrix.filter(row => row.viewport !== 'api');
  if (!journey || flows.length !== 1 || flows[0].id !== 'TM-' + journey.id) gaps.push('核心业务流程缺失或重复');
  const assigned = new Set(actions.map(item => item.reqId));
  const other = spec.requirements.filter(req => !assigned.has(req.id)).map(req => req.id);
  return {
    scope: 'basic', reviewerSeat: 'qa_engineer', verdict: gaps.length ? 'revise' : 'pass',
    gaps, nfrCoverage, requirementCoverage: [], qaNotes: [],
    summary: '基础功能计划包含 ' + actions.length + ' 个接口操作和 1 条核心流程。未专项验证异常、边界和非功能要求。'
      + (other.length ? '未单列接口测试的需求有 ' + other.join('、') + '。' : ''),
  };
}
