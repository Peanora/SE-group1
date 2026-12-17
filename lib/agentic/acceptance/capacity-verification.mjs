import { evaluateConcurrencyInvariant } from './request-diagnostics.mjs';

const LAST_SEAT = /最后(?:一个|一|1)(?:个)?(?:名额|席|座位)|(?:仅剩|只剩)\s*(?:1|一)\s*(?:个)?(?:名额|席|座位)|last (?:available )?(?:seat|slot)/iu;
const CONTEND = /并发|同时|争抢|抢占|抢最后|竞争|并行|争夺|concurren|race|simultaneous/iu;
const BALANCE = /余额|扣次|扣卡|余次|扣费|balance|credit|deduct/iu;
const RESTART = /重启|restart/iu;

function lastSeat(text) {
  return LAST_SEAT.test(text) && CONTEND.test(text);
}

function ruleFor(text) {
  if (!lastSeat(text)) return null;
  return {
    balances: BALANCE.test(text),
    restart: RESTART.test(text) && !/无需重启|不要求重启|without (?:a )?restart/iu.test(text),
  };
}

function gap(reason) {
  return { status: 'untested', reason: '最后一席缺少验证依据 · ' + reason };
}

function stateGap(rule, evidence) {
  if (evidence.initialBookingCount == null) return gap('竞争前有效预约数，无法确认实际新增数量');
  if (evidence.activeBookings == null || evidence.seatsAfter == null) return gap('有效预约数和剩余名额');
  if (rule.balances && !(evidence.initialBalances && evidence.balancesAfter)) return gap('两个参与者各自操作前后的余额');
  if (!rule.restart) return null;
  const after = evidence.afterRestart;
  if (!evidence.restartReads || after?.activeBookings == null || after.seatsAfter == null) {
    return gap('同库重启后重新读取同一预约状态');
  }
  if (rule.balances && !after.balancesAfter) return gap('重启后两个参与者的余额');
  return null;
}

function capacityResult(rule, evidence) {
  if (!evidence?.concurrentWrites) return gap('同一资源上两个时间重叠的写请求');
  if (!evidence.distinctActors) return gap('两名独立参与者的请求身份');
  if (!evidence.startedWithOne) return gap('同一状态接口在竞争前只剩一个名额及竞争后的回读');
  if (evidence.statuses.some(s => s === 401 || s === 403)) return gap('请求被鉴权拒绝，需先确认测试身份');
  const missing = stateGap(rule, evidence);
  if (missing) return missing;
  const result = evaluateConcurrencyInvariant({
    ...evidence, requestActors: ['p0', 'p1'], requireBalances: rule.balances, requireRestartPersistence: rule.restart,
  });
  return result.ok ? { status: 'verified', reason: '' } : { status: 'failed', reason: result.violations.join('、') };
}

export function verifyCapacityRow(row, cases) {
  const rule = ruleFor([row.scenario, row.expectedResult].join(' '));
  if (!rule) return null;
  const results = cases.map(c => capacityResult(rule, c.observations?.capacityRace));
  return results.find(r => r.status === 'failed') ?? results.find(r => r.status === 'verified') ?? results[0] ?? gap('实测用例');
}

function resolveRule(item, rows, replay) {
  const frozen = replay?.find(c => c.name === item.name)?.capacityRule;
  if (frozen) return { restart: Boolean(frozen.restart), balances: Boolean(frozen.balances) };
  const tags = new Set(item.name.toUpperCase().match(/\b(?:TM|REQ|NFR)-[\w-]+\b/gu) ?? []);
  const linked = rows.filter(row => tags.has(String(row.id).toUpperCase()));
  const text = linked.map(r => [r.scenario, r.expectedResult].join(' ')).join(' ');
  return ruleFor(item.name + ' ' + text);
}

// Used for fresh HTTP execution and for a clean-directory replay. A passing
// assertion in an independent script cannot erase a witnessed wrong outcome.
export function enforceCapacityChecks(http, rows = [], replay = []) {
  for (const item of http.cases ?? []) {
    const rule = resolveRule(item, rows, replay);
    if (!rule || item.skipped) continue;
    item.capacityRule = rule;
    const result = capacityResult(rule, item.observations?.capacityRace);
    if (result.status === 'verified') continue;
    if (!item.passed) {
      if (result.status === 'failed') item.capacityFailure = result;
      continue;
    }
    item.passed = false;
    item.capacityFailure = result;
    http.ok = false;
    http.passed -= 1;
    http.failed += 1;
    http.failures.push({ name: item.name, message: result.reason });
  }
  return http;
}
