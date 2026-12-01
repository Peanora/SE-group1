function successfulResponse(assertions) {
  return assertions.some(({ op, value }) => op === 'status' && Number.isInteger(value) && value >= 200 && value < 300 && value !== 202
    || op === 'statusIn' && Array.isArray(value) && value.length > 0
      && value.every(status => Number.isInteger(status) && status >= 200 && status < 300 && status !== 202));
}

// A filtered read of the same approved collection cannot list more records
// than its unfiltered read in the same portable verification state.
export function httpCollectionReadConflict(steps, { routes = [] } = {}) {
  const approvedReads = routes.filter(route => route.method === 'GET');
  const collections = approvedReads.filter(route => !route.path.includes(':')
    && /(?:返回|列出)[^。；]{0,14}(?:全部|所有)|\b(?:return|returns|list|lists) (?:all|every)\b/iu.test(`${route.request} ${route.response}`)
    && approvedReads.some(search => search.path === `${route.path}/search`
      && /keyword|filter|关键词|筛选/iu.test(`${search.request} ${search.response}`)));
  if (!collections.length) return null;
  const known = new Map();
  for (const step of steps) {
    if (step.type === 'artifact') continue;
    if (step.type !== 'request' || !['GET', 'HEAD'].includes(step.request.method)) { known.clear(); continue; }
    const { path, session, assertions } = step.request;
    const count = assertions.find(item => item.op === 'jsonLength' && item.path === '$' && Number.isInteger(item.value))?.value;
    if (!Number.isInteger(count) || !successfulResponse(assertions)) continue;
    const collection = collections.find(({ path: root }) => path === root || path.split('?', 1)[0] === `${root}/search`);
    if (!collection) continue;
    const key = JSON.stringify([collection.path, session ?? null]);
    const prior = known.get(key);
    if (path === collection.path) {
      if (prior && prior.count !== count) return `${prior.id} 与 ${step.id} 在没有写入的同一会话中对同一完整列表断言了不同数量（${prior.count} 和 ${count}）。`;
      known.set(key, { id: step.id, count });
    } else if (prior && count > prior.count) {
      return `${step.id} 的筛选结果断言有 ${count} 条，但同一会话的全量读取 ${prior.id} 已断言只有 ${prior.count} 条，期间没有写入。请调整发生删除和筛选的先后，或为后续场景准备独立数据，并保留业务结果断言。`;
    }
  }
  return null;
}
