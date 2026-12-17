import { isDocumentCheck } from '../acceptance/delivery-evidence.mjs';
import { verifyCapacityRow } from '../acceptance/capacity-verification.mjs';
// Necessary conditions for claiming a behavioral row. A matching status alone
// never overrides a missing assertion, failed suite, stale build or open defect.
const HTTP_CODE = /(?<!\d)([2-5]\d{2})(?!\d|[.]\d|[ \t]*(?:ms|毫秒|秒|条|字节|行|次|个|字符|KB|MB|px|items|records|rows))/giu;
const STATUS_CUE = /返回|响应|状态码|错误码|映射|拒绝|冲突|失败|成功|创建|请求|result|return|response|status|HTTP|reject|conflict|error|created|success/iu;

function demandedStatuses(expected) {
  const groups = [];
  for (const segment of expected.split(/[。；;\n]/u)) {
    if (!STATUS_CUE.test(segment)) continue;
    let lastEnd = 0;
    for (const match of segment.matchAll(HTTP_CODE)) {
      const prefix = segment.slice(lastEnd, match.index);
      lastEnd = match.index + match[0].length;
      if (/不能|不得|不(?:应|要)?(?:返回|出现)|避免|禁止|not\s+(?:return\s+)?|never/iu.test(prefix.slice(-20))) continue;
      const value = Number(match[1]);
      if (groups.length && /^\s*(?:或(?:者)?|or|\/)\s*$/iu.test(prefix)) groups.at(-1).push(value);
      else groups.push([value]);
    }
  }
  return groups;
}

const READINESS_PATH_RE = /^\/(?:api\/)?(?:healthz?|readyz?|livez?)\/?$/iu;
const CONCURRENCY_RE = /并发(?:写|提交|创建|请求|登记|预约|更新|操作|办理|新增|注册|抢占)|同时(?:写入|提交|创建|发起|登记|预约|争抢|抢占)|同一时刻.{0,8}(?:争抢|抢占|提交|预约|写入)|并行.{0,6}(?:抢占|提交|预约|写入)|抢最后一席|最后一名额|concurrent (?:writes|requests|submissions)|simultaneous|race condition/iu;

function codesFrom(cases) {
  const codes = new Set();
  for (const item of cases) {
    if (item?.evidencePurpose === 'readiness' || item?.isReadinessProbe === true) continue;
    const reqs = Array.isArray(item.requestLog) ? item.requestLog : [];
    const businessReqs = reqs.filter(req => !READINESS_PATH_RE.test(String(req?.path || '').trim()));
    if (reqs.length > 0 && businessReqs.length === 0) continue;
    for (const [key, n] of Object.entries(item.observations?.statuses ?? {})) if (n > 0) codes.add(Number(key));
    for (const req of businessReqs) if (req.status) codes.add(req.status);
  }
  return codes;
}

function retried(observations, mode) {
  return observations.some(o => {
    if (!(o.faults?.[mode] > 0 && o.retryWrites > 0)) return false;
    if (o.retriedFaults) return o.retriedFaults[mode] > 0;
    return Object.keys(o.faults).length === 1;
  });
}

function dbConditions(description, codes, observations) {
  const missing = [];
  const lock = /写锁|锁库|数据库(?:锁|繁忙)|SQLITE_BUSY|database (?:lock|busy)|write lock/iu.test(description);
  const abort = /sqlite.{0,28}(?:abort|中止)|(?:触发器|数据库|事务).{0,14}(?:回滚故障|中止|abort)|raise\s*\(\s*abort|abort.{0,18}(?:trigger|sqlite)/iu.test(description)
    || (lock && codes.has(500) && /内部异常|内部错误|数据库异常|internal error/iu.test(description));
  if (lock && !observations.some(o => o.faults?.busy > 0)) missing.push('独立连接持锁下的写入失败');
  if (abort && !observations.some(o => o.faults?.abort > 0)) missing.push('事务中止后的内部错误');
  if ((lock || abort) && /重试|释放.*写入|retry/iu.test(description)) {
    const mode = lock && !/解除中止|中止后重试|retry after abort/iu.test(description) ? 'busy' : 'abort';
    if (!retried(observations, mode)) missing.push('解除故障后同一请求重试成功');
  }
  return missing;
}

function requiresRestart(text) {
  return /重启(?:后|服务|应用|进程|数据库|前后|并|再|仍|[，、 ]|$)|(?:服务|应用|进程)重启|restartApp|(?:after|across|survive)\s+(?:a\s+|app\s+|server\s+)?restart/iu.test(text)
    && !/不(?:需要|要求|涉及)重启|无需重启|without (?:a )?restart/iu.test(text);
}

export function missingBehavior(row, channel, passedCases) {
  const observations = passedCases.map(c => c.observations).filter(Boolean);
  const expected = String(row.expectedResult ?? '');
  const description = [row.scenario, expected].join(' ');
  const missing = [];
  if (isDocumentCheck(row) && !observations.some(o => o.deliveryChecks > 0))
    missing.push('读取当前候选文档与同版接口结果后的实际断言');
  if (requiresRestart(description) && !observations.some(o => o.restartReads > 0))
    missing.push('同一数据库重启后的读取与检查');
  if (channel === 'http') {
    const codes = codesFrom(passedCases);
    const required = demandedStatuses(expected);
    for (const values of required) if (!values.some(code => codes.has(code))) missing.push('HTTP ' + values.join(' 或 '));
    missing.push(...dbConditions(description, new Set(required.flat()), observations));
    if (CONCURRENCY_RE.test(description)
      && !observations.some(o => o.concurrentWrites)) missing.push('时间重叠的写请求');
    if (observations.length > 0 && observations.every(o => o.persisted === false)) {
      missing.push('回读确认业务变更已真实持久化');
    }
  }
  return [...new Set(missing)];
}

export function verifyBehavior(verdict, row, channel, passedCases) {
  if (verdict.status !== 'verified') return verdict;
  const missing = missingBehavior(row, channel, passedCases);
  if (!missing.length && channel === 'http') return verifyCapacityRow(row, passedCases) ?? verdict;
  if (!missing.length) return verdict;
  return { status: 'untested', reason: '缺少实际观测记录 · ' + missing.join('、') };
}
